import { spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from "node:child_process"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { closeSync, lstatSync, openSync, readdirSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { DiagnosticLog } from "./diagnostic-log"
import { socketRequest } from "./socket-request"

export type SimplexMode = "init" | "operator"
export type HealthProbe =
	| { state: "ready"; mode: SimplexMode; pid?: number; configEncrypted?: boolean }
	| { state: "starting"; mode: SimplexMode; pid?: number; configEncrypted?: boolean }
	| { state: "stopping"; mode: SimplexMode; pid?: number; configEncrypted?: boolean }
	| { state: "spawnable"; reason: "absent" | "stale" }
	| { state: "occupied"; detail: string }
	/** `timedOut`: no answer came in time, which is all a busy solver gives too. */
	| { state: "unavailable"; detail: string; timedOut?: true }

/** A `/health` answer with the shape a Simplex solver gives. */
type SolverHealth = Extract<HealthProbe, { mode: SimplexMode }>

/** Where a profile's solver serves its UI, and the data directory that holds the secret it proves itself with. */
export interface SolverEndpoint {
	socketPath: string
	dataDir: string
}

/**
 * The solver writes a random secret to this file in its data directory before it listens, and
 * answers the nonce of a `/health` request with an HMAC under that secret.
 *
 * The address alone says nothing about who listens on it: a Windows pipe name can be computed by
 * any account on the machine, and a long profile path puts the socket in a shared temporary
 * directory. The data directory belongs to the profile, so only the solver started on it can
 * give the answer.
 */
export const SOCKET_KEY_FILE = "ui-socket.key"

/** What the solver holding `key` answers to `nonce`. */
export function socketProof(key: Buffer, nonce: string): string {
	return createHmac("sha256", key).update(`simplex-ui-socket-proof:${nonce}`).digest("hex")
}

/** The secret in the data directory, or undefined when the file is missing or is not one the solver wrote. */
async function readSocketKey(dataDir: string): Promise<Buffer | undefined> {
	try {
		const key = (await readFile(join(dataDir, SOCKET_KEY_FILE), "utf8")).trim()
		return /^[0-9a-f]{64}$/.test(key) ? Buffer.from(key, "hex") : undefined
	} catch {
		return undefined
	}
}

function proofMatches(key: Buffer, nonce: string, proof: unknown): boolean {
	if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return false
	return timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(socketProof(key, nonce), "hex"))
}

export interface HealthProbeOptions {
	timeoutMs?: number
	platform?: NodeJS.Platform
	/** `lstat` of the socket path. It throws when nothing is there. */
	lstat?: (path: string) => { isSocket(): boolean; uid: number }
	/** The user this process runs as. */
	uid?: number
}

const UNPROVEN = "The endpoint did not prove it is the solver of this profile"

/**
 * Why an endpoint that answered `/health` is not taken for this profile's solver, or undefined
 * when it is.
 *
 * A proof is checked against the secret in the data directory. An answer without one comes from
 * an older solver that is still running, or from something else. A socket file this user owns
 * tells the two apart: no other account can create a file in this user's name, and `lstat` does
 * not follow a link placed at the path. A Windows pipe has no owner to read, so the answer is
 * refused there: an update stops the solver and waits for its process to exit before it
 * installs, which leaves no older solver for a newer shell to find.
 */
async function endpointRefusal(
	endpoint: SolverEndpoint,
	nonce: string,
	proof: unknown,
	options: HealthProbeOptions,
): Promise<string | undefined> {
	if (proof !== undefined) {
		const key = await readSocketKey(endpoint.dataDir)
		if (!key) return `${UNPROVEN} (${SOCKET_KEY_FILE} could not be read)`
		return proofMatches(key, nonce, proof) ? undefined : `${UNPROVEN} (its proof does not match ${SOCKET_KEY_FILE})`
	}
	if ((options.platform ?? process.platform) === "win32") {
		return `${UNPROVEN}. If a solver from an older Simplex is still running, end its node.exe process in Task Manager`
	}
	const uid = options.uid ?? process.getuid?.()
	try {
		const entry = (options.lstat ?? lstatSync)(endpoint.socketPath)
		if (uid !== undefined && entry.isSocket() && entry.uid === uid) return undefined
	} catch {
		// A path that cannot be read is not a socket this user is known to own.
	}
	return `${UNPROVEN} (it sent no proof, and its socket is not one this user owns)`
}

/**
 * Asks the endpoint for its health, and takes the answer only from the solver of this profile.
 * Anything else that answers is `occupied`: it is never attached to, and nothing is started over it.
 */
export async function probeHealth(endpoint: SolverEndpoint, options: HealthProbeOptions = {}): Promise<HealthProbe> {
	// Fresh for every probe, so an answer given to one probe proves nothing to another.
	const nonce = randomBytes(24).toString("base64url")
	let response: { status: number; body: string }
	try {
		response = await socketRequest(endpoint.socketPath, `/health?nonce=${nonce}`, "GET", options.timeoutMs ?? 1_000)
	} catch (error) {
		const failure = error as NodeJS.ErrnoException
		if (failure.code === "ENOENT") return { state: "spawnable", reason: "absent" }
		if (failure.code === "ECONNREFUSED") return { state: "spawnable", reason: "stale" }
		return {
			state: "unavailable",
			detail: `${failure.code ?? "ERROR"}: ${failure.message}`,
			...(failure.code === "ETIMEDOUT" ? { timedOut: true } : {}),
		}
	}
	let answer: { health: SolverHealth; proof: unknown } | undefined
	try {
		const parsed = JSON.parse(response.body) as {
			status?: unknown
			mode?: unknown
			pid?: unknown
			configEncrypted?: unknown
			proof?: unknown
		}
		const pidIsValid = typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
		const state =
			parsed.status === "ok"
				? "ready"
				: parsed.status === "starting" || parsed.status === "stopping"
					? parsed.status
					: undefined
		if (
			response.status === 200 &&
			state &&
			(parsed.mode === "init" || parsed.mode === "operator") &&
			(parsed.pid === undefined || pidIsValid)
		) {
			answer = {
				health: {
					state,
					mode: parsed.mode,
					...(pidIsValid ? { pid: parsed.pid as number } : {}),
					...(parsed.configEncrypted === true ? { configEncrypted: true } : {}),
				},
				proof: parsed.proof,
			}
		}
	} catch {
		// A listener that is not Simplex is occupied, never stale.
	}
	if (!answer) return { state: "occupied", detail: `Unexpected /health response (${response.status})` }
	const refusal = await endpointRefusal(endpoint, nonce, answer.proof, options)
	return refusal ? { state: "occupied", detail: refusal } : answer.health
}

export interface DaemonLaunch extends SolverEndpoint {
	nodePath: string
	solverPath: string
	configKey?: Buffer
	diagnosticsPath?: string
	diagnosticLog?: DiagnosticLog
}

export function daemonArgs(launch: DaemonLaunch): string[] {
	return [
		"--enable-source-maps",
		"--disable-warning=ExperimentalWarning",
		...(launch.diagnosticsPath ? ["--import", pathToFileURL(launch.diagnosticsPath).href] : []),
		launch.solverPath,
		"run",
		"--ui-socket",
		launch.socketPath,
		"--no-open",
		"--log-format",
		"json",
		"--data-dir",
		launch.dataDir,
		// A phone pairs from the desktop app without a setting to turn on first.
		"--remote-access-default-on",
		...(launch.configKey ? ["--config-key-stdin"] : []),
	]
}

/**
 * Stdio for the solver on Linux. Electron's main process does not mark its
 * descriptors close-on-exec, and libuv forks without closing them, so a plain
 * "ignore" would leave the detached solver holding Electron's stdout, stderr,
 * Chromium's sockets and shared memory, and any DevTools listener. libuv
 * dup2()s every numbered slot, so /dev/null in each slot up to the highest open
 * descriptor replaces all of them. macOS needs none of this: libuv spawns there
 * with POSIX_SPAWN_CLOEXEC_DEFAULT.
 */
export function linuxDaemonStdio(openDescriptors: string[], devNull: number): Array<"ignore" | number> {
	const highest = Math.max(devNull, ...openDescriptors.map(Number).filter(Number.isInteger))
	return ["ignore", "ignore", "ignore", ...Array<number>(Math.max(0, highest - 2)).fill(devNull)]
}

export function spawnDaemon(
	launch: DaemonLaunch,
	spawnImpl: typeof spawn = spawn,
	platform: NodeJS.Platform = process.platform,
): ChildProcess {
	const start = (stdio: StdioOptions) => {
		if (launch.configKey) {
			if (launch.configKey.length !== 32) throw new Error("Invalid desktop encryption key")
			stdio = Array.isArray(stdio) ? ["pipe", ...stdio.slice(1)] : ["pipe", "ignore", "ignore"]
		}
		const options: SpawnOptions = { detached: true, stdio, windowsHide: true }
		const child = spawnImpl(launch.nodePath, daemonArgs(launch), options)
		child.once("error", (error) => launch.diagnosticLog?.("solver-spawn", error))
		child.once("exit", (code, signal) =>
			launch.diagnosticLog?.("solver-exit", `pid=${child.pid ?? "unknown"} code=${code} signal=${signal}`),
		)
		if (launch.configKey) {
			child.stdin?.on("error", () => {})
			child.stdin?.end(launch.configKey)
		}
		child.unref()
		return child
	}
	if (platform !== "linux") return start("ignore")

	const devNull = openSync("/dev/null", "r+")
	try {
		return start(linuxDaemonStdio(readdirSync("/proc/self/fd"), devNull))
	} finally {
		closeSync(devNull)
	}
}

// A cold solver boot makes many sequential RPC calls and can exceed two minutes on slow endpoints.
export const SOLVER_READY_TIMEOUT_MS = 5 * 60_000

export async function ensureDaemon(options: {
	launch: DaemonLaunch
	probe?: (endpoint: SolverEndpoint) => Promise<HealthProbe>
	spawn?: (launch: DaemonLaunch) => ChildProcess
	timeoutMs?: number
	pollIntervalMs?: number
	delay?: (milliseconds: number) => Promise<void>
}): Promise<{ attached: boolean; mode: SimplexMode }> {
	const probe = options.probe ?? probeHealth
	const initial = await probe(options.launch)
	if (options.launch.configKey && "mode" in initial && !initial.configEncrypted) {
		throw new Error("The running solver must be restarted before encrypted config access")
	}
	if (initial.state === "ready") return { attached: true, mode: initial.mode }
	if (initial.state === "stopping") return { attached: true, mode: initial.mode }
	if (initial.state === "occupied") throw new Error(`The Simplex socket is occupied: ${initial.detail}`)
	if (initial.state === "unavailable") throw new Error(`The Simplex socket cannot be probed: ${initial.detail}`)

	const attached = initial.state === "starting"
	const child = attached ? undefined : (options.spawn ?? spawnDaemon)(options.launch)
	let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
	let failure: Error | undefined
	child?.once("exit", (code, signal) => {
		exit = { code, signal }
	})
	child?.once("error", (error) => {
		failure = error
	})

	const timeoutMs = options.timeoutMs ?? SOLVER_READY_TIMEOUT_MS
	const pollIntervalMs = options.pollIntervalMs ?? 250
	const delay =
		options.delay ?? ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (failure) throw new Error(`Simplex could not be spawned: ${failure.message}`)
		if (exit) {
			throw new Error(
				`Simplex exited before its UI became ready (code ${exit.code ?? "none"}, signal ${exit.signal ?? "none"})`,
			)
		}
		const health = await probe(options.launch)
		if (options.launch.configKey && "mode" in health && !health.configEncrypted) {
			throw new Error("The solver does not support encrypted config storage")
		}
		if (health.state === "ready") return { attached, mode: health.mode }
		if (health.state === "stopping") return { attached, mode: health.mode }
		if (attached && health.state === "spawnable") {
			throw new Error(`Simplex stopped before its UI became ready (${health.reason})`)
		}
		if (health.state === "occupied")
			throw new Error(`The Simplex socket was taken by an unexpected listener: ${health.detail}`)
		await delay(pollIntervalMs)
	}
	throw new Error(`Simplex did not answer /health within ${Math.ceil(timeoutMs / 1_000)} seconds`)
}
