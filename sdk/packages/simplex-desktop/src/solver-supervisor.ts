import type { SolverWork } from "@hyperbridge/simplex"
import { probeHealth, type SolverEndpoint } from "./daemon"
import { socketRequest } from "./socket-request"

export type SolverStatus =
	| { state: "starting"; pid?: number }
	| { state: "setup"; pid?: number; version?: string }
	| { state: "running"; pid?: number; version?: string; work?: SolverWork }
	| { state: "paused"; pid?: number; version?: string; work?: SolverWork }
	| { state: "stopping"; pid?: number }
	| { state: "stopped"; detail?: string }
	/** `unproven`: the endpoint did not prove it is this profile's solver, by its answer or by giving none. */
	| { state: "unreachable"; detail: string; unproven?: true }

export type SolverAction = "pause" | "resume" | "stop"

/**
 * How long the status poll waits for the endpoint to prove itself. One that does not is held unproven,
 * and the dashboard reads nothing, until a later poll. A solver busy filling can take over a second to
 * answer, so it is given most of the three seconds between polls.
 */
const POLL_PROOF_TIMEOUT_MS = 2_500

/**
 * The state the native shell displays, read only through the private socket.
 *
 * It starts from the health probe, so an endpoint that does not prove it is this profile's solver
 * reads as unreachable and never as running.
 */
export async function probeSolverStatus(
	endpoint: SolverEndpoint,
	proofTimeoutMs = POLL_PROOF_TIMEOUT_MS,
): Promise<SolverStatus> {
	const { socketPath } = endpoint
	const health = await probeHealth(endpoint, { timeoutMs: proofTimeoutMs })
	if (health.state === "starting") return { state: "starting", pid: health.pid }
	if (health.state === "stopping") return { state: "stopping", pid: health.pid }
	if (health.state === "spawnable") return { state: "stopped", detail: health.reason }
	if (health.state === "occupied") return { state: "unreachable", detail: health.detail, unproven: true }
	// A probe that is stalled, reset or flooded proves nothing either, and an impostor can do all three.
	if (health.state === "unavailable") return { state: "unreachable", detail: health.detail, unproven: true }
	try {
		const response = await socketRequest(socketPath, "/api/status", "GET")
		if (response.status !== 200) {
			return { state: "unreachable", detail: `/api/status returned ${response.status}` }
		}
		const status = JSON.parse(response.body) as {
			mode?: unknown
			paused?: unknown
			version?: unknown
			work?: unknown
		}
		const version = typeof status.version === "string" ? status.version : undefined
		if (health.mode === "init") {
			if (status.mode !== "init") {
				return { state: "unreachable", detail: "/api/status did not return init mode" }
			}
			return { state: "setup", pid: health.pid, version }
		}
		if (typeof status.paused !== "boolean") {
			return { state: "unreachable", detail: "/api/status did not return a pause state" }
		}
		const work = parseSolverWork(status.work)
		return { state: status.paused ? "paused" : "running", pid: health.pid, version, work }
	} catch (error) {
		return { state: "unreachable", detail: error instanceof Error ? error.message : String(error) }
	}
}

function parseSolverWork(value: unknown): SolverWork | undefined {
	if (!value || typeof value !== "object") return undefined
	const candidate = value as Record<keyof SolverWork, unknown>
	const fields: Array<keyof SolverWork> = [
		"queuedEvaluations",
		"evaluating",
		"queuedFills",
		"activeFills",
		"retractions",
		"rebalancing",
	]
	if (!fields.every((field) => typeof candidate[field] === "number" && candidate[field] >= 0)) return undefined
	return {
		queuedEvaluations: candidate.queuedEvaluations as number,
		evaluating: candidate.evaluating as number,
		queuedFills: candidate.queuedFills as number,
		activeFills: candidate.activeFills as number,
		retractions: candidate.retractions as number,
		rebalancing: candidate.rebalancing as number,
	}
}

export function solverIsIdle(status: SolverStatus): boolean {
	if (status.state !== "running" && status.state !== "paused") return false
	const work = status.work
	return Boolean(
		work &&
			(status.state === "paused" || work.queuedEvaluations === 0) &&
			work.evaluating === 0 &&
			work.queuedFills === 0 &&
			work.activeFills === 0 &&
			work.retractions === 0 &&
			work.rebalancing === 0,
	)
}

export function solverVersion(status: SolverStatus): string | undefined {
	return status.state === "setup" || status.state === "running" || status.state === "paused"
		? status.version
		: undefined
}

export function solverHasVersionSkew(status: SolverStatus, appVersion: string): boolean {
	return (
		(status.state === "setup" || status.state === "running" || status.state === "paused") &&
		status.version !== appVersion
	)
}

export async function sendSolverAction(socketPath: string, action: SolverAction): Promise<void> {
	const response = await socketRequest(socketPath, `/api/${action}`, "POST", 5_000)
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`Simplex could not ${action}: ${response.status}${response.body ? ` ${response.body}` : ""}`)
	}
}

/**
 * How many bids still hold a deposit on Hyperbridge, or undefined when the solver cannot say.
 *
 * A deposit is reclaimed by retracting its bid, and the bid's record in the data directory is
 * what the solver retracts from.
 */
export async function bidsHoldingDeposits(socketPath: string): Promise<number | undefined> {
	try {
		const response = await socketRequest(socketPath, "/api/activity/bids?limit=1", "GET")
		if (response.status !== 200) return undefined
		const { stats } = JSON.parse(response.body) as { stats?: { pendingRetraction?: unknown } | null }
		// A solver with no Hyperbridge account keeps no bid records.
		if (stats === null) return 0
		return typeof stats?.pendingRetraction === "number" ? stats.pendingRetraction : undefined
	} catch {
		return undefined
	}
}

/** How long a paused solver is given to finish what it had in flight before its bids are counted. */
const SETTLE_TIMEOUT_MS = 20_000

/**
 * Pauses bidding, waits for what is in flight, and then counts the bids that hold a deposit.
 *
 * The plain count can rise for as long as the solver bids. This one cannot rise again before the
 * solver stops. `count` is undefined when the solver cannot say or has not gone quiet in time, and
 * `paused` says whether this call paused a running solver.
 */
export async function settleBidsHoldingDeposits(
	endpoint: SolverEndpoint,
	options: { timeoutMs?: number; delay?: (milliseconds: number) => Promise<void> } = {},
): Promise<{ count: number | undefined; paused: boolean }> {
	const { socketPath } = endpoint
	const delay = options.delay ?? ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
	const before = await probeSolverStatus(endpoint)
	// A solver in setup, or one that is not up, places no bids.
	if (before.state !== "running" && before.state !== "paused") {
		return { count: await bidsHoldingDeposits(socketPath), paused: false }
	}
	let paused = false
	try {
		if (before.state === "running") {
			await sendSolverAction(socketPath, "pause")
			paused = true
		}
		const deadline = Date.now() + (options.timeoutMs ?? SETTLE_TIMEOUT_MS)
		for (;;) {
			const status = await probeSolverStatus(endpoint)
			if (status.state === "paused" && solverIsIdle(status)) break
			// Resumed or gone, or still working at the deadline: there is no settled count to give.
			if (status.state !== "paused" || Date.now() >= deadline) return { count: undefined, paused }
			await delay(250)
		}
		return { count: await bidsHoldingDeposits(socketPath), paused }
	} catch {
		return { count: undefined, paused }
	}
}

/**
 * Whether the settled count says more than the confirmation the operator already gave: more bids
 * hold deposits than it named, or it named a count and there is no longer one to check it against.
 */
export function depositsNeedConfirming(shown: number | undefined, settled: number | undefined): boolean {
	if (settled === undefined) return shown !== undefined
	return settled > (shown ?? 0)
}

export function holdsMachineAwake(status: SolverStatus): boolean {
	return status.state === "running"
}

export function shouldNotifySolverFailure(
	previous: SolverStatus,
	next: SolverStatus,
	intentionalStop: boolean,
): boolean {
	if (intentionalStop) return false
	return (
		(previous.state === "setup" || previous.state === "running" || previous.state === "paused") &&
		(next.state === "unreachable" || next.state === "stopped")
	)
}

/** A detached solver can finish draining after Electron has accepted its stop. */
export function stopRequestAccepted(status: SolverStatus): boolean {
	return status.state === "stopping" || status.state === "stopped"
}

function sameStatus(left: SolverStatus, right: SolverStatus): boolean {
	return (
		left.state === right.state &&
		("detail" in left ? left.detail : undefined) === ("detail" in right ? right.detail : undefined) &&
		solverVersion(left) === solverVersion(right)
	)
}

/** How long a solver busy filling is given to prove itself ahead of a change the operator asked for. */
const PROVE_TIMEOUT_MS = 5_000

export class SolverSupervisor {
	private timer?: NodeJS.Timeout
	private polling?: Promise<SolverStatus>
	private current: SolverStatus = { state: "starting" }
	private consecutiveFailures = 0
	private unproven = true

	constructor(
		private readonly options: {
			endpoint: SolverEndpoint
			onChange: (next: SolverStatus, previous: SolverStatus) => void
			probe?: (endpoint: SolverEndpoint) => Promise<SolverStatus>
			/** The health probe behind `proveNow`. */
			prove?: typeof probeHealth
			intervalMs?: number
			failureThreshold?: number
		},
	) {}

	get status(): SolverStatus {
		return this.current
	}

	/**
	 * Whether the latest probe ended without proof that this profile's solver is on the endpoint,
	 * which is also how it stands before the first one. It follows every probe, so it is already true
	 * on the failed probe that `status` rides out for a live solver.
	 */
	get endpointUnproven(): boolean {
		return this.unproven
	}

	/**
	 * Asks the endpoint for a proof now, with a nonce of its own. The status poll is up to one
	 * interval old, and a solver that stopped since has left its address for anyone to take.
	 */
	async proveNow(): Promise<boolean> {
		const health = await (this.options.prove ?? probeHealth)(this.options.endpoint, { timeoutMs: PROVE_TIMEOUT_MS })
		this.unproven = !("mode" in health)
		return !this.unproven
	}

	setStatus(next: SolverStatus): void {
		const previous = this.current
		this.current = next
		if (sameStatus(previous, next)) return
		this.options.onChange(next, previous)
	}

	async pollNow(): Promise<SolverStatus> {
		if (this.polling) return this.polling
		this.polling = (this.options.probe ?? probeSolverStatus)(this.options.endpoint)
		try {
			const next = await this.polling
			return this.applyProbe(next)
		} finally {
			this.polling = undefined
		}
	}

	private applyProbe(next: SolverStatus): SolverStatus {
		this.unproven = next.state === "stopped" || (next.state === "unreachable" && next.unproven === true)
		const wasLive = this.current.state === "running" || this.current.state === "paused"
		const failed = next.state === "stopped" || next.state === "unreachable"
		if (wasLive && failed) {
			this.consecutiveFailures += 1
			if (this.consecutiveFailures < (this.options.failureThreshold ?? 2)) return this.current
		} else {
			this.consecutiveFailures = 0
		}
		this.setStatus(next)
		return this.current
	}

	start(): void {
		if (this.timer) return
		const poll = () =>
			void this.pollNow().catch((error) =>
				this.applyProbe({
					state: "unreachable",
					detail: error instanceof Error ? error.message : String(error),
					unproven: true,
				}),
			)
		poll()
		this.timer = setInterval(poll, this.options.intervalMs ?? 3_000)
		this.timer.unref()
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}
}
