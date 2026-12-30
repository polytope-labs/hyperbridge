import { describe, it, expect, afterEach, vi } from "vitest"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "toml"
import { UiServer, type OperatorContext } from "@/services/server/UiServer"
import { markDevice, type TunnelDevice } from "@/services/server/http-util"
import type { SetupDeps } from "@/services/server/setup-api"
import type { TunnelControls } from "@/services/tunnel/TunnelService"
import type { TunnelStatusDto } from "@/services/server/dto"
import type { FillerConfigFile } from "@/config/filler-toml"
import { ActivityRecorder } from "@/data/recorder"
import { MemoryDataStore } from "@/data/memory"
import { addLogSink, configureLogger, getLogger } from "@/services/Logger"
import { SignerType } from "@/services/wallet"

const CSRF = { "X-Simplex-UI": "1", "Content-Type": "application/json" }

const PHONE: TunnelDevice = { fingerprint: "SHA256:phone", label: "Phone" }

/**
 * One request over a channel handed to the server the way the tunnel hands one
 * in: a real TCP pair whose server end is named for a paired device and given to
 * `accept()`, which is what marks it as tunnelled.
 */
async function tunnelRequest(
	server: UiServer,
	path: string,
	opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
	const pairer = createNetServer()
	await new Promise<void>((resolve) => pairer.listen(0, "127.0.0.1", () => resolve()))
	const { port } = pairer.address() as { port: number }
	const accepted = new Promise<Socket>((resolve) => pairer.once("connection", resolve))
	const client = netConnect(port, "127.0.0.1")
	await new Promise<void>((resolve, reject) => {
		client.once("connect", () => resolve())
		client.once("error", reject)
	})
	const channel = await accepted
	pairer.close()
	markDevice(channel, PHONE)
	if (!server.accept(channel)) throw new Error("The UI server is not listening")
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				createConnection: () => client,
				path,
				method: opts.method ?? "GET",
				headers: { Host: "127.0.0.1", ...opts.headers },
			},
			(res) => {
				let body = ""
				res.setEncoding("utf8")
				res.on("data", (chunk: string) => {
					body += chunk
				})
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
			},
		)
		req.on("error", reject)
		req.end(opts.body)
	})
}

/** An in-memory tunnel: records what the UI asked for, no sockets. */
function fakeTunnel(): TunnelControls & {
	calls: unknown[]
	enabled: boolean
	relay: string
	devices: string[]
	pairing?: { expiresAt: number }
} {
	const state = {
		calls: [] as unknown[],
		enabled: false,
		relay: "simplex.tunnel.polytope.technology:443",
		devices: [] as string[],
		pairing: undefined as { expiresAt: number } | undefined,
	}
	const status = (): TunnelStatusDto => ({
		enabled: state.enabled,
		state: state.enabled ? "connected" : "disabled",
		relay: state.relay,
		port: state.enabled ? 24567 : undefined,
		hostFingerprint: "SHA256:host",
		operatorFingerprint: "SHA256:operator",
		devices: state.devices.map((label, i) => ({
			fingerprint: `SHA256:dev${i}`,
			label,
			addedAt: 1,
			connected: false,
			canConnect: true,
		})),
		activeConnections: 0,
		connection: {
			host: state.relay.split(":")[0],
			port: state.enabled ? 24567 : undefined,
			username: "simplex",
			hostFingerprint: "SHA256:host",
			localForward: "8686:127.0.0.1:8686",
		},
		pairing: state.pairing,
	})
	return Object.assign(state, {
		status,
		configure: vi.fn(async (update: { enabled?: boolean; relay?: string }) => {
			state.calls.push(update)
			if (update.enabled !== undefined) state.enabled = update.enabled
			if (update.relay !== undefined) state.relay = update.relay
		}),
		addDevice: vi.fn((label: string, publicKey: string) => {
			if (publicKey === "bad") throw new Error("Not a valid SSH public key")
			state.devices.push(label)
			const device = status().devices.at(-1)!
			return { device, publicKey, connection: status().connection }
		}),
		removeDevice: vi.fn((fingerprint: string) => {
			const index = Number(fingerprint.replace("SHA256:dev", ""))
			if (Number.isNaN(index) || index >= state.devices.length) return false
			state.devices.splice(index, 1)
			return true
		}),
		offerPairing: vi.fn(() => {
			state.pairing = { expiresAt: 1790000300000 }
			return { ...state.pairing, expiresInMs: 300_000, code: '{"simplexPairing":1,"token":"secret-token"}' }
		}),
		cancelPairing: vi.fn((expiresAt: number) => {
			if (state.pairing?.expiresAt !== expiresAt) return false
			state.pairing = undefined
			return true
		}),
	})
}

function operatorContext(tunnel?: TunnelControls): OperatorContext & { configPath: string } {
	const dataDir = mkdtempSync(join(tmpdir(), "simplex-ui-tunnel-"))
	const data = new MemoryDataStore()
	const config: FillerConfigFile = {
		simplex: {
			signer: { type: SignerType.PrivateKey, key: "0xab" },
			substratePrivateKey: "seed",
			hyperbridgeWsUrl: "wss://example",
		},
		chains: [],
	}
	return {
		// Every running filler has limit orders: they are what it prices from.
		limitOrders: {
			list: async () => ({ orders: [] }),
			get: async () => null,
			create: async () => {
				throw new Error("not wired for this test")
			},
			cancel: async () => {
				throw new Error("not wired for this test")
			},
		} as never,
		filler: {
			pause() {},
			resume() {},
			isPaused: () => false,
			getWorkSnapshot: () => ({
				queuedEvaluations: 0,
				evaluating: 0,
				queuedFills: 0,
				activeFills: 0,
				retractions: 0,
				rebalancing: 0,
			}),
			getWatchOnly: () => ({}),
		},
		balances: Object.assign(new EventEmitter(), {
			getSnapshot: () => ({ updatedAt: null, status: "loading" as const, chains: [], issues: [] }),
		}),
		config,
		stop: vi.fn().mockResolvedValue(undefined),
		activity: new ActivityRecorder(data.activity),
		state: data.state,
		bids: data.bids,
		setPaused: vi.fn(),
		setLogLevel: vi.fn(),
		clearAllowlist: vi.fn(),
		applyRebalancing: vi.fn(),
		tunnel,
		version: "0.0.0-test",
		startedAt: Date.now(),
		configPath: join(dataDir, "filler-config.toml"),
		chains: [],
	}
}

describe("UiServer remote-access routes", () => {
	let server: UiServer | undefined
	afterEach(() => {
		server?.stop()
		server = undefined
	})

	async function start(tunnel?: TunnelControls) {
		const operator = operatorContext(tunnel)
		server = new UiServer({ mode: "operator", operator })
		const port = await server.start(0)
		return { base: `http://127.0.0.1:${port}`, operator }
	}

	it("reports 404 when the filler has no tunnel and hides it from the config summary", async () => {
		const { base } = await start()
		const res = await fetch(`${base}/api/tunnel`)
		expect(res.status).toBe(404)
		const config = (await (await fetch(`${base}/api/config`)).json()) as { tunnel?: unknown }
		expect(config.tunnel).toBeUndefined()
	})

	it("serves status, persists enable/relay changes, and applies them live", async () => {
		const tunnel = fakeTunnel()
		const { base, operator } = await start(tunnel)
		expect(await (await fetch(`${base}/api/tunnel`)).json()).toMatchObject({ enabled: false, state: "disabled" })

		const enabled = await fetch(`${base}/api/tunnel`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ enabled: true }),
		})
		expect(enabled.status).toBe(200)
		expect(await enabled.json()).toMatchObject({ enabled: true, state: "connected", port: 24567, persisted: true })
		expect(tunnel.calls).toEqual([{ enabled: true, relay: undefined }])
		const written = parse(readFileSync(operator.configPath, "utf8")) as FillerConfigFile
		expect(written.simplex.tunnel).toEqual({ enabled: true })

		const relay = await fetch(`${base}/api/tunnel`, {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ relay: " relay.example.com:2222 " }),
		})
		expect(relay.status).toBe(200)
		expect(tunnel.relay).toBe("relay.example.com:2222")
		const rewritten = parse(readFileSync(operator.configPath, "utf8")) as FillerConfigFile
		expect(rewritten.simplex.tunnel).toEqual({ enabled: true, relay: "relay.example.com:2222" })

		const config = (await (await fetch(`${base}/api/config`)).json()) as { tunnel?: unknown }
		expect(config.tunnel).toEqual({ enabled: true, devices: 0 })
	})

	it("validates the update body before touching anything", async () => {
		const tunnel = fakeTunnel()
		const { base } = await start(tunnel)
		for (const body of [{ enabled: "yes" }, { relay: 12 }, { relay: "host:70000" }, { relay: "" }]) {
			const res = await fetch(`${base}/api/tunnel`, { method: "PUT", headers: CSRF, body: JSON.stringify(body) })
			expect(res.status, JSON.stringify(body)).toBe(400)
		}
		const noCsrf = await fetch(`${base}/api/tunnel`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		})
		expect(noCsrf.status).toBe(403)
		expect(tunnel.calls).toEqual([])
	})

	it("issues and withdraws a pairing code, and shows the code only to whoever asked for it", async () => {
		const tunnel = fakeTunnel()
		const { base } = await start(tunnel)
		// Nothing to send: the device says what it is called when it pairs.
		const offer = () => fetch(`${base}/api/tunnel/pairing`, { method: "POST", headers: CSRF })

		// A code names the leased port, so there is none while the tunnel is off.
		const early = await offer()
		expect(early.status).toBe(409)
		expect(tunnel.offerPairing).not.toHaveBeenCalled()

		tunnel.enabled = true
		expect((await fetch(`${base}/api/tunnel/pairing`)).status).toBe(405)

		const issued = await offer()
		expect(issued.status).toBe(201)
		expect(await issued.json()).toEqual({
			expiresAt: 1790000300000,
			expiresInMs: 300_000,
			code: '{"simplexPairing":1,"token":"secret-token"}',
		})
		// Reading the status says a code is out and until when. It never repeats the code.
		const status = await (await fetch(`${base}/api/tunnel`)).text()
		expect(JSON.parse(status).pairing).toEqual({ expiresAt: 1790000300000 })
		expect(status).not.toContain("secret-token")

		// A withdrawal names its code: one that names none is refused, and one for a code that has
		// been replaced leaves the newer one standing.
		const withdraw = (query: string) =>
			fetch(`${base}/api/tunnel/pairing${query}`, { method: "DELETE", headers: CSRF })
		for (const query of ["", "?expiresAt=", "?expiresAt=%20", "?expiresAt=soon"]) {
			expect((await withdraw(query)).status, query).toBe(400)
		}
		expect(tunnel.cancelPairing).not.toHaveBeenCalled()
		expect(await (await withdraw("?expiresAt=1790000299999")).json()).toEqual({ cancelled: false })
		expect((await (await fetch(`${base}/api/tunnel`)).json()).pairing).toEqual({ expiresAt: 1790000300000 })

		const withdrawn = await withdraw("?expiresAt=1790000300000")
		expect(withdrawn.status).toBe(200)
		expect(await withdrawn.json()).toEqual({ cancelled: true })
		expect((await (await fetch(`${base}/api/tunnel`)).json()).pairing).toBeUndefined()
	})

	it("pairs and revokes devices", async () => {
		const tunnel = fakeTunnel()
		const { base } = await start(tunnel)
		const pair = (body: unknown) =>
			fetch(`${base}/api/tunnel/devices`, { method: "POST", headers: CSRF, body: JSON.stringify(body) })
		expect((await pair({ label: "  ", publicKey: "ssh-ed25519 AAAAown" })).status).toBe(400)
		// A device brings its own public key: without one there is nothing to
		// pair, and Simplex does not make a key pair for it.
		for (const publicKey of [undefined, "", "   ", 42]) {
			const refused = await pair({ label: "phone", publicKey })
			expect(refused.status, String(publicKey)).toBe(400)
			expect(((await refused.json()) as { error: string }).error).toBe("publicKey is required")
		}
		expect(tunnel.addDevice).not.toHaveBeenCalled()

		const paired = await pair({ label: "phone", publicKey: "ssh-ed25519 AAAAown" })
		expect(paired.status).toBe(201)
		const body = (await paired.json()) as { device: { label: string; fingerprint: string }; publicKey: string }
		expect(Object.keys(body).sort()).toEqual(["connection", "device", "publicKey"])
		expect(body.device.label).toBe("phone")
		expect(body.publicKey).toBe("ssh-ed25519 AAAAown")
		expect(tunnel.addDevice).toHaveBeenLastCalledWith("phone", "ssh-ed25519 AAAAown")
		expect((await (await fetch(`${base}/api/tunnel`)).json()).devices).toHaveLength(1)

		const revoked = await fetch(`${base}/api/tunnel/devices/revoke`, {
			method: "POST",
			headers: CSRF,
			body: JSON.stringify({ fingerprint: body.device.fingerprint }),
		})
		expect(revoked.status).toBe(200)
		const again = await fetch(`${base}/api/tunnel/devices/revoke`, {
			method: "POST",
			headers: CSRF,
			body: JSON.stringify({ fingerprint: body.device.fingerprint }),
		})
		expect(again.status).toBe(404)
		expect((await (await fetch(`${base}/api/tunnel`)).json()).devices).toHaveLength(0)

		const invalid = await fetch(`${base}/api/tunnel/devices`, {
			method: "POST",
			headers: CSRF,
			body: JSON.stringify({ label: "x", publicKey: "bad" }),
		})
		expect(invalid.status).toBe(400)
		expect(((await invalid.json()) as { error: string }).error).toMatch(/Not a valid/)
		expect((await (await fetch(`${base}/api/tunnel`)).json()).devices).toHaveLength(0)
	})
})

// A paired device reaches the same API as the dashboard on the machine, so what it
// changes is logged against it by name.
describe("UiServer requests from a paired device", () => {
	let server: UiServer | undefined
	let stopLogs: (() => void) | undefined
	afterEach(() => {
		stopLogs?.()
		stopLogs = undefined
		configureLogger("info")
		server?.stop()
		server = undefined
	})

	async function start(overrides: Partial<OperatorContext> = {}, deps?: SetupDeps) {
		const operator = Object.assign(operatorContext(), overrides)
		const running = new UiServer({ mode: "operator", operator, deps })
		server = running
		const port = await running.start(0)
		return { ui: running, base: `http://127.0.0.1:${port}`, operator }
	}

	/** What the process logs from here on, parsed, so a case can read a line's fields. */
	function captureLogs(): Array<Record<string, unknown>> {
		const lines: Array<Record<string, unknown>> = []
		stopLogs = addLogSink({
			write(line) {
				lines.push(JSON.parse(line))
			},
		})
		return lines
	}

	it("logs each change a paired device asks for with the device, the route and the answer", async () => {
		const { ui, base } = await start()
		const lines = captureLogs()
		const changes = () => lines.filter((line) => line.msg === "Change requested from a paired device")

		// Reading logs nothing, and neither does a change made on the machine itself.
		expect((await tunnelRequest(ui, "/api/status")).status).toBe(200)
		expect((await fetch(`${base}/api/pause`, { method: "POST", headers: CSRF })).status).toBe(200)

		const paused = await tunnelRequest(ui, "/api/pause?note=query-marker", {
			method: "POST",
			headers: { ...CSRF, "X-Note": "header-marker" },
			body: JSON.stringify({ note: "body-marker" }),
		})
		expect(paused.status).toBe(200)
		await vi.waitFor(() => expect(changes()).toHaveLength(1))
		expect(changes()[0]).toMatchObject({
			level: 30,
			device: PHONE,
			method: "POST",
			path: "/api/pause",
			status: 200,
		})
		// The route and the answer only: no query string, no header, no body.
		expect(Object.keys(changes()[0]).sort()).toEqual(
			["device", "hostname", "level", "method", "moduleTag", "msg", "path", "pid", "status", "time"].sort(),
		)
		expect(JSON.stringify(changes()[0])).not.toContain("marker")

		// A request the server refuses is logged too, with the status that refused it.
		const refused = await tunnelRequest(ui, "/api/pause", { method: "POST" })
		expect(refused.status).toBe(403)
		await vi.waitFor(() => expect(changes()).toHaveLength(2))
		expect(changes()[1]).toMatchObject({ device: PHONE, method: "POST", path: "/api/pause", status: 403 })
	})

	it("goes on logging what a paired device asks for after the device has turned the log level down", async () => {
		const lines = captureLogs()
		const logged = (msg: string) => lines.filter((line) => line.msg === msg)
		const changes = () => logged("Change requested from a paired device")
		const setLevel = (level: string) => ({ method: "PUT", headers: CSRF, body: JSON.stringify({ level }) })
		// The binary moves the level of the context the UI server logs on, and so does this.
		let saidBeforeItMoved = false
		const { ui } = await start({
			setLogLevel: (level) => {
				saidBeforeItMoved = logged("Log level changed from the UI").length === 1
				configureLogger(level)
			},
		})

		const quieted = await tunnelRequest(ui, "/api/log-level", setLevel("error"))
		expect(quieted.status).toBe(200)
		// The line that says so is written before the level moves, and names the
		// device. Its `level` is the one asked for, which stands in for pino's here.
		expect(saidBeforeItMoved).toBe(true)
		expect(logged("Log level changed from the UI")).toEqual([
			expect.objectContaining({ level: "error", device: PHONE }),
		])
		await vi.waitFor(() => expect(changes()).toHaveLength(1))
		expect(changes()[0]).toMatchObject({ device: PHONE, method: "PUT", path: "/api/log-level", status: 200 })

		// The level did move: an ordinary line under it is no longer written.
		getLogger("ui").warn("An ordinary line")
		expect(logged("An ordinary line")).toEqual([])

		// What the device asks for next is still logged against it.
		const paused = await tunnelRequest(ui, "/api/pause", { method: "POST", headers: CSRF })
		expect(paused.status).toBe(200)
		await vi.waitFor(() => expect(changes()).toHaveLength(2))
		expect(changes()[1]).toMatchObject({
			level: 30,
			device: PHONE,
			method: "POST",
			path: "/api/pause",
			status: 200,
		})

		// Turned back up from a level that hides a warning, the change is still said.
		expect((await tunnelRequest(ui, "/api/log-level", setLevel("info"))).status).toBe(200)
		expect(logged("Log level changed from the UI")).toHaveLength(2)
	})

	it("names the device on the lines that record a settings change", async () => {
		const context = operatorContext()
		context.config.chains = [{ rpcUrls: ["https://base.example"] }]
		const { ui, base } = await start({ config: context.config, chains: [8453] })
		const lines = captureLogs()
		const logged = (msg: string) => lines.filter((line) => line.msg === msg)
		const vaults = [{ chain: "EVM-8453", vault: "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6" }]
		const json = (body: unknown) => ({ method: "PUT", headers: CSRF, body: JSON.stringify(body) })

		// Started without a vault, so the set is saved for the next start. That is a
		// change like any other and is logged as one.
		const saved = await tunnelRequest(ui, "/api/vault", json({ vaults }))
		expect(JSON.parse(saved.body)).toEqual({ applied: false, restartNeeded: true, persisted: true })
		expect(logged("Vault treasury saved from the UI for the next start")).toEqual([
			expect.objectContaining({ level: 40, vaultCount: 1, device: PHONE }),
		])

		const chains = await tunnelRequest(
			ui,
			"/api/chains",
			json({ chains: [{ chainId: 8453, rpcUrls: ["https://base.example"] }] }),
		)
		expect(chains.status).toBe(200)
		expect(logged("Chain set updated by operator")).toEqual([
			expect.objectContaining({ chains: [8453], removed: [], device: PHONE }),
		])

		// The same change made on the machine itself carries no device.
		expect((await fetch(`${base}/api/vault`, json({ vaults }))).status).toBe(200)
		const local = logged("Vault treasury saved from the UI for the next start")[1]
		expect(local).toMatchObject({ vaultCount: 1 })
		expect(local).not.toHaveProperty("device")
	})

	it("says an allowlist was cleared whatever the log level is, and names the device", async () => {
		const context = operatorContext()
		context.config.allowlist = { users: [`0x${"11".repeat(20)}`], bySource: { "EVM-8453": [`0x${"22".repeat(20)}`] } }
		const { ui } = await start({ config: context.config })
		const lines = captureLogs()
		const logged = () => lines.filter((line) => line.msg === "Order allowlist cleared from the UI")
		// A level that leaves an ordinary warning out.
		configureLogger("error")

		const cleared = await tunnelRequest(ui, "/api/allowlist", { method: "DELETE", headers: CSRF })
		expect(JSON.parse(cleared.body)).toEqual({ cleared: true, persisted: true })
		expect(logged()).toEqual([expect.objectContaining({ users: 1, sources: 1, device: PHONE })])

		// With none left to clear, nothing is said.
		expect((await tunnelRequest(ui, "/api/allowlist", { method: "DELETE", headers: CSRF })).status).toBe(200)
		expect(logged()).toHaveLength(1)
	})

	it("names the device when it changes the vault set of a running vault", async () => {
		const reconfigure = vi.fn().mockResolvedValue(undefined)
		const { ui } = await start({ vault: { sweepNow: vi.fn(), redeemAll: vi.fn(), reconfigure } })
		const lines = captureLogs()
		const vaults = [{ chain: "EVM-8453", vault: "0xC768c589647798a6EE01A91FdE98EF2ed046DBD6" }]

		const updated = await tunnelRequest(ui, "/api/vault", {
			method: "PUT",
			headers: CSRF,
			body: JSON.stringify({ vaults }),
		})
		expect(JSON.parse(updated.body)).toEqual({ applied: true, restartNeeded: false, persisted: true })
		expect(reconfigure).toHaveBeenCalledWith(vaults, undefined)
		expect(lines.filter((line) => line.msg === "Vault treasury updated from the UI")).toEqual([
			expect.objectContaining({ vaultCount: 1, device: PHONE }),
		])
	})

	it("lets a paired device read remote access and refuses every change to it", async () => {
		const tunnel = fakeTunnel()
		// Connected, with one device paired: every request below would succeed on the machine itself.
		tunnel.enabled = true
		tunnel.devices.push("Phone")
		const { ui, base, operator } = await start({ tunnel })

		const status = await tunnelRequest(ui, "/api/tunnel")
		expect(status.status).toBe(200)
		expect(JSON.parse(status.body)).toMatchObject({ enabled: true, state: "connected", readOnly: true })

		const changes: Array<{ method: string; path: string; body?: unknown }> = [
			{ method: "PUT", path: "/api/tunnel", body: { enabled: false } },
			{ method: "POST", path: "/api/tunnel/pairing" },
			{ method: "DELETE", path: "/api/tunnel/pairing" },
			{ method: "POST", path: "/api/tunnel/devices", body: { label: "second", publicKey: "ssh-ed25519 AAAAown" } },
			{ method: "POST", path: "/api/tunnel/devices/revoke", body: { fingerprint: "SHA256:dev0" } },
		]
		for (const { method, path, body } of changes) {
			const res = await tunnelRequest(ui, path, {
				method,
				headers: CSRF,
				body: body === undefined ? undefined : JSON.stringify(body),
			})
			expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 })
			expect(JSON.parse(res.body)).toEqual({
				error: "Remote access can only be changed from the machine running Simplex",
			})
		}
		expect(tunnel.configure).not.toHaveBeenCalled()
		expect(tunnel.offerPairing).not.toHaveBeenCalled()
		expect(tunnel.cancelPairing).not.toHaveBeenCalled()
		expect(tunnel.addDevice).not.toHaveBeenCalled()
		expect(tunnel.removeDevice).not.toHaveBeenCalled()
		expect(tunnel).toMatchObject({ calls: [], enabled: true, devices: ["Phone"] })
		expect(existsSync(operator.configPath)).toBe(false)

		// On the machine itself the same status is not read-only.
		expect(await (await fetch(`${base}/api/tunnel`)).json()).toMatchObject({ readOnly: false })
	})

	it("applies the cross-site rule to a paired device's browser too", async () => {
		const { ui } = await start()
		const crossSite = await tunnelRequest(ui, "/api/status", { headers: { "Sec-Fetch-Site": "cross-site" } })
		expect(crossSite.status).toBe(403)
		expect(JSON.parse(crossSite.body)).toEqual({ error: "Cross-site requests are not allowed" })
		const ownPage = await tunnelRequest(ui, "/api/status", { headers: { "Sec-Fetch-Site": "same-origin" } })
		expect(ownPage.status).toBe(200)
	})
})
