import { EventEmitter } from "node:events"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { fstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	daemonArgs,
	ensureDaemon,
	linuxDaemonStdio,
	probeHealth,
	socketProof,
	spawnDaemon,
	SOCKET_KEY_FILE,
	type DaemonLaunch,
	type HealthProbe,
	type HealthProbeOptions,
	type SolverEndpoint,
} from "../daemon"
import { socketPathFor } from "../desktop-paths"
import { nonceOf, socketProver } from "./helpers/socket-proof"

const launch: DaemonLaunch = {
	nodePath: "/runtime/node",
	solverPath: "/app/simplex.js",
	socketPath: "/tmp/simplex.sock",
	dataDir: "/data/simplex",
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** An empty data directory, removed after the test. */
function profile(): string {
	const directory = mkdtempSync(join(tmpdir(), "simplex-identity-"))
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
	return directory
}

/** Answers every request on the profile's solver address with what `answer` returns for its URL. */
async function listen(
	dataDir: string,
	answer: (url: string | undefined) => unknown,
): Promise<{ endpoint: SolverEndpoint; urls: string[] }> {
	const socketPath = socketPathFor(dataDir)
	const urls: string[] = []
	const server = createServer((request, response) => {
		urls.push(request.url ?? "")
		response.writeHead(200, { "content-type": "application/json" })
		response.end(JSON.stringify(answer(request.url)))
	})
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(socketPath, resolve)
	})
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
	return { endpoint: { socketPath, dataDir }, urls }
}

/** A POSIX host on which `owner` created the socket file and the shell runs as user 1000. */
function socketOwnedBy(owner: number): HealthProbeOptions {
	return { platform: "linux", lstat: () => ({ isSocket: () => true, uid: owner }), uid: 1000 }
}

function child(): ChildProcess & { unref: ReturnType<typeof vi.fn> } {
	const process = new EventEmitter() as ChildProcess & { unref: ReturnType<typeof vi.fn> }
	process.unref = vi.fn()
	return process
}

function sequence(states: HealthProbe[]) {
	let index = 0
	return vi.fn(async () => states[Math.min(index++, states.length - 1)])
}

describe("daemon lifecycle", () => {
	it("hands the config key over stdin without exposing it in arguments or environment", async () => {
		const configKey = Buffer.alloc(32, 42)
		const secured = { ...launch, configKey }
		const spawned = child()
		const stdin = new PassThrough()
		Object.defineProperty(spawned, "stdin", { value: stdin })
		const chunks: Buffer[] = []
		stdin.on("data", (chunk) => chunks.push(chunk))
		const spawn = vi.fn(() => spawned)
		spawnDaemon(secured, spawn as never, "darwin")
		expect(daemonArgs(secured)).toContain("--config-key-stdin")
		expect(daemonArgs(secured).join(" ")).not.toContain(configKey.toString("hex"))
		expect(spawn).toHaveBeenCalledWith(launch.nodePath, daemonArgs(secured), {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			windowsHide: true,
		})
		expect(Buffer.concat(chunks)).toEqual(configKey)
	})

	it("refuses to attach an encrypted desktop session to an older plaintext solver", async () => {
		const spawn = vi.fn()
		await expect(
			ensureDaemon({
				launch: { ...launch, configKey: Buffer.alloc(32) },
				probe: sequence([{ state: "ready", mode: "operator" }]),
				spawn,
			}),
		).rejects.toThrow(/restarted/)
		expect(spawn).not.toHaveBeenCalled()
	})

	it("builds the exact bundled-runtime command line", () => {
		const args = daemonArgs(launch)
		expect(args).toEqual([
			"--enable-source-maps",
			"--disable-warning=ExperimentalWarning",
			"/app/simplex.js",
			"run",
			"--ui-socket",
			"/tmp/simplex.sock",
			"--no-open",
			"--log-format",
			"json",
			"--data-dir",
			"/data/simplex",
			"--remote-access-default-on",
		])
	})

	it.each(["darwin", "win32"] as const)(
		"spawns detached with ignored stdio on %s and releases the Electron event loop",
		(platform) => {
			const spawned = child()
			const spawn = vi.fn(() => spawned)
			expect(spawnDaemon(launch, spawn as never, platform)).toBe(spawned)
			expect(spawn).toHaveBeenCalledWith(launch.nodePath, daemonArgs(launch), {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			})
			expect(spawned.unref).toHaveBeenCalledOnce()
		},
	)

	it("covers every open descriptor slot with /dev/null on Linux", () => {
		const stdio = linuxDaemonStdio(["0", "1", "2", "5", "45", "not-a-descriptor"], 9)
		expect(stdio.slice(0, 3)).toEqual(["ignore", "ignore", "ignore"])
		expect(stdio).toHaveLength(46)
		expect(new Set(stdio.slice(3))).toEqual(new Set([9]))
		expect(linuxDaemonStdio(["0", "1", "2"], 30)).toHaveLength(31)
	})

	it.runIf(process.platform === "linux")("spawns with Electron's open descriptors replaced on Linux", () => {
		const spawned = child()
		const spawn = vi.fn(() => spawned)
		spawnDaemon(launch, spawn as never, "linux")
		const [, , options] = spawn.mock.calls[0] as unknown as [string, string[], SpawnOptions]
		const stdio = options.stdio as (string | number)[]
		const highest = Math.max(...readdirSync("/proc/self/fd").map(Number))
		const devNull = stdio[3] as number
		expect(options).toMatchObject({ detached: true, windowsHide: true })
		expect(stdio.length - 1).toBeGreaterThanOrEqual(highest)
		expect(new Set(stdio.slice(3))).toEqual(new Set([devNull]))
		expect(() => fstatSync(devNull)).toThrow(/EBADF/)
		expect(spawned.unref).toHaveBeenCalledOnce()
	})

	it("attaches to a healthy daemon without spawning", async () => {
		const spawn = vi.fn()
		await expect(
			ensureDaemon({ launch, probe: sequence([{ state: "ready", mode: "operator", pid: 42 }]), spawn }),
		).resolves.toEqual({
			attached: true,
			mode: "operator",
		})
		expect(spawn).not.toHaveBeenCalled()
	})

	it("attaches to a stopping daemon without spawning a replacement", async () => {
		const spawn = vi.fn()
		await expect(
			ensureDaemon({ launch, probe: sequence([{ state: "stopping", mode: "operator", pid: 42 }]), spawn }),
		).resolves.toEqual({
			attached: true,
			mode: "operator",
		})
		expect(spawn).not.toHaveBeenCalled()
	})

	it("waits for a starting daemon without spawning a replacement", async () => {
		const spawn = vi.fn()
		await expect(
			ensureDaemon({
				launch,
				probe: sequence([
					{ state: "starting", mode: "init", pid: 42 },
					{ state: "starting", mode: "init", pid: 42 },
					{ state: "ready", mode: "operator", pid: 42 },
				]),
				spawn,
				delay: async () => {},
			}),
		).resolves.toEqual({ attached: true, mode: "operator" })
		expect(spawn).not.toHaveBeenCalled()
	})

	it("spawns after a stale socket and waits for health", async () => {
		const spawned = child()
		const spawn = vi.fn(() => spawned)
		const probe = sequence([
			{ state: "spawnable", reason: "stale" },
			{ state: "spawnable", reason: "stale" },
			{ state: "ready", mode: "init", pid: 42 },
		])
		await expect(ensureDaemon({ launch, probe, spawn, delay: async () => {} })).resolves.toEqual({
			attached: false,
			mode: "init",
		})
		expect(spawn).toHaveBeenCalledOnce()
	})

	it("never replaces a live unrecognized listener", async () => {
		const spawn = vi.fn()
		await expect(
			ensureDaemon({ launch, probe: sequence([{ state: "occupied", detail: "status 418" }]), spawn }),
		).rejects.toThrow(/socket is occupied/)
		expect(spawn).not.toHaveBeenCalled()
	})

	it("reports a child that exits before readiness", async () => {
		const spawned = child()
		const probe = sequence([
			{ state: "spawnable", reason: "absent" },
			{ state: "spawnable", reason: "absent" },
		])
		await expect(
			ensureDaemon({
				launch,
				probe,
				spawn: () => {
					queueMicrotask(() => spawned.emit("exit", 2, null))
					return spawned
				},
				delay: async () => {},
			}),
		).rejects.toThrow(/exited before its UI became ready/)
	})

	it("reports a spawn failure instead of emitting an unhandled process error", async () => {
		const spawned = child()
		await expect(
			ensureDaemon({
				launch,
				probe: sequence([{ state: "spawnable", reason: "absent" }]),
				spawn: () => {
					queueMicrotask(() => spawned.emit("error", new Error("permission denied")))
					return spawned
				},
				delay: async () => {},
			}),
		).rejects.toThrow(/could not be spawned: permission denied/)
	})

	it("waits past the old two-minute limit for a slow cold boot", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		try {
			const startedAt = Date.now()
			const spawn = vi.fn()
			const probe = vi.fn(
				async (): Promise<HealthProbe> =>
					Date.now() - startedAt >= 4 * 60_000
						? { state: "ready", mode: "operator", pid: 42 }
						: { state: "starting", mode: "operator", pid: 42 },
			)
			await expect(
				ensureDaemon({
					launch,
					probe,
					spawn,
					delay: async (milliseconds) => {
						vi.setSystemTime(Date.now() + milliseconds)
					},
				}),
			).resolves.toEqual({ attached: true, mode: "operator" })
			expect(spawn).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("reports a five-minute deadline when the solver never becomes ready", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		try {
			const spawn = vi.fn()
			await expect(
				ensureDaemon({
					launch,
					probe: sequence([{ state: "starting", mode: "init", pid: 42 }]),
					spawn,
					delay: async (milliseconds) => {
						vi.setSystemTime(Date.now() + milliseconds)
					},
				}),
			).rejects.toThrow(/within 300 seconds/)
			expect(spawn).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("times out without killing the detached child", async () => {
		const spawned = child()
		const kill = vi.fn()
		spawned.kill = kill
		await expect(
			ensureDaemon({
				launch,
				probe: sequence([{ state: "spawnable", reason: "absent" }]),
				spawn: () => spawned,
				timeoutMs: 2,
				pollIntervalMs: 1,
				delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
			}),
		).rejects.toThrow(/did not answer \/health/)
		expect(kill).not.toHaveBeenCalled()
	})
})

describe("solver identity", () => {
	it("computes the proof a solver gives for a nonce from its 32-byte secret", () => {
		const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
		expect(socketProof(key, "AAAAAAAAAAAAAAAA")).toBe(
			"e4d141968be3a24b4bfdf56d4feee90eb886fed3022f11cd8ecb2dc4567280d0",
		)
	})

	it.each(["ok", "starting", "stopping"] as const)(
		"takes an endpoint that proves it holds the profile's secret as the solver while it reports %s",
		async (status) => {
			const dataDir = profile()
			const prove = socketProver(dataDir)
			const { endpoint } = await listen(dataDir, (url) => ({ status, mode: "operator", pid: 42, ...prove(url) }))
			const state = status === "ok" ? "ready" : status
			// A pipe, and a socket of another user, leave nothing but the proof to accept the answer on.
			for (const options of [{ platform: "win32" as const }, socketOwnedBy(1001)]) {
				await expect(probeHealth(endpoint, options)).resolves.toEqual({ state, mode: "operator", pid: 42 })
			}
		},
	)

	it("reports an endpoint whose proof was made with another secret as occupied", async () => {
		const dataDir = profile()
		socketProver(dataDir)
		const prove = socketProver(profile())
		const { endpoint } = await listen(dataDir, (url) => ({ status: "ok", mode: "operator", ...prove(url) }))
		// The socket is the current user's own, which counts for nothing once a proof is sent and fails.
		for (const options of [socketOwnedBy(1000), {}]) {
			await expect(probeHealth(endpoint, options)).resolves.toEqual({
				state: "occupied",
				detail: expect.stringMatching(/did not prove it is the solver of this profile.*does not match/),
			})
		}
	})

	it.each<[string, (dataDir: string) => void]>([
		["is missing", () => {}],
		["does not hold a key", (dataDir) => writeFileSync(join(dataDir, SOCKET_KEY_FILE), "not a key\n")],
		["is a directory", (dataDir) => mkdirSync(join(dataDir, SOCKET_KEY_FILE))],
	])("reports a proving endpoint as occupied when the profile's key file %s", async (_case, arrange) => {
		const dataDir = profile()
		arrange(dataDir)
		const prove = socketProver(profile())
		const { endpoint } = await listen(dataDir, (url) => ({ status: "ok", mode: "operator", ...prove(url) }))
		await expect(probeHealth(endpoint, socketOwnedBy(1000))).resolves.toEqual({
			state: "occupied",
			detail: expect.stringMatching(/did not prove it is the solver of this profile.*could not be read/),
		})
	})

	it.each(["linux", "darwin"] as const)(
		"accepts a solver that sends no proof on a socket the current user owns on %s",
		async (platform) => {
			const { endpoint } = await listen(profile(), () => ({ status: "ok", mode: "operator" }))
			const lstat = vi.fn(() => ({ isSocket: () => true, uid: 1000 }))
			await expect(probeHealth(endpoint, { platform, lstat, uid: 1000 })).resolves.toEqual({
				state: "ready",
				mode: "operator",
			})
			expect(lstat).toHaveBeenCalledWith(endpoint.socketPath)
		},
	)

	it.skipIf(process.platform === "win32")(
		"reads the owner from the socket file a solver that sends no proof created",
		async () => {
			const { endpoint } = await listen(profile(), () => ({ status: "ok", mode: "operator" }))
			await expect(probeHealth(endpoint)).resolves.toEqual({ state: "ready", mode: "operator" })
		},
	)

	it.each<[string, NonNullable<HealthProbeOptions["lstat"]>]>([
		["belongs to another user", () => ({ isSocket: () => true, uid: 1001 })],
		["is not a socket", () => ({ isSocket: () => false, uid: 1000 })],
		[
			"cannot be read",
			() => {
				throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
			},
		],
	])("reports an endpoint that sends no proof as occupied when its socket %s", async (_case, lstat) => {
		const { endpoint } = await listen(profile(), () => ({ status: "ok", mode: "operator", pid: 42 }))
		await expect(probeHealth(endpoint, { platform: "linux", lstat, uid: 1000 })).resolves.toEqual({
			state: "occupied",
			detail: expect.stringMatching(/did not prove it is the solver of this profile.*sent no proof/),
		})
	})

	it("reports an endpoint that sends no proof as occupied on Windows, and says to end an older solver", async () => {
		const { endpoint } = await listen(profile(), () => ({ status: "ok", mode: "operator", pid: 42 }))
		const lstat = vi.fn(() => ({ isSocket: () => true, uid: 1000 }))
		await expect(probeHealth(endpoint, { platform: "win32", lstat, uid: 1000 })).resolves.toEqual({
			state: "occupied",
			detail: expect.stringMatching(
				/did not prove it is the solver of this profile.*older Simplex.*end its node\.exe process/,
			),
		})
		// A pipe has no owner to read, so nothing stands in for the proof there.
		expect(lstat).not.toHaveBeenCalled()
	})

	it("sends a fresh nonce with every probe", async () => {
		const dataDir = profile()
		const prove = socketProver(dataDir)
		const { endpoint, urls } = await listen(dataDir, (url) => ({ status: "ok", mode: "operator", ...prove(url) }))
		for (let probe = 0; probe < 3; probe++) {
			await expect(probeHealth(endpoint, { platform: "win32" })).resolves.toMatchObject({ state: "ready" })
		}
		for (const url of urls) expect(url).toMatch(/^\/health\?nonce=[A-Za-z0-9_-]{16,128}$/)
		expect(new Set(urls.map(nonceOf)).size).toBe(3)
	})

	it("does not attach to, or start a solver over, an endpoint that fails the proof", async () => {
		const dataDir = profile()
		socketProver(dataDir)
		const prove = socketProver(profile())
		const { endpoint } = await listen(dataDir, (url) => ({ status: "ok", mode: "operator", ...prove(url) }))
		const spawn = vi.fn()
		await expect(ensureDaemon({ launch: { ...launch, ...endpoint }, spawn })).rejects.toThrow(
			/socket is occupied: The endpoint did not prove it is the solver of this profile/,
		)
		expect(spawn).not.toHaveBeenCalled()
	})

	it("attaches on a proof made with the secret in the launch's data directory", async () => {
		const dataDir = profile()
		const prove = socketProver(dataDir)
		const { endpoint } = await listen(dataDir, (url) => ({ status: "ok", mode: "operator", ...prove(url) }))
		const spawn = vi.fn()
		await expect(
			ensureDaemon({
				launch: { ...launch, ...endpoint },
				// As on Windows, so the proof is all the answer can be accepted on.
				probe: (probed) => probeHealth(probed, { platform: "win32" }),
				spawn,
			}),
		).resolves.toEqual({ attached: true, mode: "operator" })
		expect(spawn).not.toHaveBeenCalled()
	})

	it("stops waiting for the solver it started once the endpoint fails the proof", async () => {
		const states: HealthProbe[] = [
			{ state: "spawnable", reason: "absent" },
			{ state: "starting", mode: "operator", pid: 42 },
			{ state: "occupied", detail: "The endpoint did not prove it is the solver of this profile" },
		]
		const probe = vi.fn(async (_endpoint: SolverEndpoint) => states.shift() as HealthProbe)
		await expect(ensureDaemon({ launch, probe, spawn: () => child(), delay: async () => {} })).rejects.toThrow(
			/taken by an unexpected listener: The endpoint did not prove it is the solver of this profile/,
		)
		// Each probe is asked about the launch's own address and data directory.
		expect(probe.mock.calls.map(([endpoint]) => [endpoint.socketPath, endpoint.dataDir])).toEqual(
			Array(3).fill([launch.socketPath, launch.dataDir]),
		)
	})
})
