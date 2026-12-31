import {
	UiServer,
	type OperatorContext,
	type PauseControl,
} from "@/services/server/UiServer"
import { EventEmitter } from "node:events"
import type { SetupDeps } from "@/services/server/setup-api"
import { ActivityRecorder } from "@/data/recorder"
import { PendingOpOnNonceError, SubmittedUnconfirmedError } from "@/services/submission"
import { MemoryDataStore } from "@/data/memory"
import { addLogSink, LoggerContext, type LogLevel } from "@/services/Logger"
import { LogStore } from "@/services/server/LogStore"
import type { LogRecordDto } from "@/services/server/dto"
import type { FillerConfigFile } from "@/config/filler-toml"
import { OrderbookRequestError } from "@/orderbook/client"
import { LimitOrderValidationError, type CreateLimitOrderRequest } from "@/orderbook/limit-orders"
import { SignerType } from "@/services/wallet"
import { describe, it, expect, afterEach, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "fs"
import { createConnection } from "net"
import { get } from "http"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { parse } from "toml"
import { encryptedConfigStore, isEncryptedConfig } from "@/config/storage"
import { CREATE_REQUEST, fakeClient, limitOrderService } from "./helpers/limit-orders"

/** fetch() normalizes `..` out of URLs and forbids Host, so these tests need a raw socket. */
function rawRequest(port: number, path: string, host = "127.0.0.1"): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(port, "127.0.0.1", () => {
			socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
		})
		let data = ""
		socket.on("data", (chunk) => {
			data += chunk.toString()
		})
		socket.on("end", () => resolve(data))
		socket.on("error", reject)
	})
}

/** The status of a GET carrying headers fetch() does not let a caller set, such as the Sec-Fetch-* ones. */
function statusWithHeaders(url: string, headers: Record<string, string>): Promise<number> {
	return new Promise((resolve, reject) => {
		get(url, { headers, agent: false }, (res) => {
			res.resume()
			res.on("end", () => resolve(res.statusCode ?? 0))
		}).on("error", reject)
	})
}

// Covers the UI server's operator surface: inflight price curve changes (the
// server holds the same policy instances the strategies price with), pause and
// balance endpoints, CSRF header enforcement, and mode gating.

const BID_POINTS = [
	{ amount: "100", price: "1580" },
	{ amount: "5000", price: "1570" },
]
const ASK_POINTS = [
	{ amount: "100", price: "1560" },
	{ amount: "5000", price: "1550" },
]
// Same-token transfer market: ask prices strictly below par.
const SAME_ASSET_POINTS = [
	{ amount: "100", price: "0.99" },
	{ amount: "100000", price: "0.999" },
]

const CSRF = { "X-Simplex-UI": "1" }

function fakePauseControl(): PauseControl & { paused: boolean } {
	return {
		paused: false,
		pause() {
			this.paused = true
		},
		resume() {
			this.paused = false
		},
		isPaused() {
			return this.paused
		},
		getWorkSnapshot() {
			return {
				queuedEvaluations: 0,
				evaluating: 0,
				queuedFills: 0,
				activeFills: 0,
				retractions: 0,
				rebalancing: 0,
			}
		},
		getWatchOnly() {
			return { 56: true }
		},
	}
}

function fakeConfig(): FillerConfigFile {
	return {
		simplex: {
			signer: { type: SignerType.PrivateKey, key: "0xab" },
			maxConcurrentOrders: 5,
			queue: { maxRechecks: 10, recheckDelayMs: 30000 },
			substratePrivateKey: "seed",
			hyperbridgeWsUrl: "wss://example",
		},
		chains: [{ rpcUrls: ["https://rpc.example"] }],
	}
}

type TestOperator = OperatorContext & { data: MemoryDataStore; loggers: LoggerContext }

function testBalanceSource(
	initial: ReturnType<OperatorContext["balances"]["getSnapshot"]> = {
		updatedAt: null,
		status: "loading",
		chains: [],
		issues: [],
	},
) {
	let current = initial
	const source = Object.assign(new EventEmitter(), {
		getSnapshot: () => current,
		setSnapshot(next: typeof initial) {
			current = next
			source.emit("snapshot", next)
		},
	})
	return source
}

function stableBalanceSnapshot(available: number): ReturnType<OperatorContext["balances"]["getSnapshot"]> {
	return {
		updatedAt: Date.now(),
		status: "fresh",
		issues: [],
		chains: [
			{
				chainId: 8453,
				assets: [
					{
						address: "0xstable",
						symbol: "USDC",
						wallet: available,
						walletReserve: 0,
						vaultPosition: 0,
						vaultAvailable: 0,
						total: available,
						available,
						vaults: [],
						status: "fresh",
					},
				],
			},
		],
	}
}

function baseOperator(overrides: Partial<OperatorContext> = {}): TestOperator {
	const dataDir = mkdtempSync(join(tmpdir(), "simplex-ui-"))
	const data = new MemoryDataStore()
	const loggers = new LoggerContext()
	return {
		data,
		loggers,
		filler: fakePauseControl(),
		// Every running filler has limit orders: they are what it prices from.
		limitOrders: {
			list: async () => ({ orders: [] }),
			get: async () => null,
			fillHistory: async () => [],
			create: async () => {
				throw new Error("not wired for this test")
			},
			cancel: async () => {
				throw new Error("not wired for this test")
			},
		} as unknown as OperatorContext["limitOrders"],
		balances: testBalanceSource(),
		config: fakeConfig(),
		stop: vi.fn().mockResolvedValue(undefined),
		activity: new ActivityRecorder(data.activity),
		state: data.state,
		bids: data.bids,
		setPaused: (paused: boolean) => data.state.set({ paused }),
		setLogLevel: (level: LogLevel) => loggers.setLevel(level),
		clearAllowlist: vi.fn(),
		applyRebalancing: vi.fn(),
		version: "0.0.0-test",
		startedAt: Date.now(),
		configPath: join(dataDir, "filler-config.toml"),
		chains: [8453, 56],
		...overrides,
	}
}

describe("UiServer (operator mode)", () => {
	let server: UiServer | undefined

	afterEach(() => {
		server?.stop()
		server = undefined
	})

	async function startServer(overrides: Partial<OperatorContext> = {}, deps?: SetupDeps) {
		const filler = fakePauseControl()
		const operator = baseOperator({
			filler,
			balances: testBalanceSource({
				updatedAt: 123,
				status: "fresh",
				chains: [{ chainId: 8453, usdc: 1500, assets: [] }],
				issues: [],
			}),
			...overrides,
		})
		server = new UiServer({ mode: "operator", operator, deps })
		const port = await server.start(0)
		return {
			base: `http://127.0.0.1:${port}`,
			filler,
			dataDir: dirname(operator.configPath!),
			operator,
		}
	}

	async function put(base: string, path: string, body: unknown, headers: Record<string, string> = CSRF) {
		return fetch(`${base}${path}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		})
	}

	it("reads the public order book with route filters and validates the request", async () => {
		const snapshot = {
			id: "USDC/cNGN",
			base: "USDC",
			quote: "cNGN",
			bids: [],
			asks: [],
			bidLiquidity: "0",
			askLiquidity: "0",
			granularity: "10000000000000000",
		}
		const read = vi.fn().mockResolvedValue(snapshot)
		const { base } = await startServer({
			limitOrders: { orderbookSnapshot: read } as unknown as OperatorContext["limitOrders"],
		})
		const response = await fetch(
			`${base}/api/orderbook/snapshot?book=USDC%2FcNGN&sourceChain=EVM-1&fillChain=EVM-8453`,
		)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual(snapshot)
		expect(read).toHaveBeenCalledWith("USDC/cNGN", { sourceChain: "EVM-1", fillChain: "EVM-8453" })
		expect((await fetch(`${base}/api/orderbook/snapshot`)).status).toBe(400)
		expect((await fetch(`${base}/api/orderbook/snapshot?book=a`, { method: "POST", headers: CSRF })).status).toBe(
			405,
		)
	})

	it("distinguishes unknown books from unavailable order books", async () => {
		const read = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new OrderbookRequestError("offline"))
		const { base } = await startServer({
			limitOrders: { orderbookSnapshot: read } as unknown as OperatorContext["limitOrders"],
		})
		expect((await fetch(`${base}/api/orderbook/snapshot?book=a`)).status).toBe(404)
		const response = await fetch(`${base}/api/orderbook/snapshot?book=a`)
		expect(response.status).toBe(502)
		expect(await response.json()).toEqual({ error: "offline" })
	})

	it("reads profitability for a period on the viewer's clock", async () => {
		const summary = { period: "30d", bucket: "day", series: [] }
		const read = vi.fn().mockResolvedValue(summary)
		const { base } = await startServer({
			limitOrders: { profitability: read } as unknown as OperatorContext["limitOrders"],
		})

		const response = await fetch(`${base}/api/analytics/profitability?period=30d&tz=-60`)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual(summary)
		expect(read).toHaveBeenCalledWith("30d", -60)

		// The overview asks for its week without saying so.
		await fetch(`${base}/api/analytics/profitability`)
		expect(read).toHaveBeenLastCalledWith("7d", 0)

		for (const query of ["period=1y", "period=7d&tz=abc", "period=7d&tz=1.5", "period=7d&tz=900"]) {
			expect((await fetch(`${base}/api/analytics/profitability?${query}`)).status).toBe(400)
		}
		expect(
			(await fetch(`${base}/api/analytics/profitability`, { method: "POST", headers: CSRF })).status,
		).toBe(405)
	})

	it("reads one level's orders and validates the level", async () => {
		const read = vi.fn().mockResolvedValue([])
		const { base } = await startServer({
			limitOrders: { orderbookLevelOrders: read } as unknown as OperatorContext["limitOrders"],
		})
		const level = "book=USDC-cNGN&side=BID&fillChain=EVM-8453&priceBucket=1357990000000000000000"
		const response = await fetch(`${base}/api/orderbook/level-orders?${level}&sourceChain=EVM-1`)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([])
		expect(read).toHaveBeenCalledWith("USDC-cNGN", {
			side: "BID",
			fillChain: "EVM-8453",
			priceBucket: "1357990000000000000000",
			sourceChain: "EVM-1",
		})
		for (const query of [
			"side=BID&fillChain=EVM-8453&priceBucket=1",
			"book=a&side=MID&fillChain=EVM-8453&priceBucket=1",
			"book=a&side=ASK&priceBucket=1",
			"book=a&side=ASK&fillChain=EVM-8453&priceBucket=1.5",
		]) {
			expect((await fetch(`${base}/api/orderbook/level-orders?${query}`)).status).toBe(400)
		}
		expect(read).toHaveBeenCalledTimes(1)
	})

	it("serves health and status", async () => {
		const { base } = await startServer()
		const health = await fetch(`${base}/health`)
		expect(await health.json()).toEqual({ status: "ok", mode: "operator", pid: process.pid })

		vi.stubEnv("SIMPLEX_ERROR_REPORTING", "off")
		try {
			expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ errorReporting: false })
		} finally {
			vi.unstubAllEnvs()
		}

		const status = await fetch(`${base}/api/status`)
		expect(status.status).toBe(200)
		const payload = await status.json()
		expect(payload.mode).toBe("operator")
		expect(payload.paused).toBe(false)
		expect(payload.work).toEqual({
			queuedEvaluations: 0,
			evaluating: 0,
			queuedFills: 0,
			activeFills: 0,
			retractions: 0,
			rebalancing: 0,
		})
		expect(payload.chains).toEqual([8453, 56])
		expect(payload.watchOnly).toEqual({ "56": true })
		expect(payload).not.toHaveProperty("strategies")
		expect(payload).not.toHaveProperty("strategyTypes")

		const balances = await fetch(`${base}/api/balances`)
		expect(await balances.json()).toEqual({
			updatedAt: 123,
			status: "fresh",
			chains: [{ chainId: 8453, usdc: 1500, assets: [] }],
			issues: [],
		})
	})

	it("rejects mutating requests without the X-Simplex-UI header", async () => {
		const { base, filler } = await startServer()
		const res = await fetch(`${base}/api/pause`, { method: "POST" })
		expect(res.status).toBe(403)
		expect(filler.paused).toBe(false)

		const pause = await fetch(`${base}/api/pause`, { method: "POST" })
		expect(pause.status).toBe(403)
	})

	it("rejects DNS-name Host headers (DNS rebinding) and serves loopback Hosts", async () => {
		const { base } = await startServer()
		const port = Number(new URL(base).port)
		// A rebound attacker origin presents its own domain in Host.
		expect(await rawRequest(port, "/api/status", "evil.example.com")).toContain("403")
		expect(await rawRequest(port, "/api/status", "evil.example.com:1234")).toContain("403")
		expect(await rawRequest(port, "/health", "evil.example.com")).toContain("403")
		// DNS names that a "startsWith(127.)" prefix test would have accepted: a
		// leading-digit label is a legal hostname, so these must all be rejected.
		expect(await rawRequest(port, "/api/status", "127.0.0.1.evil.example.com")).toContain("403")
		expect(await rawRequest(port, "/api/status", "127.evil.example.com")).toContain("403")
		expect(await rawRequest(port, "/api/status", `127.0.0.1.nip.io:${port}`)).toContain("403")
		expect(await rawRequest(port, "/api/status", "127.")).toContain("403")
		// Legitimate local access keeps working.
		expect(await rawRequest(port, "/api/status", `127.0.0.1:${port}`)).toContain("200")
		expect(await rawRequest(port, "/api/status", `127.0.0.2:${port}`)).toContain("200")
		expect(await rawRequest(port, "/api/status", "localhost")).toContain("200")
	})

	it("refuses API requests a browser sends on behalf of another site", async () => {
		const balances = Object.assign(testBalanceSource(), {
			refresh: vi.fn().mockResolvedValue({ updatedAt: 456, status: "fresh", chains: [], issues: [] }),
		}) as unknown as OperatorContext["balances"] & { refresh: ReturnType<typeof vi.fn> }
		const { base } = await startServer({ balances })

		// What a browser sends for a page on another site, or on another port of this machine.
		for (const site of ["cross-site", "same-site"]) {
			expect(await statusWithHeaders(`${base}/api/balances?refresh=1`, { "Sec-Fetch-Site": site })).toBe(403)
		}
		expect(balances.refresh).not.toHaveBeenCalled()

		// The dashboard's own pages and an address typed into the browser are served.
		expect(await statusWithHeaders(`${base}/api/balances?refresh=1`, { "Sec-Fetch-Site": "same-origin" })).toBe(200)
		expect(await statusWithHeaders(`${base}/api/status`, { "Sec-Fetch-Site": "none" })).toBe(200)
		// So is a client that is not a browser, which sends no such header.
		expect(await statusWithHeaders(`${base}/api/status`, {})).toBe(200)
		// A link from another site still opens the dashboard, and the health check still answers.
		expect(await statusWithHeaders(`${base}/`, { "Sec-Fetch-Site": "cross-site" })).toBe(200)
		expect(await statusWithHeaders(`${base}/health`, { "Sec-Fetch-Site": "cross-site" })).toBe(200)
	})

	it("forbids framing on every response, including rejections", async () => {
		const { base } = await startServer()
		// A framing page cannot read or script this origin, but it does not need
		// to: an invisible overlay makes the operator click the real UI's own
		// buttons. Pause and vault redeem are one click each.
		const expectFramingDenied = async (path: string, init?: Parameters<typeof fetch>[1]) => {
			const res = await fetch(`${base}${path}`, init)
			await res.arrayBuffer()
			expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'")
			expect(res.headers.get("x-frame-options")).toBe("DENY")
			return res
		}
		// The HTML an operator's browser loads, and the JSON API behind it.
		await expectFramingDenied("/")
		await expectFramingDenied("/api/status")
		// Rejections carry it too: the headers are set before any route can
		// return, so every writeHead downstream merges rather than drops them.
		expect((await expectFramingDenied("/api/pause", { method: "POST" })).status).toBe(403)
	})

	it("returns 404 for unknown routes, the removed market routes among them", async () => {
		const { base } = await startServer()
		expect((await fetch(`${base}/api/strategies`)).status).toBe(404)
		expect((await fetch(`${base}/api/strategies/1`, { method: "DELETE", headers: CSRF })).status).toBe(404)
		expect((await fetch(`${base}/api/nope`)).status).toBe(404)
	})

	it("pause/resume toggles the filler and persists the state", async () => {
		const { base, filler, operator } = await startServer()

		const pause = await fetch(`${base}/api/pause`, { method: "POST", headers: CSRF })
		expect(await pause.json()).toEqual({ paused: true })
		expect(filler.paused).toBe(true)
		expect(await operator.data.state.get()).toEqual({ paused: true })

		const resume = await fetch(`${base}/api/resume`, { method: "POST", headers: CSRF })
		expect(await resume.json()).toEqual({ paused: false })
		expect(filler.paused).toBe(false)
		expect(await operator.data.state.get()).toEqual({ paused: false })
	})

	it("reports no halt state and has no reset-halt route", async () => {
		// The overfill self-halt was removed: status carries no `halted`, and the old
		// reset route is an unknown route like any other.
		const { base } = await startServer()

		const status = await (await fetch(`${base}/api/status`)).json()
		expect(status).not.toHaveProperty("halted")
		expect((await fetch(`${base}/api/reset-halt`, { method: "POST", headers: CSRF })).status).toBe(404)
	})

	it("stop drains the runtime via the operator callback", async () => {
		const { base, operator } = await startServer()
		const res = await fetch(`${base}/api/stop`, { method: "POST", headers: CSRF })
		expect(res.status).toBe(202)
		expect(await res.json()).toEqual({ stopping: true })
		expect(await (await fetch(`${base}/health`)).json()).toEqual({
			status: "stopping",
			mode: "operator",
			pid: process.pid,
		})
		await vi.waitFor(() => expect(operator.stop).toHaveBeenCalledTimes(1))
	})

	it("serves order history one page at a time with each order's bids folded in", async () => {
		const { base, operator } = await startServer()
		const activity = operator.data.activity
		await activity.record({ type: "detected", orderId: "order-1" })
		await activity.record({ type: "skipped", orderId: "order-1", reason: "No profitable strategy" })
		await activity.record({ type: "rebalance", success: true, reason: "1/1 transfers executed" })
		await activity.record({ type: "detected", orderId: "order-2" })
		await activity.record({ type: "filled", orderId: "order-2", volumeUsd: 120, profitUsd: 1.2, chainId: 8453 })
		await operator.data.bids.store({ commitment: "order-2", success: false, error: "InsufficientDeposit" })
		await operator.data.bids.store({ commitment: "order-2", success: true, extrinsicHash: "0xext" })

		const first = await (await fetch(`${base}/api/activity/history?page=1&pageSize=1`)).json()
		expect(first.page).toBe(1)
		expect(first.network).toBe("mainnet")
		expect(first.total).toBe(2)
		expect(first.orders).toHaveLength(1)
		expect(first.orders[0].orderId).toBe("order-2")
		expect(first.orders[0].events.map((e: { type: string }) => e.type)).toEqual(["filled", "detected"])
		expect(first.orders[0].bids.map((b: { success: boolean }) => b.success)).toEqual([true, false])
		expect(first.other.map((e: { type: string }) => e.type)).toEqual(["rebalance"])

		const second = await (await fetch(`${base}/api/activity/history?page=2&pageSize=1`)).json()
		expect(second.orders.map((o: { orderId: string }) => o.orderId)).toEqual(["order-1"])
		expect(second.orders[0].bids).toEqual([])

		const beyond = await (await fetch(`${base}/api/activity/history?page=9&pageSize=1`)).json()
		expect(beyond.orders).toEqual([])
		expect(beyond.total).toBe(2)
	})

	it("serves the order activity feed with paging", async () => {
		const { base, operator } = await startServer()
		const activity = operator.data.activity
		await activity.record({ type: "detected", orderId: "order-1" })
		await activity.record({ type: "skipped", orderId: "order-1", reason: "No profitable strategy" })
		await activity.record({ type: "filled", orderId: "order-2", volumeUsd: 120, profitUsd: 1.2, chainId: 8453 })

		const res = await (await fetch(`${base}/api/activity/orders?limit=2`)).json()
		expect(res.events).toHaveLength(2)
		expect(res.events[0].type).toBe("filled")
		expect(res.events[1].reason).toBe("No profitable strategy")

		const older = await (await fetch(`${base}/api/activity/orders?limit=10&before=${res.events[1].id}`)).json()
		expect(older.events).toHaveLength(1)
		expect(older.events[0].type).toBe("detected")
	})

	it("streams live activity over SSE", async () => {
		const { base, operator } = await startServer()
		const recorder = operator.activity

		const controller = new AbortController()
		const response = await fetch(`${base}/api/events`, { signal: controller.signal })
		expect(response.headers.get("content-type")).toContain("text/event-stream")
		const reader = response.body!.getReader()

		recorder.record({ type: "detected", orderId: "live-order" })

		let received = ""
		while (!received.includes("live-order")) {
			const { value, done } = await reader.read()
			if (done) break
			received += new TextDecoder().decode(value)
		}
		controller.abort()

		const dataLine = received.split("\n").find((line) => line.startsWith("data: "))
		expect(dataLine).toBeDefined()
		expect(JSON.parse(dataLine!.slice(6)).orderId).toBe("live-order")
	})

	it("changes the log level and persists it", async () => {
		const { base, operator } = await startServer()
		const res = await fetch(`${base}/api/log-level`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ level: "warn" }),
		})
		expect(await res.json()).toEqual({ level: "warn", persisted: true })
		const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
		expect(written.simplex.logging).toBe("warn")

		const bad = await fetch(`${base}/api/log-level`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ level: "loud" }),
		})
		expect(bad.status).toBe(400)
	})

	it("keeps runtime config edits encrypted through the desktop persistence adapter", async () => {
		const key = Buffer.alloc(32, 9)
		const { base, operator } = await startServer({
			writeConfigFile: (path, content) => encryptedConfigStore(path, key).write(path, content),
		})
		const response = await fetch(`${base}/api/log-level`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ level: "warn" }),
		})
		expect(await response.json()).toEqual({ level: "warn", persisted: true })
		const ciphertext = readFileSync(operator.configPath!, "utf8")
		expect(isEncryptedConfig(ciphertext)).toBe(true)
		expect(ciphertext).not.toContain("0xab")
		const written = parse(encryptedConfigStore(operator.configPath!, key).read()) as FillerConfigFile
		expect(written.simplex.logging).toBe("warn")
		expect(written.simplex.signer).toEqual(operator.config.simplex.signer)
	})

	describe("order allowlist", () => {
		const users = [`0x${"11".repeat(20)}`, `0x${"22".repeat(20)}`]
		const bySource = { "EVM-8453": [`0x${"33".repeat(20)}`] }
		const configured = async (base: string) =>
			((await (await fetch(`${base}/api/config`)).json()) as { allowlist?: unknown }).allowlist
		const clear = (base: string) => fetch(`${base}/api/allowlist`, { method: "DELETE", headers: CSRF })

		it.each([
			["no allowlist section", undefined, undefined],
			["a section with nothing set in it", {}, undefined],
			["a list for every chain", { users }, { users, bySource: {} }],
			["a list for one source chain", { bySource }, { users: [], bySource }],
			["both", { users, bySource }, { users, bySource }],
			// The filler holds orders to an empty list too, and then fills for nobody.
			["a list that is set but empty", { users: [] }, { users: [], bySource: {} }],
		])("reports the allowlist only while one is in force: %s", async (_name, allowlist, reported) => {
			const { base } = await startServer({ config: { ...fakeConfig(), allowlist } })
			expect(await configured(base)).toEqual(reported)
		})

		it("clears the allowlist from the running filler and from the config file", async () => {
			const clearAllowlist = vi.fn()
			const { base, operator } = await startServer({
				clearAllowlist,
				config: { ...fakeConfig(), allowlist: { users, bySource } },
			})

			const cleared = await clear(base)
			expect(cleared.status).toBe(200)
			expect(await cleared.json()).toEqual({ cleared: true, persisted: true })
			expect(clearAllowlist).toHaveBeenCalledTimes(1)
			expect(operator.config.allowlist).toBeUndefined()
			const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
			expect(written.allowlist).toBeUndefined()
			// The rest of the config is written back as it was.
			expect(written.simplex.signer).toEqual(operator.config.simplex.signer)
			expect(await configured(base)).toBeUndefined()

			// Asked again, there is none to clear and the filler is left alone.
			expect(await (await clear(base)).json()).toEqual({ cleared: false })
			expect(clearAllowlist).toHaveBeenCalledTimes(1)
		})

		it("clears an allowlist from a config that is kept encrypted", async () => {
			const key = Buffer.alloc(32, 9)
			const { base, operator } = await startServer({
				config: { ...fakeConfig(), allowlist: { users } },
				writeConfigFile: (path, content) => encryptedConfigStore(path, key).write(path, content),
			})

			expect(await (await clear(base)).json()).toEqual({ cleared: true, persisted: true })
			expect(isEncryptedConfig(readFileSync(operator.configPath!, "utf8"))).toBe(true)
			const written = parse(encryptedConfigStore(operator.configPath!, key).read()) as FillerConfigFile
			expect(written.allowlist).toBeUndefined()
			expect(written.simplex.signer).toEqual(operator.config.simplex.signer)
		})

		it("says so when the cleared allowlist could not be written to the config", async () => {
			const clearAllowlist = vi.fn()
			const { base } = await startServer({
				clearAllowlist,
				config: { ...fakeConfig(), allowlist: { users } },
				writeConfigFile: () => {
					throw new Error("disk full")
				},
			})

			// It is cleared for this run all the same.
			expect(await (await clear(base)).json()).toEqual({ cleared: true, persisted: false })
			expect(clearAllowlist).toHaveBeenCalledTimes(1)
			expect(await configured(base)).toBeUndefined()
		})

		it("has no route that sets or edits the allowlist", async () => {
			const clearAllowlist = vi.fn()
			const { base, operator } = await startServer({
				clearAllowlist,
				config: { ...fakeConfig(), allowlist: { users } },
			})

			for (const method of ["PUT", "POST", "GET"]) {
				const body = method === "GET" ? undefined : JSON.stringify({ users: [] })
				const response = await fetch(`${base}/api/allowlist`, { method, headers: CSRF, body })
				expect(response.status).toBe(405)
			}
			expect(clearAllowlist).not.toHaveBeenCalled()
			expect(operator.config.allowlist).toEqual({ users })
		})
	})

	it("exposes vault controls only when a vault is configured", async () => {
		const none = await startServer()
		expect((await fetch(`${none.base}/api/vault/sweep`, { method: "POST", headers: CSRF })).status).toBe(409)
		server?.stop()

		const vault = "0x00000000000000000000000000000000000000aa"
		const asset = "0x00000000000000000000000000000000000000bb"
		const sweepNow = vi.fn().mockResolvedValue({
			submitted: [],
			skipped: [
				{
					chain: "EVM-8453",
					vault,
					asset,
					symbol: "USDC",
					decimals: 6,
					reason: "deposits-closed",
					walletBalance: 8_000_000_000n,
					threshold: 5_000_000_000n,
					maxDeposit: 0n,
				},
			],
		})
		const redeemAll = vi.fn().mockResolvedValue(undefined)
		const reconfigure = vi.fn().mockResolvedValue(undefined)
		const { base } = await startServer({ vault: { sweepNow, redeemAll, reconfigure } })
		const sweep = await fetch(`${base}/api/vault/sweep`, { method: "POST", headers: CSRF })
		expect(sweep.status).toBe(200)
		expect(sweepNow).toHaveBeenCalledTimes(1)
		// The pass's outcome reaches the dashboard with amounts already formatted, so an empty
		// sweep can say whether the wallet or the vault is the reason.
		expect(await sweep.json()).toEqual({
			ok: true,
			submitted: [],
			skipped: [
				{
					chain: "EVM-8453",
					vault,
					symbol: "USDC",
					reason: "deposits-closed",
					walletBalance: "8000",
					threshold: "5000",
				},
			],
		})
		expect((await fetch(`${base}/api/vault/redeem`, { method: "POST", headers: CSRF })).status).toBe(200)
		expect(redeemAll).toHaveBeenCalledTimes(1)
	})

	it("reports rebalancing configuration and triggers", async () => {
		const unconfigured = await startServer()
		expect(await (await fetch(`${unconfigured.base}/api/rebalancing`)).json()).toEqual({ configured: false })
		server?.stop()

		const config = fakeConfig()
		config.rebalancing = { triggerPercentage: 0.5, baseBalances: { USDC: { "8453": "10000" } } }
		const checkTriggers = vi.fn().mockResolvedValue({ triggeredChains: [] })
		const { base } = await startServer({ config, rebalancing: { checkTriggers } })
		const res = await (await fetch(`${base}/api/rebalancing`)).json()
		expect(res.configured).toBe(true)
		expect(res.triggerPercentage).toBe(0.5)
		expect(res.triggers).toEqual({ triggeredChains: [] })
	})

	it("updates the vault set at runtime and persists it", async () => {
		const sweepNow = vi.fn().mockResolvedValue(undefined)
		const redeemAll = vi.fn().mockResolvedValue(undefined)
		const reconfigure = vi.fn().mockResolvedValue(undefined)
		const { base, operator } = await startServer({ vault: { sweepNow, redeemAll, reconfigure } })

		const vaults = [
			{
				chain: "EVM-8453",
				vault: "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6",
				threshold: "5000",
				minBalance: "3000",
			},
		]
		const res = await fetch(`${base}/api/vault`, { method: "PUT", headers: CSRF, body: JSON.stringify({ vaults }) })
		expect(await res.json()).toEqual({ applied: true, restartNeeded: false, persisted: true })
		expect(reconfigure).toHaveBeenCalledWith(vaults, undefined)
		const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
		expect(written.vault?.vaults).toEqual(vaults)

		// invalid rows rejected before any application
		const bad = await fetch(`${base}/api/vault`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({
				vaults: [{ chain: "EVM-8453", vault: "0xabc", threshold: "10", minBalance: "20" }],
			}),
		})
		expect(bad.status).toBe(400)
	})

	it("reports restart-needed when no vault venue exists at boot", async () => {
		const vaultPreflight = vi.fn().mockResolvedValue(undefined)
		const { base, operator } = await startServer({ vaultPreflight })
		const vaults = [{ chain: "EVM-8453", vault: "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6" }]
		const res = await fetch(`${base}/api/vault`, { method: "PUT", headers: CSRF, body: JSON.stringify({ vaults }) })
		expect(await res.json()).toEqual({ applied: false, restartNeeded: true, persisted: true })
		expect(vaultPreflight).toHaveBeenCalledWith(vaults)
		const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
		expect(written.vault?.vaults).toEqual(vaults)
	})

	it("rejects a vault set that fails preflight instead of persisting it", async () => {
		const vaultPreflight = vi
			.fn()
			.mockRejectedValue(new Error("Vaults A and B on EVM-8453 share the underlying asset USDC"))
		const { base, operator } = await startServer({ vaultPreflight })
		const res = await fetch(`${base}/api/vault`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({
				vaults: [
					{ chain: "EVM-8453", vault: "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6" },
					{ chain: "EVM-8453", vault: "0x616a4E1db48e22028f6bbf20444Cd3b8e3273738" },
				],
			}),
		})
		expect(res.status).toBe(400)
		expect((await res.json()).error).toContain("share the underlying asset")
		expect(existsSync(operator.configPath!)).toBe(false)
	})

	it("executes an operator send and surfaces the tx hash", async () => {
		const send = vi.fn().mockResolvedValue({ txHash: "0xabc123", sponsored: true, redeemed: false })
		const { base } = await startServer({ send })

		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}
		const res = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ txHash: "0xabc123", sponsored: true, redeemed: false })
		expect(send).toHaveBeenCalledWith(body)

		// invalid inputs rejected before reaching the sender
		for (const bad of [
			{ ...body, to: "0x123" },
			{ ...body, amount: "0" },
			{ ...body, amount: "" },
			{ chain: "EVM-8453" },
		]) {
			const rejected = await fetch(`${base}/api/send`, {
				method: "POST",
				headers: CSRF,
				body: JSON.stringify(bad),
			})
			expect(rejected.status).toBe(400)
		}
		expect(send).toHaveBeenCalledTimes(1)

		// sender errors surface as 400 with the message
		send.mockRejectedValueOnce(new Error("Insufficient token balance"))
		const failed = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })
		expect(failed.status).toBe(400)
		expect((await failed.json()).error).toContain("Insufficient")
	})

	it("reports an unconfirmed operator send as pending and records no wallet-history row", async () => {
		const userOpHash = ("0x" + "ab".repeat(32)) as `0x${string}`
		const send = vi.fn().mockRejectedValue(
			new SubmittedUnconfirmedError("unconfirmed", "EVM-8453", {
				kind: "userOp",
				userOpHash,
				nonce: 0n,
				nonceKey: 0n,
				expires: true,
				submittedAt: Date.now(),
			}),
		)
		const { base } = await startServer({ send })
		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}
		const post = () => fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })

		const res = await post()
		expect(res.status).toBe(202)
		const payload = await res.json()
		expect(payload).toMatchObject({ pending: true, sponsored: true, userOpHash })
		expect(payload.message).toContain("not confirmed")
		// A balance check cannot show an op still in the pool, so the message says it may land and to wait.
		expect(payload.message).toContain("may still land")
		// A sponsored send has no wallet-history row, so the message must not send the operator
		// there; it names the UserOp hash to look up instead.
		expect(payload.message).not.toContain("wallet history")
		expect(payload.message).toContain(userOpHash)
		expect(payload.message).toContain("look that UserOp up on the bundler")
		expect(payload.message).toContain("recipient's balance")
		expect(payload.message).not.toContain("explorer")
		// A UserOp has no tx hash until it lands, so none is reported — and no history row is written.
		expect(payload.txHash).toBeUndefined()
		const history = await (await fetch(`${base}/api/wallet/history`)).json()
		expect(history.txs).toHaveLength(0)

		// Any other error stays a plain 400.
		send.mockRejectedValueOnce(new Error("Insufficient token balance"))
		const failed = await post()
		expect(failed.status).toBe(400)
		expect((await failed.json()).error).toContain("Insufficient")
	})

	it("says a send may have been submitted when the bundler could not be asked at all", async () => {
		const userOpHash = ("0x" + "ab".repeat(32)) as `0x${string}`
		const send = vi.fn().mockRejectedValue(
			new SubmittedUnconfirmedError(
				"lost",
				"EVM-8453",
				{ kind: "userOp", userOpHash, nonce: 0n, nonceKey: 0n, expires: true, submittedAt: Date.now() },
				true,
			),
		)
		const { base } = await startServer({ send })
		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}

		const res = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })

		expect(res.status).toBe(202)
		const payload = await res.json()
		expect(payload).toMatchObject({ pending: true, sponsored: true, userOpHash })
		expect(payload.message).toContain("may have been submitted")
		expect(payload.message).toContain(userOpHash)
		expect(payload.message).not.toContain("wallet history")
	})

	it("answers a send refused by a pending earlier op with a wait message and no hash", async () => {
		const send = vi.fn().mockRejectedValue(new PendingOpOnNonceError("pending", "EVM-8453", 3n, 0n))
		const { base } = await startServer({ send })
		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}

		const res = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })

		expect(res.status).toBe(202)
		const payload = await res.json()
		expect(payload).toEqual({
			pending: true,
			sponsored: true,
			message: "An earlier sponsored operation from this wallet is still pending; wait for it to land before sending again.",
		})
		const history = await (await fetch(`${base}/api/wallet/history`)).json()
		expect(history.txs).toHaveLength(0)
	})

	it("reports an unconfirmed native send as pending with its tx hash and records it", async () => {
		const txHash = ("0x" + "cd".repeat(32)) as `0x${string}`
		const send = vi
			.fn()
			.mockRejectedValue(
				new SubmittedUnconfirmedError("unconfirmed", "EVM-8453", { kind: "tx", txHash, nonce: 4, submittedAt: Date.now() }),
			)
		const { base } = await startServer({ send })

		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}
		const res = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })

		expect(res.status).toBe(202)
		const payload = await res.json()
		expect(payload).toMatchObject({ pending: true, sponsored: false, txHash })
		// A native tx has a hash to check, so its message keeps the explorer wording.
		expect(payload.message).toContain("explorer")
		// The hash is known, so the send is recorded in the wallet history like a confirmed one.
		const history = await (await fetch(`${base}/api/wallet/history`)).json()
		expect(history.txs).toMatchObject([{ txHash, sponsored: false, kind: "send" }])
	})

	it("does not list vault shares among send token options", async () => {
		const vaultAddress = "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6"
		const config = fakeConfig()
		config.vault = { vaults: [{ chain: "EVM-8453", vault: vaultAddress }] }
		const { base } = await startServer({ config })
		const configDto = await (await fetch(`${base}/api/config`)).json()
		const tokens = configDto.sendTokens["EVM-8453"] as Array<{ address: string; symbol: string }>
		expect(tokens[0]).toEqual({ symbol: "ETH", address: "native" })
		expect(configDto.sendTokens["EVM-56"][0]).toEqual({ symbol: "BNB", address: "native" })
		expect(tokens.some((t) => t.address.toLowerCase() === vaultAddress.toLowerCase())).toBe(false)
		expect(configDto.knownVaults["EVM-8453"].length).toBeGreaterThan(0)
	})

	it("lists curated vaults for every chain on the running network, not only the running ones", async () => {
		const { base } = await startServer()
		const configDto = await (await fetch(`${base}/api/config`)).json()
		const chains = Object.keys(configDto.knownVaults)
		// Running chain plus the other mainnet chains that ship Aave stata vaults.
		expect(chains).toEqual(expect.arrayContaining(["EVM-8453", "EVM-1", "EVM-42161", "EVM-137", "EVM-56"]))
		expect(chains.some((key) => key === "EVM-11155111")).toBe(false)
		const ethereum = configDto.knownVaults["EVM-1"] as Array<{ label: string; asset: string }>
		expect(ethereum.map((v) => v.asset)).toEqual(expect.arrayContaining(["USDC", "USDT"]))
	})

	it("records operator sends in the wallet history and merges fill txs", async () => {
		const send = vi.fn().mockResolvedValue({ txHash: "0xabc123", sponsored: true, redeemed: true })
		const { base, operator } = await startServer({ send })
		const activity = operator.data.activity
		await activity.record({ type: "filled", orderId: "0xorder", txHash: "0xf1", chainId: 56 })
		await activity.record({ type: "skipped", orderId: "0xother", reason: "unprofitable" }) // no tx hash — not history

		const body = {
			chain: "EVM-8453",
			token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			amount: "25",
			to: "0x5b2c3e25243634732eE94525Ae98aEc404c82506",
		}
		const res = await fetch(`${base}/api/send`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })
		expect(res.status).toBe(200)

		const history = await (await fetch(`${base}/api/wallet/history`)).json()
		expect(history.txs).toHaveLength(2)
		expect(history.txs.find((t: { kind: string }) => t.kind === "send")).toMatchObject({
			chainId: 8453,
			token: "USDC",
			amount: "25",
			to: body.to,
			txHash: "0xabc123",
			orderId: null,
			sponsored: true,
		})
		// A fill names its order, so a client can link the two.
		expect(history.txs.find((t: { kind: string }) => t.kind === "fill")).toMatchObject({
			chainId: 56,
			txHash: "0xf1",
			orderId: "0xorder",
		})
	})

	it("says what the solver's fills of an order moved in all, for the order history", async () => {
		const e18 = (whole: string) => `${whole}${"0".repeat(18)}`
		const settlement = (id: number, commitment: string, transactionHash: string, paid: string, taken: string) => ({
			id,
			limitOrderId: "limit-1",
			book: "USDT-cNGN",
			base: "USDT",
			quote: "cNGN",
			side: "BID" as const,
			price: e18("1480"),
			amount: paid,
			amountIn: taken,
			filledAt: "2026-12-31 16:42:41",
			commitment,
			transactionHash,
			logIndex: id,
		})
		const settled = [
			settlement(1, "0xtwice", "0xf1", e18("1480"), e18("1")),
			settlement(2, "0xtwice", "0xf2", e18("2960"), e18("2")),
			settlement(3, "0xmixed", "0xf3", e18("1480"), e18("1")),
		]
		const { base, operator } = await startServer({
			limitOrders: { fillHistory: async () => settled } as unknown as OperatorContext["limitOrders"],
		})
		const activity = operator.data.activity
		const [usdt, cngn] = [`0x${"a1".repeat(20)}`, `0x${"a3".repeat(20)}`]
		const order = {
			user: `0x${"01".repeat(20)}`,
			source: "EVM-56",
			destination: "EVM-8453",
			placedTxHash: null,
			referrer: null,
			inputs: [{ token: usdt, amount: "208895500", symbol: "USDT", decimals: 6 }],
			outputs: [{ token: cngn, amount: "300600624500", symbol: "CNGN", decimals: 6 }],
			deadline: "1",
		}
		const logged = (released: string, credited: string) => ({
			inputs: [{ token: usdt, amount: released }],
			outputs: [{ token: cngn, amount: credited }],
		})
		const fill = { type: "filled" as const, chainId: 8453, order }
		// Seen and never filled by this solver.
		await activity.record({ type: "detected", orderId: "0xseen", order })
		// Filled from before a fill kept amounts of its own: what it came to is not known.
		await activity.record({ ...fill, orderId: "0xlegacy", txHash: "0xf0" })
		// Filled twice, a part each time, and both settled.
		await activity.record({ ...fill, orderId: "0xtwice", txHash: "0xf1", fill: logged("1000000", "1439000000") })
		await activity.record({ ...fill, orderId: "0xtwice", txHash: "0xf2", fill: logged("2000000", "2878000000") })
		// Filled twice, one settled and one known by its log alone: added at the finer precision.
		await activity.record({ ...fill, orderId: "0xmixed", txHash: "0xf3", fill: logged("1000000", "1439000000") })
		await activity.record({ ...fill, orderId: "0xmixed", txHash: "0xf4", fill: logged("500000", "719500000") })

		const history = await (await fetch(`${base}/api/activity/history`)).json()
		const filled = Object.fromEntries(
			(history.orders as Array<{ orderId: string; filled: unknown }>).map((row) => [row.orderId, row.filled]),
		)
		const shown = (symbol: string, amount: string) => ({ symbol, amount, decimals: 18, icon: symbol, vault: false })
		expect(filled).toEqual({
			"0xseen": null,
			"0xlegacy": null,
			"0xtwice": { in: shown("USDT", e18("3")), out: shown("cNGN", e18("4440")) },
			"0xmixed": { in: shown("USDT", "1500000000000000000"), out: shown("cNGN", "2199500000000000000000") },
		})
	})

	it("shows a fill at what it moved, and not at the size of its order", async () => {
		const e18 = (whole: string) => `${whole}${"0".repeat(18)}`
		let nextId = 1
		// A settlement against the operator's bid on USDT-cNGN: what was charged, what was released.
		const settlement = (commitment: string, transactionHash: string | null, logIndex: number, paid: string, taken: string | null) => ({
			id: nextId++,
			limitOrderId: "limit-1",
			book: "USDT-cNGN",
			base: "USDT",
			quote: "cNGN",
			side: "BID" as const,
			price: e18("1480"),
			amount: paid,
			amountIn: taken,
			filledAt: "2026-12-31 16:42:41",
			commitment,
			transactionHash,
			logIndex,
		})
		const settled = [
			settlement("0xpart", "0xf1", 4, e18("97041"), e18("65")),
			// Two fills of one order in one transaction, recorded out of order.
			settlement("0xtwice", "0xf5", 9, e18("2960"), e18("2")),
			settlement("0xtwice", "0xf5", 6, e18("1480"), e18("1")),
			// A sell settles the other way round: it pays the base and takes the quote.
			{ ...settlement("0xsold", "0xf6", 1, e18("3"), e18("4446")), side: "ASK" as const },
			// Not this fill: another transaction of the same order, one with no transaction on
			// record, and one from before what a fill took in was kept.
			settlement("0xsecond", "0xelsewhere", 1, e18("1"), e18("1")),
			settlement("0xsecond", null, 1, e18("1"), e18("1")),
			settlement("0xboth", "0xf3", 1, e18("1"), null),
		]
		const { base, operator } = await startServer({
			limitOrders: { fillHistory: async () => settled } as unknown as OperatorContext["limitOrders"],
		})
		const activity = operator.data.activity
		const [usdt, usdc, cngn] = [`0x${"a1".repeat(20)}`, `0x${"a2".repeat(20)}`, `0x${"a3".repeat(20)}`]
		const leg = (token: string, symbol: string, amount: string) => ({ token, amount, symbol, decimals: 6 })
		const summary = (inputs: ReturnType<typeof leg>[], outputs: ReturnType<typeof leg>[]) => ({
			user: `0x${"01".repeat(20)}`,
			source: "EVM-8453",
			destination: "EVM-8453",
			placedTxHash: null,
			referrer: null,
			inputs,
			outputs,
			deadline: "1",
		})
		const one = summary([leg(usdt, "USDT", "208895500")], [leg(cngn, "cNGN", "300600624500")])
		const two = summary(
			[leg(usdt, "USDT", "100000000"), leg(usdc, "USDC", "50000000")],
			[leg(cngn, "cNGN", "148000000000"), leg(cngn, "cNGN", "74000000000")],
		)
		const logged = (inputs: Array<[string, string]>, outputs: Array<[string, string]>) => ({
			inputs: inputs.map(([token, amount]) => ({ token, amount })),
			outputs: outputs.map(([token, amount]) => ({ token, amount })),
		})
		const fill = { type: "filled" as const, chainId: 8453 }
		// A fill from before any of its own amounts were kept: all there is to show is the order.
		await activity.record({ ...fill, orderId: "0xlegacy", txHash: "0xf0", order: one })
		// A fill that settled under a third of its order, above the order's rate: it was charged
		// more than the order was credited with.
		await activity.record({
			...fill,
			orderId: "0xpart",
			txHash: "0xF1",
			order: one,
			fill: logged([[usdt, "65000000"]], [[cngn, "93535000000"]]),
		})
		// Fills that are not settled show what their logs report. One of the second leg alone,
		// the first reported at zero, and one of both legs.
		await activity.record({
			...fill,
			orderId: "0xsecond",
			txHash: "0xf2",
			order: two,
			fill: logged([[usdt, "0"], [usdc, "20000000"]], [[cngn, "0"], [cngn, "29600000000"]]),
		})
		await activity.record({
			...fill,
			orderId: "0xboth",
			txHash: "0xf3",
			order: two,
			fill: logged([[usdt, "10000000"], [usdc, "5000000"]], [[cngn, "14800000000"], [cngn, "7400000000"]]),
		})
		// One whose order is not known yet: the tokens go by their addresses.
		await activity.record({ ...fill, orderId: "0xunnamed", txHash: "0xf4", fill: logged([[usdt, "7"]], [[cngn, "9"]]) })
		// Two fills of one order in one transaction, and a sell.
		await activity.record({ ...fill, orderId: "0xtwice", txHash: "0xf5", order: one })
		await activity.record({ ...fill, orderId: "0xtwice", txHash: "0xf5", order: one })
		await activity.record({ ...fill, orderId: "0xsold", txHash: "0xf6" })

		const history = await (await fetch(`${base}/api/wallet/history`)).json()
		const rows = (history.txs as Array<{ id: string; orderId: string; in: unknown; out: unknown }>).map((row) => [
			row.orderId,
			row.id.replace(/^fill-\d+/, "fill"),
			row.in,
			row.out,
		])
		const shown = (symbol: string, amount: string, decimals: number | null = 6) => ({
			symbol,
			amount,
			decimals,
			icon: decimals === null ? "" : symbol,
			vault: false,
		})
		// Newest first.
		expect(rows).toEqual([
			["0xsold", "fill", shown("cNGN", e18("4446"), 18), shown("USDT", e18("3"), 18)],
			["0xtwice", "fill", shown("USDT", e18("2"), 18), shown("cNGN", e18("2960"), 18)],
			["0xtwice", "fill", shown("USDT", e18("1"), 18), shown("cNGN", e18("1480"), 18)],
			["0xunnamed", "fill", shown(usdt, "7", null), shown(cngn, "9", null)],
			["0xboth", "fill", shown("USDT", "10000000"), shown("cNGN", "14800000000")],
			["0xboth", "fill-1", shown("USDC", "5000000"), shown("cNGN", "7400000000")],
			["0xsecond", "fill", shown("USDC", "20000000"), shown("cNGN", "29600000000")],
			["0xpart", "fill", shown("USDT", e18("65"), 18), shown("cNGN", e18("97041"), 18)],
			["0xlegacy", "fill", shown("USDT", "208895500"), shown("cNGN", "300600624500")],
		])
	})

	it("updates rebalancing settings at runtime and persists them", async () => {
		const checkTriggers = vi.fn().mockResolvedValue({ triggeredChains: [] })
		const { base, operator } = await startServer({ rebalancing: { checkTriggers } })

		const body = { triggerPercentage: 0.4, baseBalances: { USDC: { "8453": "12000" } } }
		const res = await fetch(`${base}/api/rebalancing`, { method: "PUT", headers: CSRF, body: JSON.stringify(body) })
		expect(await res.json()).toEqual({ applied: true, restartNeeded: false, persisted: true })
		expect(operator.applyRebalancing).toHaveBeenCalledWith({
			triggerPercentage: 0.4,
			baseBalances: { USDC: { "8453": "12000" } },
		})
		const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
		expect(written.rebalancing?.triggerPercentage).toBe(0.4)

		const badTrigger = await fetch(`${base}/api/rebalancing`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ triggerPercentage: 1.5, baseBalances: { USDC: { "1": "10" } } }),
		})
		expect(badTrigger.status).toBe(400)
		expect((await badTrigger.json()).error).toMatch(/triggerPercentage must be a number between 0 and 1/)

		const badBase = await fetch(`${base}/api/rebalancing`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ triggerPercentage: 0.4, baseBalances: { USDC: { "1": "-1" } } }),
		})
		expect(badBase.status).toBe(400)
		expect((await badBase.json()).error).toMatch(/must be a number >= 0/)
		expect(operator.applyRebalancing).toHaveBeenCalledTimes(1)
	})

	it("serves the running config without any word of a secret phrase", async () => {
		const phrase = "zebra walnut giraffe umbrella quantum lizard oyster pumpkin volcano kangaroo jaguar tomato"
		const config = fakeConfig()
		config.simplex.signer = { type: SignerType.SecretPhrase, phrase, accountIndex: 2 }
		const { base } = await startServer({ config })

		const response = await fetch(`${base}/api/config`)
		expect(response.status).toBe(200)
		const text = await response.text()
		for (const word of phrase.split(" ")) expect(text.toLowerCase()).not.toContain(word)
		expect(parse(JSON.parse(text).toml).simplex.signer).toEqual({
			type: "secretPhrase",
			phrase: "****",
			accountIndex: 2,
		})
	})

	it("serves the masked running config", async () => {
		const { base } = await startServer()
		const res = await (await fetch(`${base}/api/config`)).json()
		expect(res.toml).toContain("[simplex.signer]")
		expect(res.toml).not.toContain('key = "0xab"')
		expect(res.logLevel).toBe("info")
	})

	it("serves static SPA files with an index.html fallback", async () => {
		const uiDistDir = mkdtempSync(join(tmpdir(), "simplex-dist-"))
		writeFileSync(join(uiDistDir, "index.html"), "<html>spa</html>")
		writeFileSync(join(uiDistDir, "manifest.webmanifest"), "{}")
		writeFileSync(join(uiDistDir, "sw.js"), "self.addEventListener('fetch', () => {})")
		mkdirSync(join(uiDistDir, "assets"))
		writeFileSync(join(uiDistDir, "assets", "app.js"), "console.log(1)")

		server = new UiServer({ mode: "operator", uiDistDir, operator: baseOperator() })
		const port = await server.start(0)
		const base = `http://127.0.0.1:${port}`

		expect(await (await fetch(base)).text()).toBe("<html>spa</html>")
		const js = await fetch(`${base}/assets/app.js`)
		expect(js.headers.get("content-type")).toContain("text/javascript")
		const manifest = await fetch(`${base}/manifest.webmanifest`)
		expect(manifest.headers.get("content-type")).toContain("application/manifest+json")
		const serviceWorker = await fetch(`${base}/sw.js`)
		expect(serviceWorker.headers.get("content-type")).toContain("text/javascript")
		// client-routed path falls back to the SPA shell
		expect(await (await fetch(`${base}/setup/step-2`)).text()).toBe("<html>spa</html>")
		// traversal is blocked (fetch normalizes ../, so send the raw path over a socket)
		const traversal = await rawRequest(port, "/../secret.txt")
		expect(traversal).toContain("403")
	})

	// A create stores an order each time it runs, and two orders rest on the same
	// balance. A client that cannot tell whether its request arrived names it with a
	// `requestId` and sends it again.
	describe("creating a limit order", () => {
		let stopLogs: (() => void) | undefined

		afterEach(() => {
			stopLogs?.()
			stopLogs = undefined
			vi.restoreAllMocks()
		})

		/** What a create is answered with: the stored order and what became of its posting. */
		const posted = (id: string) => ({ order: { id, status: "open" }, result: { kind: "accepted" } })

		/** A controller that stores a new order each time it is asked. */
		function numbered() {
			let made = 0
			return vi.fn(async (_request: CreateLimitOrderRequest) => posted(`order-${++made}`))
		}

		async function creating(create: (request: CreateLimitOrderRequest) => Promise<unknown>) {
			const { base } = await startServer({
				limitOrders: { create } as unknown as OperatorContext["limitOrders"],
			})
			const send = (body: unknown) =>
				fetch(`${base}/api/limit-orders`, {
					method: "POST",
					headers: { "Content-Type": "application/json", ...CSRF },
					body: JSON.stringify(body),
				})
			/** The id of the order a create was answered with. */
			const orderOf = async (body: unknown) => {
				const res = await send(body)
				expect(res.status).toBe(200)
				return ((await res.json()) as { order: { id: string } }).order.id
			}
			return { send, orderOf }
		}

		/** Resolves once the server has answered `count` creates from what it remembered. */
		function repeatsAnswered() {
			let repeats = 0
			stopLogs = addLogSink({
				write(line) {
					if (JSON.parse(line).msg === "Limit order create sent again; answering with the first one's result") {
						repeats++
					}
				},
			})
			return (count: number) => vi.waitFor(() => expect(repeats).toBe(count))
		}

		it("runs every create that carries no requestId", async () => {
			const create = numbered()
			const { orderOf } = await creating(create)

			expect(await orderOf(CREATE_REQUEST)).toBe("order-1")
			expect(await orderOf(CREATE_REQUEST)).toBe("order-2")
			expect(create).toHaveBeenLastCalledWith(CREATE_REQUEST)
		})

		it("answers a create sent again with the order the first one stored", async () => {
			const create = numbered()
			const { send } = await creating(create)

			const first = await send({ ...CREATE_REQUEST, requestId: "request-0001" })
			// The same fields written in another order are the same request.
			const again = await send(
				Object.fromEntries(Object.entries({ ...CREATE_REQUEST, requestId: "request-0001" }).reverse()),
			)

			expect([first.status, again.status]).toEqual([200, 200])
			expect(await again.json()).toEqual(posted("order-1"))
			expect(await first.json()).toEqual(posted("order-1"))
			expect(create).toHaveBeenCalledTimes(1)
			// The id names the request and is no part of the order that is created.
			expect(create).toHaveBeenCalledWith(CREATE_REQUEST)
		})

		it("makes a create sent again wait for the first while it is being handled", async () => {
			let finish: (answer: unknown) => void = () => {}
			const create = vi.fn(
				(_request: CreateLimitOrderRequest) =>
					new Promise<unknown>((resolve) => {
						finish = resolve
					}),
			)
			const { send } = await creating(create)
			const repeats = repeatsAnswered()

			const first = send({ ...CREATE_REQUEST, requestId: "request-0002" })
			await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
			const second = send({ ...CREATE_REQUEST, requestId: "request-0002" })
			// The second has arrived, and the first has still not been answered.
			await repeats(1)
			expect(create).toHaveBeenCalledTimes(1)

			finish(posted("only"))
			const answers = await Promise.all([first, second])
			expect(answers.map((res) => res.status)).toEqual([200, 200])
			expect(await Promise.all(answers.map((res) => res.json()))).toEqual([posted("only"), posted("only")])
			expect(create).toHaveBeenCalledTimes(1)
		})

		it("gives a create that waited the first one's refusal, and runs the next", async () => {
			let refuse: (reason: unknown) => void = () => {}
			const create = vi
				.fn<(request: CreateLimitOrderRequest) => Promise<unknown>>()
				.mockImplementationOnce(
					() =>
						new Promise((_resolve, reject) => {
							refuse = reject
						}),
				)
				.mockResolvedValueOnce(posted("corrected"))
			const { send, orderOf } = await creating(create)
			const repeats = repeatsAnswered()

			const first = send({ ...CREATE_REQUEST, requestId: "request-0003" })
			await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
			const second = send({ ...CREATE_REQUEST, requestId: "request-0003" })
			await repeats(1)

			refuse(new LimitOrderValidationError("amountOut is below the dust floor"))
			for (const res of await Promise.all([first, second])) {
				expect(res.status).toBe(400)
				expect(await res.json()).toEqual({ error: "amountOut is below the dust floor" })
			}
			// Nothing was stored, so the id is free for the request once it is put right.
			expect(await orderOf({ ...CREATE_REQUEST, amountOut: "2000000", requestId: "request-0003" })).toBe(
				"corrected",
			)
			expect(create).toHaveBeenCalledTimes(2)
		})

		it("refuses a requestId that is not 8 to 64 letters, digits, '_' or '-'", async () => {
			const create = numbered()
			const { send, orderOf } = await creating(create)

			const refused = [
				"",
				"short-7",
				"x".repeat(65),
				"has a space",
				"slash/123456",
				"dot.1234567",
				12345678,
				null,
				["request-0001"],
			]
			for (const requestId of refused) {
				const res = await send({ ...CREATE_REQUEST, requestId })
				expect({ requestId, status: res.status }).toEqual({ requestId, status: 400 })
				expect(await res.json()).toEqual({
					error: "requestId must be 8 to 64 characters, each a letter, a digit, '_' or '-'",
				})
			}
			expect(create).not.toHaveBeenCalled()

			// The shortest and the longest that are taken.
			expect(await orderOf({ ...CREATE_REQUEST, requestId: "aZ09_-aZ" })).toBe("order-1")
			expect(await orderOf({ ...CREATE_REQUEST, requestId: "x".repeat(64) })).toBe("order-2")
		})

		it("does not remember a create that stored nothing", async () => {
			const create = vi
				.fn<(request: CreateLimitOrderRequest) => Promise<unknown>>()
				.mockRejectedValueOnce(new LimitOrderValidationError("amountOut is below the dust floor"))
				.mockRejectedValueOnce(new OrderbookRequestError("offline"))
				.mockResolvedValueOnce(posted("third"))
			const { send, orderOf } = await creating(create)
			const request = { ...CREATE_REQUEST, requestId: "request-0004" }

			expect((await send(request)).status).toBe(400)
			expect((await send(request)).status).toBe(502)
			expect(await orderOf(request)).toBe("third")
			// That one stored its order, so from here on the id is answered from memory.
			expect(await orderOf(request)).toBe("third")
			expect(create).toHaveBeenCalledTimes(3)
		})

		it("stores one order when the first create failed after storing it and is sent again", async () => {
			// The real service, with a signer that does not answer: the row is written and
			// then the posting fails, so the caller is told of a failure and the order exists.
			const { service, store } = limitOrderService(fakeClient([]))
			const internals = service as unknown as { contractService: { prepareLimitOrderUserOp: () => Promise<never> } }
			internals.contractService.prepareLimitOrderUserOp = async () => {
				throw new Error("the signer did not answer")
			}
			const { send } = await creating((request) => service.create(request))
			const request = { ...CREATE_REQUEST, requestId: "request-0005" }

			// Answered with the order that exists and why it is not on the book.
			const first = await send(request)
			expect(first.status).toBe(202)
			const answer = await first.json()
			const [stored] = await store.list()
			expect(answer).toEqual({
				order: JSON.parse(JSON.stringify(stored)),
				result: { kind: "failed", code: "REQUEST_FAILED", message: "the signer did not answer", retryable: true },
			})

			// The same answer again, and nothing new stored.
			const again = await send(request)
			expect(again.status).toBe(202)
			expect(await again.json()).toEqual(answer)
			expect(await store.list()).toHaveLength(1)

			// Without the id there is nothing to tell the two apart, and each is stored.
			expect((await send(CREATE_REQUEST)).status).toBe(202)
			expect(await store.list()).toHaveLength(2)
		})

		it("takes the same requestId with other order fields as another order, and remembers both", async () => {
			const create = numbered()
			const { orderOf } = await creating(create)
			const one = { ...CREATE_REQUEST, requestId: "request-0006" }
			const other = { ...CREATE_REQUEST, amountOut: "1600000", requestId: "request-0006" }

			expect(await orderOf(one)).toBe("order-1")
			expect(await orderOf(other)).toBe("order-2")
			expect(await orderOf(other)).toBe("order-2")
			// The second did not take the first one's place: each is answered from memory.
			expect(await orderOf(one)).toBe("order-1")
			expect(create).toHaveBeenCalledTimes(2)
		})

		it("forgets a create ten minutes after it was answered", async () => {
			const create = numbered()
			const { orderOf } = await creating(create)
			const request = { ...CREATE_REQUEST, requestId: "request-0007" }
			const answeredAt = 1_800_000_000_000
			const now = vi.spyOn(Date, "now").mockReturnValue(answeredAt)

			expect(await orderOf(request)).toBe("order-1")
			now.mockReturnValue(answeredAt + 10 * 60 * 1000 - 1)
			expect(await orderOf(request)).toBe("order-1")
			now.mockReturnValue(answeredAt + 10 * 60 * 1000)
			expect(await orderOf(request)).toBe("order-2")
		})

		it("remembers every create still being handled or answered in the last ten minutes, however many follow", async () => {
			let finish: (answer: unknown) => void = () => {}
			const others = numbered()
			const create = vi.fn((request: CreateLimitOrderRequest) =>
				create.mock.calls.length === 1
					? new Promise<unknown>((resolve) => {
							finish = resolve
						})
					: others(request),
			)
			const { send, orderOf } = await creating(create)
			const repeats = repeatsAnswered()
			const named = (n: number) => ({ ...CREATE_REQUEST, requestId: `request-${String(n).padStart(4, "0")}` })

			const slow = send(named(0))
			await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
			for (let n = 1; n <= 300; n++) expect(await orderOf(named(n))).toBe(`order-${n}`)

			// The one that is stuck is waited for and not run a second time.
			const again = send(named(0))
			await repeats(1)
			finish(posted("slow"))
			for (const res of await Promise.all([slow, again])) expect(await res.json()).toEqual(posted("slow"))
			expect(await orderOf(named(1))).toBe("order-1")
			expect(await orderOf(named(300))).toBe("order-300")
			expect(create).toHaveBeenCalledTimes(301)

			// Once they have lapsed the next create clears them out.
			const now = Date.now()
			vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1000)
			expect(await orderOf(named(301))).toBe("order-301")
			expect((server as unknown as { creates: Map<string, unknown> }).creates.size).toBe(1)
		})
	})

	/** Two chain rows aligned with the operator's running chain ids. */
	function chainsConfig(): FillerConfigFile {
		const config = fakeConfig()
		config.chains = [
			{ rpcUrls: ["https://base.example"] },
			{ rpcUrls: ["https://bsc.example"] },
		]
		return config
	}

	describe("enabling fills", () => {
		const refreshed = { updatedAt: 456, status: "fresh" as const, chains: [], issues: [] }
		const refreshable = () =>
			Object.assign(testBalanceSource(), {
				refresh: vi.fn().mockResolvedValue(refreshed),
			}) as unknown as Required<OperatorContext["balances"]> & { refresh: ReturnType<typeof vi.fn> }
		const enable = (base: string, body: unknown) =>
			fetch(`${base}/api/chains/enable-fills`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })

		it("delegates on a running chain and answers with refreshed balances", async () => {
			const enableFills = vi.fn().mockResolvedValue(undefined)
			const { base } = await startServer({ enableFills, balances: refreshable() })
			const res = await enable(base, { chainId: 56 })
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual(refreshed)
			expect(enableFills).toHaveBeenCalledWith(56)
		})

		it("says why fills could not be enabled", async () => {
			const enableFills = vi
				.fn()
				.mockRejectedValue(new Error("The filler wallet needs USDT on BNB Chain before it can fill there"))
			const { base } = await startServer({ enableFills })
			const res = await enable(base, { chainId: 56 })
			expect(res.status).toBe(409)
			expect((await res.json()).error).toContain("needs USDT on BNB Chain")
		})

		it("refuses a request that names no chain", async () => {
			const enableFills = vi.fn()
			const { base } = await startServer({ enableFills })
			expect((await enable(base, {})).status).toBe(400)
			expect(enableFills).not.toHaveBeenCalled()
		})

		it("re-reads every chain's balances when asked to refresh", async () => {
			const balances = refreshable()
			const { base } = await startServer({ balances })
			expect(await (await fetch(`${base}/api/balances`)).json()).toEqual(balances.getSnapshot())
			expect(balances.refresh).not.toHaveBeenCalled()
			expect(await (await fetch(`${base}/api/balances?refresh=1`)).json()).toEqual(refreshed)
			expect(balances.refresh).toHaveBeenCalledTimes(1)
		})
	})

	it("lists the configured chains alongside the wizard's catalog for their network", async () => {
		const { base } = await startServer({ config: chainsConfig() })
		const dto = await (await fetch(`${base}/api/chains`)).json()
		expect(dto.chains).toEqual([
			{
				chainId: 8453,
				stateMachineId: "EVM-8453",
				label: "Base",
				rpcUrls: ["https://base.example"],
				bundlerUrl: "https://bundler.polytope.technology/base",
				watchOnly: false,
				running: true,
			},
			{
				chainId: 56,
				stateMachineId: "EVM-56",
				label: "BNB Chain",
				rpcUrls: ["https://bsc.example"],
				bundlerUrl: "https://bundler.polytope.technology/bsc",
				watchOnly: false,
				running: true,
			},
		])
		expect(dto.globalWatchOnly).toBe(false)
		// The catalog is every selectable chain on the network — configured ones
		// included, since the editor toggles them in place like the wizard does.
		expect(dto.network).toBe("mainnet")
		const catalogIds = dto.catalog.map((c: { chainId: number }) => c.chainId)
		expect(catalogIds).toEqual(expect.arrayContaining([1, 8453, 56, 42161, 137]))
		expect(catalogIds).not.toContain(84532)
	})

	it("scopes the catalog to testnet when the configured chains are testnets", async () => {
		const config = chainsConfig()
		const { base } = await startServer({ config, chains: [84532, 11155111] })
		const dto = await (await fetch(`${base}/api/chains`)).json()
		expect(dto.network).toBe("testnet")
		// Only the testnets Hyperbridge runs a bundler for can be enabled.
		expect(dto.catalog.map((c: { chainId: number }) => c.chainId)).toEqual([80002, 97])
	})

	it("replaces the chain set: probes only new endpoints, persists, and asks for a restart", async () => {
		const fetchChainId = vi.fn(async (url: string) => (url.includes("arb") ? 42161 : 8453))
		const { base, operator } = await startServer({ config: chainsConfig() }, { fetchChainId })
		// Drop BNB Chain, add Arbitrum, and give Base a second quorum provider.
		const res = await put(base, "/api/chains", {
			chains: [
				{ chainId: 8453, rpcUrls: ["https://base.example", "https://base-two.example"] },
				{ chainId: 42161, rpcUrls: ["https://arb.example"], watchOnly: true },
			],
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ applied: false, restartNeeded: true, persisted: true, removed: [56] })
		// The pre-existing Base endpoint is not re-probed; the two new ones are.
		expect(fetchChainId.mock.calls.map((c) => c[0]).sort()).toEqual([
			"https://arb.example",
			"https://base-two.example",
		])
		expect(operator.config.chains).toHaveLength(2)
		expect(operator.config.simplex.watchOnly).toEqual({ "42161": true })

		const written = parse(readFileSync(operator.configPath!, "utf-8")) as FillerConfigFile
		expect(written.chains[1]).toEqual({ rpcUrls: ["https://arb.example"] })
		// The rewritten file keeps the chain rows identifiable — the TOML has no chain id.
		expect(readFileSync(operator.configPath!, "utf-8")).toContain("# Arbitrum")

		// The new row is reported as configured but not yet live.
		const dto = await (await fetch(`${base}/api/chains`)).json()
		expect(dto.chains.map((c: { chainId: number; running: boolean }) => [c.chainId, c.running])).toEqual([
			[8453, true],
			[42161, false],
		])
	})

	it("rejects chain edits that boot would reject, with nothing persisted", async () => {
		const fetchChainId = vi.fn(async () => 999)
		const { base, operator } = await startServer({ config: chainsConfig() }, { fetchChainId })
		const base8453 = { chainId: 8453, rpcUrls: ["https://base.example"] }

		const empty = await put(base, "/api/chains", { chains: [] })
		expect((await empty.json()).error).toContain("at least one chain")

		const sameHost = await put(base, "/api/chains", {
			chains: [{ ...base8453, rpcUrls: ["https://base.example", "https://base.example/two"] }],
		})
		expect((await sameHost.json()).error).toContain("different domains")

		const noBundler = await put(base, "/api/chains", {
			chains: [base8453, { chainId: 11155111, rpcUrls: ["https://sepolia.example"] }],
		})
		expect((await noBundler.json()).error).toContain("Hyperbridge runs no bundler for Sepolia")

		const uncovered = await put(base, "/api/chains", {
			chains: [base8453, { chainId: 999, rpcUrls: ["https://odd.example"], watchOnly: true }],
		})
		expect((await uncovered.json()).error).toContain("No confirmation policy")

		const wrongChain = await put(base, "/api/chains", {
			chains: [{ ...base8453, rpcUrls: ["https://impostor.example"] }],
		})
		expect((await wrongChain.json()).error).toContain("reports chain 999, expected 8453")

		expect(operator.config.chains).toHaveLength(2)
		expect(existsSync(operator.configPath!)).toBe(false)
	})

	it("refuses to drop a chain that still holds a funding venue", async () => {
		const config = chainsConfig()
		config.vault = { vaults: [{ chain: "EVM-56", vault: "0x1111111111111111111111111111111111111111" }] }
		const { base, operator } = await startServer({ config }, { fetchChainId: vi.fn(async () => 8453) })
		const res = await put(base, "/api/chains", {
			chains: [{ chainId: 8453, rpcUrls: ["https://base.example"] }],
		})
		expect(res.status).toBe(400)
		expect((await res.json()).error).toContain("vault treasury")
		expect(operator.config.chains).toHaveLength(2)
	})

	it("writes a testnet confirmation policy for an added testnet chain", async () => {
		const { base, operator } = await startServer(
			{ config: chainsConfig() },
			{ fetchChainId: vi.fn(async () => 84532) },
		)
		const res = await put(base, "/api/chains", {
			chains: [
				{ chainId: 8453, rpcUrls: ["https://base.example"] },
				// Hyperbridge runs no bundler on Base Sepolia, so it can only be watched.
				{ chainId: 84532, rpcUrls: ["https://base-sepolia.example"], watchOnly: true },
			],
		})
		expect(res.status).toBe(200)
		expect(operator.config.confirmationPolicies?.["84532"]?.points.length).toBeGreaterThan(0)
	})

	it("keeps a global watch-only switch intact when the chain set changes", async () => {
		const config = chainsConfig()
		config.simplex.watchOnly = true
		const { base, operator } = await startServer({ config }, { fetchChainId: vi.fn(async () => 8453) })
		const dto = await (await fetch(`${base}/api/chains`)).json()
		expect(dto.globalWatchOnly).toBe(true)
		expect(dto.chains.every((c: { watchOnly: boolean }) => c.watchOnly)).toBe(true)

		await put(base, "/api/chains", {
			chains: [{ chainId: 8453, rpcUrls: ["https://base.example"] }],
		})
		// Expanding it per chain would stop validateConfig treating this as an
		// all-watch-only (signer-less) config.
		expect(operator.config.simplex.watchOnly).toBe(true)
	})

	it("serves the wizard's stateless probes in operator mode but not its stateful routes", async () => {
		// The Alchemy check probes the first derived URL, which is Ethereum's.
		const fetchChainId = vi.fn(async (url: string) => (url.includes("eth-mainnet") ? 1 : 8453))
		const { base } = await startServer({ config: chainsConfig() }, { fetchChainId })
		const rpc = await fetch(`${base}/api/setup/validate-rpc`, {
			method: "POST",
			headers: CSRF,
			body: JSON.stringify({ urls: ["https://base.example"], expectedChainId: 8453 }),
		})
		expect(await rpc.json()).toMatchObject({ ok: true })

		// The chain editor prefills endpoints from one Alchemy key, like the wizard.
		const alchemy = await fetch(`${base}/api/setup/validate-alchemy-key`, {
			method: "POST",
			headers: CSRF,
			body: JSON.stringify({ apiKey: "test-key", network: "mainnet" }),
		})
		const prefill = await alchemy.json()
		expect(prefill.valid).toBe(true)
		const base8453 = prefill.chains.find((c: { chainId: number }) => c.chainId === 8453)
		expect(base8453.rpcUrl).toContain("test-key")
		expect(base8453.bundlerUrl).toBeUndefined()

		expect((await fetch(`${base}/api/setup/defaults`)).status).toBe(410)
		expect(
			(await fetch(`${base}/api/setup/save-and-start`, { method: "POST", headers: CSRF, body: "{}" })).status,
		).toBe(410)
	})

	// The dashboard's Logs page: a backfill request, then an SSE tail that
	// resumes from the last seq the page holds. Both filter identically.
	describe("logs", () => {
		/** A buffer wired to its own context, so a test writes records by logging them. */
		function logSource(level: LogLevel = "trace") {
			const logs = new LogStore()
			const loggers = new LoggerContext({ level })
			loggers.addSink(logs.sink())
			return { logs, loggers, log: loggers.get("filler") }
		}

		/**
		 * Opens an SSE tail and resolves once `expect` records have arrived (or the
		 * deadline passes). Event-driven rather than deadline-driven: a fixed
		 * collection window turns a loaded CI box into a spurious failure.
		 */
		function tail(
			base: string,
			path: string,
			options: { expect?: number; deadlineMs?: number; whileOpen?: () => void } = {},
		): Promise<{
			records: LogRecordDto[]
			headers: Record<string, string | string[] | undefined>
			events: string[]
		}> {
			const { expect: wanted = 0, deadlineMs = 3000, whileOpen } = options
			return new Promise((resolve, reject) => {
				const request = get(`${base}${path}`, (res) => {
					const records: LogRecordDto[] = []
					const events: string[] = []
					let settled = false
					const finish = () => {
						if (settled) return
						settled = true
						clearTimeout(deadline)
						request.destroy()
						resolve({ records, headers: res.headers, events })
					}
					const deadline = setTimeout(finish, deadlineMs)
					// A frame larger than a TCP segment arrives split across chunks, so
					// only whole lines can be parsed; the remainder carries over.
					let buffer = ""
					res.setEncoding("utf-8")
					res.on("data", (chunk: string) => {
						buffer += chunk
						const lines = buffer.split("\n")
						buffer = lines.pop() ?? ""
						for (const line of lines) {
							if (line.startsWith("data: ")) records.push(JSON.parse(line.slice(6)))
							else if (line.startsWith("event: ")) events.push(line.slice(7).trim())
						}
						if (wanted > 0 && records.length >= wanted) finish()
					})
					// The replay is written before the response is readable here, so the
					// side effect runs once a first chunk has landed.
					if (whileOpen) setTimeout(whileOpen, 20)
					if (wanted === 0) finish()
				})
				request.on("error", (err) => {
					// destroy() to end the tail surfaces here; the records are already resolved.
					if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err)
				})
			})
		}

		it("GET /api/logs reports the level actually configured, with launch coverage", async () => {
			const { logs, log } = logSource()
			log.info({ chain: "EVM-8453" }, "Scanned block")
			log.error({ reason: "insufficient allowance" }, "Fill reverted")
			const config = fakeConfig()
			// Not the route's `?? "info"` fallback: a configured level must survive.
			config.simplex.logging = "warn"
			const { base } = await startServer({ logs, config })

			const dto = await (await fetch(`${base}/api/logs`)).json()
			expect(dto.level).toBe("warn")
			expect(dto.captured).toBe(2)
			expect(dto.capacity).toBeGreaterThanOrEqual(2)
			expect(dto.persisted).toBe(false)
			expect(dto.records.map((r: LogRecordDto) => r.msg)).toEqual(["Scanned block", "Fill reverted"])
		})

		it("GET /api/logs filters by level, search and after", async () => {
			const { logs, log } = logSource()
			log.debug("Curve quote resolved")
			log.warn({ endpoint: "https://rpc.example" }, "Provider fell behind")
			log.error("Fill reverted")
			const { base } = await startServer({ logs })

			const at = async (query: string) =>
				(await (await fetch(`${base}/api/logs?${query}`)).json()).records.map((r: LogRecordDto) => r.msg)

			expect(await at("level=warn")).toEqual(["Provider fell behind", "Fill reverted"])
			expect(await at("q=rpc.example")).toEqual(["Provider fell behind"])
			expect(await at("after=2")).toEqual(["Fill reverted"])
			expect(await at("limit=1")).toEqual(["Fill reverted"])
			// An unknown level is not a 400: it falls back to no level filter.
			expect(await at("level=nonsense")).toHaveLength(3)
		})

		it("caps ?limit= however large the caller asks for", async () => {
			const { logs, log } = logSource()
			for (let i = 0; i < 12; i++) log.info(`line ${i}`)
			const { base } = await startServer({ logs })

			const dto = await (await fetch(`${base}/api/logs?limit=999999`)).json()
			// MAX_LOG_PAGE, not the caller's number — an operator cannot ask the
			// filler to serialize an unbounded page.
			expect(dto.records.length).toBeLessThanOrEqual(2000)
			expect(dto.records).toHaveLength(12)
		})

		it("the log routes report unavailable when nothing registered a store", async () => {
			const { base } = await startServer()

			expect((await fetch(`${base}/api/logs`)).status).toBe(409)
			expect((await fetch(`${base}/api/logs/stream`)).status).toBe(409)
		})

		it("the log routes reject the wrong method and non-operator mode", async () => {
			const { logs } = logSource()
			const { base } = await startServer({ logs })

			expect((await fetch(`${base}/api/logs`, { method: "POST", headers: CSRF })).status).toBe(405)
			expect((await fetch(`${base}/api/logs/stream`, { method: "POST", headers: CSRF })).status).toBe(405)
		})

		it("GET /api/logs/stream serves an event stream, replays the backfill, then streams new records", async () => {
			const { logs, log } = logSource()
			log.info("Scanned block")
			log.error("Fill reverted")
			const { base } = await startServer({ logs })

			const { records, headers } = await tail(base, "/api/logs/stream?level=info", {
				expect: 3,
				whileOpen: () => log.warn("Provider fell behind"),
			})
			// EventSource refuses any other content type outright.
			expect(headers["content-type"]).toBe("text/event-stream")
			expect(records.map((r) => r.msg)).toEqual(["Scanned block", "Fill reverted", "Provider fell behind"])
		})

		it("after skips the replay without silencing the live tail", async () => {
			const { logs, log } = logSource()
			log.info("Scanned block")
			const { base } = await startServer({ logs })

			const { records } = await tail(base, "/api/logs/stream?after=1", {
				expect: 1,
				whileOpen: () => log.info("Order detected"),
			})
			expect(records.map((r) => r.msg)).toEqual(["Order detected"])
		})

		it("a stale after — a seq from before the filler restarted — still replays and streams", async () => {
			const { logs, log } = logSource()
			log.info("Scanned block")
			const { base } = await startServer({ logs })

			// `after` resumes the replay; a seq that outlived the process it came
			// from must not leave the page permanently blank.
			const { records } = await tail(base, "/api/logs/stream?after=99999", {
				expect: 2,
				whileOpen: () => log.info("Order detected"),
			})
			expect(records.map((r) => r.msg)).toEqual(["Scanned block", "Order detected"])
		})

		it("the stream's level and search apply to live records too", async () => {
			const { logs, log } = logSource()
			const { base } = await startServer({ logs })

			const { records } = await tail(base, "/api/logs/stream?level=warn&q=quorum", {
				expect: 1,
				whileOpen: () => {
					log.info({ module: "quorum" }, "quorum is fine")
					log.warn("Provider fell behind")
					log.error({ endpoint: "quorum-rpc" }, "Fill reverted")
				},
			})
			expect(records.map((r) => r.msg)).toEqual(["Fill reverted"])
		})

		it("records logged while the replay is in flight are not lost", async () => {
			const { logs, log } = logSource()
			log.info("from the backfill")
			const { base } = await startServer({ logs })

			// The replay is awaited (it can read the launch file), so anything logged
			// during it has to be held and emitted in seq order afterwards.
			const { records } = await tail(base, "/api/logs/stream", {
				expect: 2,
				whileOpen: () => log.info("logged during the replay"),
			})
			expect(records.map((r) => r.msg)).toEqual(["from the backfill", "logged during the replay"])
			expect(records.map((r) => r.seq)).toEqual([1, 2])
		})

		it("PUT /api/log-level moves the filler in both directions and persists it", async () => {
			const { logs, loggers, log } = logSource("info")
			const operator = baseOperator({ logs, setLogLevel: (level: LogLevel) => loggers.setLevel(level) })
			const { base } = await startServer(operator)

			expect((await put(base, "/api/log-level", { level: "debug" })).status).toBe(200)
			log.debug("now recorded")
			expect(operator.config.simplex.logging).toBe("debug")

			// Lowering is allowed: it is how an operator stops a long-running filler
			// from writing a log file it does not want.
			expect((await put(base, "/api/log-level", { level: "error" })).status).toBe(200)
			log.warn("no longer recorded")
			log.error("still recorded")
			expect(operator.config.simplex.logging).toBe("error")

			const dto = await (await fetch(`${base}/api/logs`)).json()
			expect(dto.level).toBe("error")
			expect(dto.records.map((r: LogRecordDto) => r.msg)).toEqual(["now recorded", "still recorded"])
		})

		it("PUT /api/log-level rejects a level that is not one of the five", async () => {
			const { logs } = logSource()
			const { base } = await startServer({ logs })

			const response = await put(base, "/api/log-level", { level: "chatty" })
			expect(response.status).toBe(400)
			expect((await response.json()).error).toContain("must be one of")
		})

		/**
		 * The record that says the level changed carries a `level` field of its own,
		 * which collides with pino's — the one line documenting the change used to
		 * vanish from the page it was logged for.
		 */
		it("the level-change record itself survives into the feed", async () => {
			const { logs } = logSource()
			const { base } = await startServer({ logs })
			await put(base, "/api/log-level", { level: "debug" })

			// The UI server logs on the process-wide context, so drive the store the
			// same way handleLogLevel does and assert the record survives parsing.
			const processLike = new LoggerContext({ level: "info" })
			processLike.addSink(logs.sink())
			processLike.audit("ui").warn({ level: "debug" }, "Log level changed from the UI")

			const dto = await (await fetch(`${base}/api/logs?q=Log+level+changed`)).json()
			expect(dto.records).toHaveLength(1)
			expect(dto.records[0].level).toBe("warn")
			expect(JSON.parse(dto.records[0].detail)).toEqual({ level: "debug" })
		})

		/**
		 * The replay writes its whole page without yielding, so the socket cannot
		 * drain during it. A byte-threshold guard therefore fired on a reader who
		 * was never given the chance, and the `gap` it emitted made the page re-run
		 * the feed, replay the same page, and trip again — a livelock on a healthy
		 * operator over the tunnel.
		 */
		it("a large replay reports no gap to a reader that is keeping up", async () => {
			const { logs, log } = logSource()
			for (let i = 0; i < 1200; i++) log.info({ blob: "x".repeat(2000) }, `line ${i}`)
			const { base } = await startServer({ logs })

			// ~2.4MB of frames — comfortably past the 1MB the old guard allowed.
			const { records, events } = await tail(base, "/api/logs/stream", { expect: 1200, deadlineMs: 10_000 })
			expect(events).not.toContain("gap")
			expect(records).toHaveLength(1200)
			expect(records[0].msg).toBe("line 0")
			expect(records[1199].msg).toBe("line 1199")
		})

		it("stop() ends open log tails instead of leaving them hanging", async () => {
			const { logs } = logSource()
			const { base } = await startServer({ logs })
			// Resolves "ended" only if the server actually terminated the response.
			const ended = new Promise<string>((resolve) => {
				const request = get(`${base}/api/logs/stream`, (res) => {
					res.resume()
					res.on("end", () => resolve("ended"))
					res.on("close", () => resolve("ended"))
				})
				request.on("error", () => resolve("errored"))
				setTimeout(() => {
					request.destroy()
					resolve("still open")
				}, 2000)
			})
			await new Promise((r) => setTimeout(r, 50))

			server!.stop()
			server = undefined
			expect(await ended).toBe("ended")
		})
	})
})

describe("UiServer (init mode)", () => {
	let server: UiServer | undefined

	afterEach(() => {
		server?.stop()
		server = undefined
	})

	it("refuses non-loopback binds", async () => {
		server = new UiServer({
			mode: "init",
			setup: { configPath: "/tmp/x.toml", onSaveAndStart: async () => {} },
		})
		await expect(server.start(0, "0.0.0.0")).rejects.toThrow(/loopback/)
	})

	it("reports init status and gates operator endpoints", async () => {
		const stop = vi.fn().mockResolvedValue(undefined)
		server = new UiServer({
			mode: "init",
			version: "0.16.2",
			setup: { configPath: "/tmp/x.toml", onSaveAndStart: async () => {}, stop },
		})
		const port = await server.start(0)
		const base = `http://127.0.0.1:${port}`

		expect(await (await fetch(`${base}/api/status`)).json()).toEqual({
			mode: "init",
			version: "0.16.2",
			starting: false,
		})
		expect((await fetch(`${base}/api/balances`)).status).toBe(409)
		expect((await fetch(`${base}/api/pause`, { method: "POST", headers: CSRF })).status).toBe(409)

		const stopResponse = await fetch(`${base}/api/stop`, { method: "POST", headers: CSRF })
		expect(stopResponse.status).toBe(202)
		expect(await stopResponse.json()).toEqual({ stopping: true })
		expect(await (await fetch(`${base}/health`)).json()).toEqual({
			status: "stopping",
			mode: "init",
			pid: process.pid,
		})
		await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
	})

	it("refuses to stop setup while save-and-start is booting", async () => {
		const stop = vi.fn().mockResolvedValue(undefined)
		server = new UiServer({
			mode: "init",
			setup: { configPath: "/tmp/x.toml", onSaveAndStart: async () => {}, stop },
		})
		server.setStartState("starting")
		const port = await server.start(0)
		const response = await fetch(`http://127.0.0.1:${port}/api/stop`, { method: "POST", headers: CSRF })
		expect(response.status).toBe(409)
		expect(stop).not.toHaveBeenCalled()
	})

	it("enterOperatorMode flips the live server", async () => {
		server = new UiServer({
			mode: "init",
			setup: { configPath: "/tmp/x.toml", onSaveAndStart: async () => {} },
		})
		const port = await server.start(0)
		const base = `http://127.0.0.1:${port}`

		server.enterOperatorMode(baseOperator({ chains: [1] }))

		const status = await (await fetch(`${base}/api/status`)).json()
		expect(status.mode).toBe("operator")
		const startStatus = await (await fetch(`${base}/api/setup/start-status`)).json()
		expect(startStatus.state).toBe("running")
		expect((await fetch(`${base}/api/setup/defaults`)).status).toBe(410)
	})
})
