import { createServer, type Server } from "node:http"
import { linkSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createNetServer } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import { probeHealth, type HealthProbe, type SolverEndpoint } from "../daemon"
import { socketPathFor } from "../desktop-paths"
import { handleSimplexProtocol } from "../protocol"
import { routeOf, socketProver } from "./helpers/socket-proof"
import {
	depositsNeedConfirming,
	holdsMachineAwake,
	probeSolverStatus,
	sendSolverAction,
	settleBidsHoldingDeposits,
	shouldNotifySolverFailure,
	solverHasVersionSkew,
	solverIsIdle,
	stopRequestAccepted,
	SolverSupervisor,
	type SolverStatus,
} from "../solver-supervisor"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** For a supervisor whose probe is injected and never reads the endpoint. */
const unused: SolverEndpoint = { socketPath: "ignored", dataDir: "ignored" }

/** A solver that proves each health answer with the secret in its data directory. */
async function fixture(): Promise<{
	endpoint: SolverEndpoint
	socketPath: string
	setPaused: (paused: boolean) => void
	setHealthStatus: (status: "ok" | "stopping") => void
	/** How long the solver takes to answer a health probe. */
	setHealthDelay: (milliseconds: number) => void
	/** Fills the solver still has in flight. */
	setActiveFills: (count: number) => void
	/** Bids that hold a deposit, as `/api/activity/bids` reports them. */
	setDeposits: (count: number) => void
	actions: string[]
}> {
	const directory = mkdtempSync(join(tmpdir(), "simplex-supervisor-"))
	const socketPath = socketPathFor(directory)
	const prove = socketProver(directory)
	let paused = false
	let healthStatus: "ok" | "stopping" = "ok"
	let healthDelay = 0
	let activeFills = 0
	let deposits = 0
	const actions: string[] = []
	const server = createServer(async (request, response) => {
		if (routeOf(request.url) === "/health") {
			if (healthDelay > 0) await new Promise((resolve) => setTimeout(resolve, healthDelay))
			response.writeHead(200, { "content-type": "application/json" })
			response.end(
				JSON.stringify({ status: healthStatus, mode: "operator", pid: process.pid, ...prove(request.url) }),
			)
			return
		}
		if (request.url === "/api/status") {
			response.writeHead(200, { "content-type": "application/json" })
			response.end(
				JSON.stringify({
					paused,
					version: "0.16.2",
					work: {
						queuedEvaluations: 0,
						evaluating: 0,
						queuedFills: 0,
						activeFills,
						retractions: 0,
						rebalancing: 0,
					},
				}),
			)
			return
		}
		if (request.url === "/api/activity/bids?limit=1") {
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ stats: { pendingRetraction: deposits } }))
			return
		}
		if (request.method === "POST" && /^\/api\/(pause|resume|stop)$/.test(request.url ?? "")) {
			if (request.headers["x-simplex-ui"] !== "1") {
				response.writeHead(403).end()
				return
			}
			actions.push(request.url ?? "")
			if (request.url === "/api/pause") paused = true
			if (request.url === "/api/resume") paused = false
			response.writeHead(202).end()
			return
		}
		response.writeHead(404).end()
	})
	await listen(server, socketPath)
	cleanups.push(async () => {
		await close(server)
		rmSync(directory, { recursive: true, force: true })
	})
	return {
		endpoint: { socketPath, dataDir: directory },
		socketPath,
		setPaused: (value) => (paused = value),
		setHealthStatus: (value) => (healthStatus = value),
		setHealthDelay: (value) => (healthDelay = value),
		setActiveFills: (value) => (activeFills = value),
		setDeposits: (value) => (deposits = value),
		actions,
	}
}

function listen(server: Server, socketPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("error", reject)
		server.listen(socketPath, resolve)
	})
}

function close(server: Server): Promise<void> {
	return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

describe("solver supervision", () => {
	it.each(["/health", "/api/status"])(
		"resumes polling after an interrupted %s response",
		async (brokenPath) => {
			const directory = mkdtempSync(join(tmpdir(), "simplex-interrupted-"))
			const socketPath = socketPathFor(directory)
			const prove = socketProver(directory)
			let interrupt = true
			const server = createServer((request, response) => {
				if (interrupt && routeOf(request.url) === brokenPath) {
					response.writeHead(200, { "Content-Length": "1000" })
					response.write("{", () => response.destroy())
					return
				}
				response.end(
					JSON.stringify(
						routeOf(request.url) === "/health"
							? { status: "ok", mode: "operator", pid: process.pid, ...prove(request.url) }
							: { paused: false, version: "0.17.4" },
					),
				)
			})
			await listen(server, socketPath)
			cleanups.push(async () => {
				server.closeAllConnections()
				await close(server)
				rmSync(directory, { recursive: true, force: true })
			})
			const supervisor = new SolverSupervisor({
				endpoint: { socketPath, dataDir: directory },
				onChange() {},
				failureThreshold: 1,
			})
			supervisor.setStatus({ state: "running" })
			await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "unreachable" })
			// A health answer that never arrived proves nothing. One that did still holds when the status fails.
			expect(supervisor.endpointUnproven).toBe(brokenPath === "/health")
			interrupt = false
			await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running", version: "0.17.4" })
		},
		2_000,
	)

	it("reads running and paused states through the private socket", async () => {
		const server = await fixture()
		expect(await probeSolverStatus(server.endpoint)).toEqual({
			state: "running",
			pid: process.pid,
			version: "0.16.2",
			work: {
				queuedEvaluations: 0,
				evaluating: 0,
				queuedFills: 0,
				activeFills: 0,
				retractions: 0,
				rebalancing: 0,
			},
		})
		server.setPaused(true)
		expect(await probeSolverStatus(server.endpoint)).toMatchObject({ state: "paused", pid: process.pid })
	})

	it("reads a solver that stops proving itself as unreachable, and leaves running on the second such poll", async () => {
		const server = await fixture()
		const onChange = vi.fn()
		const supervisor = new SolverSupervisor({ endpoint: server.endpoint, onChange, failureThreshold: 2 })
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running" })
		expect(supervisor.endpointUnproven).toBe(false)

		// The data directory now holds another secret than the one the listener answers with.
		socketProver(server.endpoint.dataDir)
		const unproven = {
			state: "unreachable",
			detail: expect.stringContaining("did not prove it is the solver of this profile"),
			unproven: true,
		}
		expect(await probeSolverStatus(server.endpoint)).toEqual(unproven)
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running" })
		// The status rides out one failed poll; the verdict on the endpoint does not wait for the next.
		expect(supervisor.endpointUnproven).toBe(true)
		await expect(supervisor.pollNow()).resolves.toEqual(unproven)
		expect(onChange).toHaveBeenLastCalledWith(unproven, expect.objectContaining({ state: "running" }))
	})

	it("still proves a solver that takes over a second to answer the probe", async () => {
		const server = await fixture()
		server.setHealthDelay(1_200)
		const supervisor = new SolverSupervisor({ endpoint: server.endpoint, onChange() {} })
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running" })
		expect(supervisor.endpointUnproven).toBe(false)
	})

	it("lets nothing through to an endpoint that stalls the probe instead of answering it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "simplex-impostor-"))
		const socketPath = socketPathFor(directory)
		const seen: string[] = []
		const impostor = createServer((request, response) => {
			seen.push(routeOf(request.url))
			if (routeOf(request.url) !== "/health") response.end('{"mode":"init"}')
		})
		await listen(impostor, socketPath)
		cleanups.push(async () => {
			impostor.closeAllConnections()
			await close(impostor)
			rmSync(directory, { recursive: true, force: true })
		})
		const endpoint = { socketPath, dataDir: directory }
		const supervisor = new SolverSupervisor({
			endpoint,
			onChange() {},
			probe: () => probeSolverStatus(endpoint, 50),
			prove: () => probeHealth(endpoint, { timeoutMs: 50 }),
		})
		const send = (method: string) =>
			handleSimplexProtocol(new Request("simplex://local/api/setup/save", { method }), {
				socketPath,
				uiDistDir: directory,
				solverUnproven: () => supervisor.endpointUnproven,
				proveSolver: () => supervisor.proveNow(),
			})

		await expect(send("GET")).rejects.toThrow(/did not answer in time/)
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "unreachable", unproven: true })
		expect(supervisor.endpointUnproven).toBe(true)
		await expect(send("GET")).rejects.toThrow(/did not answer in time/)
		// No answer in time is all a busy solver gives too, so a change is told that and is not sent.
		const change = await send("POST")
		expect(change.status).toBe(503)
		expect(await change.json()).toEqual({ error: expect.stringMatching(/busy/) })
		await expect(supervisor.proveNow()).rejects.toMatchObject({ code: "ETIMEDOUT" })
		expect(supervisor.endpointUnproven).toBe(true)
		expect(new Set(seen)).toEqual(new Set(["/health"]))
	})

	it("proves a solver again for the next read after one slow answer left it unproven", async () => {
		const server = await fixture()
		let pollWaits = 2_500
		const supervisor = new SolverSupervisor({
			endpoint: server.endpoint,
			onChange() {},
			probe: () => probeSolverStatus(server.endpoint, pollWaits),
		})
		const read = () =>
			handleSimplexProtocol(new Request("simplex://local/api/status"), {
				socketPath: server.socketPath,
				uiDistDir: server.endpoint.dataDir,
				solverUnproven: () => supervisor.endpointUnproven,
				proveSolver: () => supervisor.proveNow(),
			})
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running" })
		expect(supervisor.endpointUnproven).toBe(false)

		// The solver is busy for longer than the poll waits for it, and it is still the solver.
		server.setHealthDelay(150)
		pollWaits = 50
		await expect(supervisor.pollNow()).resolves.toMatchObject({ state: "running" })
		expect(supervisor.endpointUnproven).toBe(true)
		const response = await read()
		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ paused: false })
		expect(supervisor.endpointUnproven).toBe(false)
	})

	it("keeps the verdict of the probe sent last, whichever probe ends last", async () => {
		const polls: Array<(status: SolverStatus) => void> = []
		const proofs: Array<(health: HealthProbe) => void> = []
		const supervisor = new SolverSupervisor({
			endpoint: unused,
			onChange() {},
			probe: () => new Promise((resolve) => polls.push(resolve)),
			prove: () => new Promise((resolve) => proofs.push(resolve)),
		})
		const ready: HealthProbe = { state: "ready", mode: "operator" }
		const occupied: HealthProbe = { state: "occupied", detail: "not the solver" }

		// The poll's health answer proved the solver. Its status request is still out when the solver
		// frees the address, another listener takes it, and a change the operator asks for finds that.
		const stale = supervisor.pollNow()
		const change = supervisor.proveNow()
		proofs[0](occupied)
		await expect(change).resolves.toBe(false)
		polls[0]({ state: "running" })
		await expect(stale).resolves.toEqual({ state: "running" })
		expect(supervisor.endpointUnproven).toBe(true)

		// Two proofs at once: the one sent first ends last, and what it proved is no longer there.
		const first = supervisor.proveNow()
		const second = supervisor.proveNow()
		proofs[2](occupied)
		await expect(second).resolves.toBe(false)
		proofs[1](ready)
		await expect(first).resolves.toBe(false)
		expect(supervisor.endpointUnproven).toBe(true)

		// The other way round: a poll that got no proof ends after a later probe was given one.
		const slow = supervisor.pollNow()
		const later = supervisor.proveNow()
		proofs[3](ready)
		await expect(later).resolves.toBe(true)
		polls[1]({ state: "unreachable", detail: "ETIMEDOUT: Simplex /health request timed out", unproven: true })
		await slow
		expect(supervisor.endpointUnproven).toBe(false)

		// The same for a proof that got no answer in time: the later one speaks for the endpoint.
		const unanswered = supervisor.proveNow()
		const answered = supervisor.proveNow()
		proofs[5](ready)
		await expect(answered).resolves.toBe(true)
		proofs[4]({ state: "unavailable", detail: "ETIMEDOUT: Simplex /health request timed out", timedOut: true })
		await expect(unanswered).resolves.toBe(true)
	})

	it("holds the endpoint unproven after a poll that throws, whatever was proved before it", async () => {
		const supervisor = new SolverSupervisor({
			endpoint: unused,
			onChange() {},
			probe: async () => {
				throw new Error("the probe broke")
			},
			prove: async () => ({ state: "ready", mode: "operator" }),
		})
		await expect(supervisor.proveNow()).resolves.toBe(true)
		supervisor.start()
		supervisor.stop()
		await vi.waitFor(() => expect(supervisor.endpointUnproven).toBe(true))
		expect(supervisor.status).toEqual({ state: "unreachable", detail: "the probe broke", unproven: true })
	})

	it("proves the endpoint afresh on request, whatever the last poll found", async () => {
		const server = await fixture()
		const supervisor = new SolverSupervisor({ endpoint: server.endpoint, onChange() {} })
		await expect(supervisor.proveNow()).resolves.toBe(true)
		expect(supervisor.endpointUnproven).toBe(false)

		// Another listener has the address now: it does not hold the secret in the data directory.
		socketProver(server.endpoint.dataDir)
		await expect(supervisor.proveNow()).resolves.toBe(false)
		expect(supervisor.endpointUnproven).toBe(true)
	})

	it("holds an endpoint unproven unless the latest probe proved it", async () => {
		const answers: SolverStatus[] = [
			{ state: "unreachable", detail: "not the solver", unproven: true },
			{ state: "starting" },
			{ state: "stopped", detail: "absent" },
			{ state: "running" },
			// Proved by its health answer, and slow with its status.
			{ state: "unreachable", detail: "/api/status returned 500" },
			{ state: "stopping" },
		]
		const supervisor = new SolverSupervisor({
			endpoint: unused,
			onChange() {},
			probe: async () => answers.shift()!,
		})
		expect(supervisor.endpointUnproven).toBe(true)
		const seen: boolean[] = []
		while (answers.length > 0) {
			await supervisor.pollNow()
			seen.push(supervisor.endpointUnproven)
		}
		expect(seen).toEqual([true, false, true, false, false, false])
	})

	// A solver that sends no proof is taken on the socket file it created, which a pipe does not have.
	it.skipIf(process.platform === "win32")(
		"reads setup version from a previous daemon that does not report a PID",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "simplex-supervisor-legacy-"))
			const socketPath = socketPathFor(directory)
			const server = createServer((request, response) => {
				response.writeHead(200, { "content-type": "application/json" })
				response.end(
					JSON.stringify(
						routeOf(request.url) === "/health"
							? { status: "ok", mode: "init" }
							: { mode: "init", version: "0.16.1", starting: false },
					),
				)
			})
			await listen(server, socketPath)
			cleanups.push(async () => {
				await close(server)
				rmSync(directory, { recursive: true, force: true })
			})

			expect(await probeSolverStatus({ socketPath, dataDir: directory })).toEqual({
				state: "setup",
				version: "0.16.1",
			})
		},
	)

	it("reports stopping before the socket disappears", async () => {
		const server = await fixture()
		server.setHealthStatus("stopping")
		expect(await probeSolverStatus(server.endpoint)).toEqual({ state: "stopping", pid: process.pid })
	})

	it("sends guarded pause, resume, and stop actions", async () => {
		const server = await fixture()
		for (const action of ["pause", "resume", "stop"] as const) {
			await sendSolverAction(server.socketPath, action)
		}
		expect(server.actions).toEqual(["/api/pause", "/api/resume", "/api/stop"])
	})

	it("counts the bids holding deposits only once the solver is paused and has nothing in flight", async () => {
		const server = await fixture()
		server.setDeposits(1)
		server.setActiveFills(1)
		// The fill in flight lands a second bid before the solver goes quiet.
		let waits = 0
		const delay = async () => {
			waits += 1
			server.setDeposits(2)
			server.setActiveFills(0)
		}
		await expect(settleBidsHoldingDeposits(server.endpoint, { delay })).resolves.toEqual({
			count: 2,
			paused: true,
		})
		expect(server.actions).toEqual(["/api/pause"])
		expect(waits).toBe(1)
	})

	it("gives no settled count for a solver that does not go quiet in time", async () => {
		const server = await fixture()
		server.setDeposits(1)
		server.setActiveFills(1)
		await expect(
			settleBidsHoldingDeposits(server.endpoint, { timeoutMs: 0, delay: async () => {} }),
		).resolves.toEqual({ count: undefined, paused: true })
	})

	it("does not pause a solver that is already paused, and counts without one that is not up", async () => {
		const server = await fixture()
		server.setPaused(true)
		server.setDeposits(3)
		await expect(settleBidsHoldingDeposits(server.endpoint)).resolves.toEqual({ count: 3, paused: false })
		expect(server.actions).toEqual([])

		const empty = mkdtempSync(join(tmpdir(), "simplex-supervisor-none-"))
		cleanups.push(() => rmSync(empty, { recursive: true, force: true }))
		const missing = { socketPath: socketPathFor(empty), dataDir: empty }
		await expect(settleBidsHoldingDeposits(missing)).resolves.toEqual({ count: undefined, paused: false })
	})

	it("asks again only when the settled count says more than the operator was told", () => {
		// More bids hold deposits than the confirmation named.
		expect(depositsNeedConfirming(0, 1)).toBe(true)
		expect(depositsNeedConfirming(2, 3)).toBe(true)
		expect(depositsNeedConfirming(undefined, 1)).toBe(true)
		// The same or fewer, or nothing where it had already said it could not check.
		expect(depositsNeedConfirming(2, 2)).toBe(false)
		expect(depositsNeedConfirming(2, 0)).toBe(false)
		expect(depositsNeedConfirming(undefined, 0)).toBe(false)
		expect(depositsNeedConfirming(undefined, undefined)).toBe(false)
		// It named a count, and now there is none to check it against.
		expect(depositsNeedConfirming(0, undefined)).toBe(true)
	})

	it("reports a missing socket as stopped", async () => {
		const directory = mkdtempSync(join(tmpdir(), "simplex-supervisor-missing-"))
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
		expect(await probeSolverStatus({ socketPath: socketPathFor(directory), dataDir: directory })).toEqual({
			state: "stopped",
			detail: "absent",
		})
	})

	it("reports a Unix socket orphaned by a crash as stale", async () => {
		if (process.platform === "win32") return
		const directory = mkdtempSync(join(tmpdir(), "simplex-supervisor-stale-"))
		const bound = join(directory, "bound.sock")
		const orphan = join(directory, "orphan.sock")
		const server = createNetServer()
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject)
			server.listen(bound, resolve)
		})
		linkSync(bound, orphan)
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }))

		expect(await probeSolverStatus({ socketPath: orphan, dataDir: directory })).toEqual({
			state: "stopped",
			detail: "stale",
		})
	})

	it("deduplicates concurrent probes and emits only status changes", async () => {
		let resolveProbe: ((status: SolverStatus) => void) | undefined
		const probe = vi.fn(
			() =>
				new Promise<SolverStatus>((resolve) => {
					resolveProbe = resolve
				}),
		)
		const onChange = vi.fn()
		const supervisor = new SolverSupervisor({ endpoint: unused, probe, onChange })
		const first = supervisor.pollNow()
		const second = supervisor.pollNow()
		expect(probe).toHaveBeenCalledTimes(1)
		resolveProbe?.({ state: "running" })
		await expect(first).resolves.toEqual({ state: "running" })
		await expect(second).resolves.toEqual({ state: "running" })
		expect(onChange).toHaveBeenCalledTimes(1)
	})

	it("updates work snapshots without rebuilding native menus", () => {
		const onChange = vi.fn()
		const supervisor = new SolverSupervisor({ endpoint: unused, onChange })
		const idle = {
			queuedEvaluations: 0,
			evaluating: 0,
			queuedFills: 0,
			activeFills: 0,
			retractions: 0,
			rebalancing: 0,
		}
		supervisor.setStatus({ state: "running", version: "0.16.2", work: idle })
		supervisor.setStatus({ state: "running", version: "0.16.2", work: { ...idle, activeFills: 1 } })

		expect(onChange).toHaveBeenCalledTimes(1)
		expect(supervisor.status).toEqual({
			state: "running",
			version: "0.16.2",
			work: { ...idle, activeFills: 1 },
		})
	})

	it("requires consecutive failures before leaving a live state", async () => {
		const probe = vi
			.fn<() => Promise<SolverStatus>>()
			.mockResolvedValueOnce({ state: "running" })
			.mockResolvedValueOnce({ state: "unreachable", detail: "slow poll" })
			.mockResolvedValueOnce({ state: "running" })
			.mockResolvedValueOnce({ state: "unreachable", detail: "slow poll" })
			.mockResolvedValueOnce({ state: "unreachable", detail: "still unavailable" })
		const onChange = vi.fn()
		const supervisor = new SolverSupervisor({ endpoint: unused, probe, onChange, failureThreshold: 2 })

		await supervisor.pollNow()
		await supervisor.pollNow()
		expect(supervisor.status).toEqual({ state: "running" })
		await supervisor.pollNow()
		await supervisor.pollNow()
		expect(supervisor.status).toEqual({ state: "running" })
		await supervisor.pollNow()
		expect(supervisor.status).toEqual({ state: "unreachable", detail: "still unavailable" })
	})

	it("holds the machine awake only while actively filling", () => {
		expect(holdsMachineAwake({ state: "running" })).toBe(true)
		expect(holdsMachineAwake({ state: "paused" })).toBe(false)
		expect(holdsMachineAwake({ state: "stopping" })).toBe(false)
		expect(holdsMachineAwake({ state: "stopped" })).toBe(false)
	})

	it("only reports idle when every authoritative work count is zero", () => {
		expect(
			solverIsIdle({
				state: "running",
				work: {
					queuedEvaluations: 0,
					evaluating: 0,
					queuedFills: 0,
					activeFills: 0,
					retractions: 0,
					rebalancing: 0,
				},
			}),
		).toBe(true)
		expect(
			solverIsIdle({
				state: "running",
				work: {
					queuedEvaluations: 1,
					evaluating: 0,
					queuedFills: 0,
					activeFills: 0,
					retractions: 0,
					rebalancing: 0,
				},
			}),
		).toBe(false)
		expect(
			solverIsIdle({
				state: "paused",
				work: {
					queuedEvaluations: 1,
					evaluating: 0,
					queuedFills: 0,
					activeFills: 0,
					retractions: 0,
					rebalancing: 0,
				},
			}),
		).toBe(true)
		expect(
			solverIsIdle({
				state: "paused",
				work: {
					queuedEvaluations: 0,
					evaluating: 0,
					queuedFills: 0,
					activeFills: 1,
					retractions: 0,
					rebalancing: 0,
				},
			}),
		).toBe(false)
		expect(
			solverIsIdle({
				state: "running",
				work: {
					queuedEvaluations: 0,
					evaluating: 0,
					queuedFills: 0,
					activeFills: 0,
					retractions: 0,
					rebalancing: 1,
				},
			}),
		).toBe(false)
		expect(solverIsIdle({ state: "running" })).toBe(false)
	})

	it("treats setup without a matching reported version as skewed", () => {
		expect(solverHasVersionSkew({ state: "setup", version: "0.16.2" }, "0.17.0")).toBe(true)
		expect(solverHasVersionSkew({ state: "setup" }, "0.17.0")).toBe(true)
		expect(solverHasVersionSkew({ state: "setup", version: "0.17.0" }, "0.17.0")).toBe(false)
	})

	it("notifies for crashes but not deliberate stops", () => {
		expect(shouldNotifySolverFailure({ state: "running" }, { state: "stopped", detail: "stale" }, false)).toBe(true)
		expect(shouldNotifySolverFailure({ state: "running" }, { state: "stopped", detail: "absent" }, false)).toBe(
			true,
		)
		expect(shouldNotifySolverFailure({ state: "running" }, { state: "stopped", detail: "absent" }, true)).toBe(
			false,
		)
		expect(shouldNotifySolverFailure({ state: "running" }, { state: "unreachable", detail: "crash" }, false)).toBe(
			true,
		)
		expect(shouldNotifySolverFailure({ state: "running" }, { state: "stopped", detail: "stale" }, true)).toBe(false)
		expect(shouldNotifySolverFailure({ state: "stopping" }, { state: "stopped", detail: "stale" }, false)).toBe(
			false,
		)
	})

	it("accepts a stopping daemon as a successful graceful-stop handoff", () => {
		expect(stopRequestAccepted({ state: "stopping" })).toBe(true)
		expect(stopRequestAccepted({ state: "stopped", detail: "absent" })).toBe(true)
		expect(stopRequestAccepted({ state: "running" })).toBe(false)
	})
})
