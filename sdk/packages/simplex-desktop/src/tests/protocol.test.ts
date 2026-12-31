import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer, type RequestListener, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { handleSimplexProtocol, proxyToSimplex } from "../protocol"

describe("simplex protocol proxy", () => {
	let server: Server | undefined
	let socketPath: string | undefined
	const temporaryDirectories: string[] = []

	afterEach(async () => {
		if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
		if (socketPath && existsSync(socketPath)) unlinkSync(socketPath)
		for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
		server = undefined
		socketPath = undefined
	})

	async function listen(handler: RequestListener) {
		socketPath =
			process.platform === "win32"
				? `\\\\.\\pipe\\simplex-proxy-${process.pid}-${randomUUID()}`
				: join(mkdtempSync(join(tmpdir(), "simplex-proxy-")), "ui.sock")
		server = createServer(handler)
		await new Promise<void>((resolve, reject) => {
			server!.once("error", reject)
			server!.listen(socketPath, resolve)
		})
		return socketPath
	}

	function uiFixture() {
		const directory = mkdtempSync(join(tmpdir(), "simplex-desktop-ui-"))
		temporaryDirectories.push(directory)
		mkdirSync(join(directory, "assets"))
		writeFileSync(join(directory, "index.html"), '<div id="root">packaged desktop UI</div>')
		writeFileSync(join(directory, "assets", "app.js"), "globalThis.simplexDesktop = true")
		return directory
	}

	it("serves the UI bundled with Electron instead of a stale solver UI", async () => {
		let upstreamRequests = 0
		const socketPath = await listen((_request, response) => {
			upstreamRequests += 1
			response.writeHead(200, { "Content-Type": "text/html" })
			response.end("<h1>UI not built</h1>")
		})
		const response = await handleSimplexProtocol(new Request("simplex://local/"), {
			socketPath,
			uiDistDir: uiFixture(),
			desktopVersion: "new-desktop",
		})

		expect(response.status).toBe(200)
		expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
		expect(await response.text()).toContain("packaged desktop UI")
		expect(upstreamRequests).toBe(0)
	})

	it("serves bundled assets and falls back to its index for client routes", async () => {
		const uiDistDir = uiFixture()
		const asset = await handleSimplexProtocol(new Request("simplex://local/assets/app.js"), {
			socketPath: "/tmp/unused.sock",
			uiDistDir,
		})
		const route = await handleSimplexProtocol(new Request("simplex://local/orders/active"), {
			socketPath: "/tmp/unused.sock",
			uiDistDir,
		})

		expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
		expect(await asset.text()).toContain("simplexDesktop")
		expect(await route.text()).toContain("packaged desktop UI")
	})

	it("continues proxying API requests to the running solver", async () => {
		const socketPath = await listen((request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" })
			response.end(JSON.stringify({ path: request.url, version: "old-solver" }))
		})
		const response = await handleSimplexProtocol(new Request("simplex://local/api/status"), {
			socketPath,
			uiDistDir: uiFixture(),
			desktopVersion: "new-desktop",
		})

		expect(response.headers.get("x-simplex-desktop-version")).toBe("new-desktop")
		expect(await response.json()).toEqual({ path: "/api/status", version: "old-solver" })
	})

	it("records only accepted dashboard stop requests", async () => {
		let status = 202
		let stops = 0
		const socketPath = await listen((_request, response) => response.writeHead(status).end())
		const options = {
			socketPath,
			uiDistDir: uiFixture(),
			onSolverStop: () => {
				stops++
			},
		}
		for (const [method, path, code] of [
			["POST", "/api/stop", 403],
			["GET", "/api/stop", 200],
			["POST", "/api/pause", 200],
			["POST", "/api/stop", 202],
		] as const) {
			status = code
			await (await handleSimplexProtocol(new Request(`simplex://local${path}`, { method }), options)).text()
		}
		expect(stops).toBe(1)
	})

	it("blocks solver APIs until desktop unlock, while still serving the unlock UI", async () => {
		let requests = 0
		const socketPath = await listen((_request, response) => {
			requests++
			response.end("{}")
		})
		let unlocked = false
		const options = {
			socketPath,
			uiDistDir: uiFixture(),
			access: { isUnlocked: () => unlocked, handle: async () => new Response('{"mode":"unlock"}') },
		}
		for (const path of ["/api/status", "/api/setup/preview", "/api/tunnel", "/health"]) {
			expect((await handleSimplexProtocol(new Request(`simplex://local${path}`), options)).status).toBe(423)
		}
		expect((await handleSimplexProtocol(new Request("simplex://local/"), options)).status).toBe(200)
		expect(
			await (await handleSimplexProtocol(new Request("simplex://local/api/desktop/security"), options)).json(),
		).toEqual({ mode: "unlock" })
		expect(requests).toBe(0)
		unlocked = true
		expect((await handleSimplexProtocol(new Request("simplex://local/api/status"), options)).status).toBe(200)
		expect(requests).toBe(1)
	})

	it("forwards nothing to an endpoint that has not proved it is the solver, and rejects instead of answering", async () => {
		let requests = 0
		const socketPath = await listen((_request, response) => {
			requests++
			response.end("{}")
		})
		let unproven = true
		let unlocked = true
		const options = {
			socketPath,
			uiDistDir: uiFixture(),
			solverUnproven: () => unproven,
			access: { isUnlocked: () => unlocked, handle: async () => new Response('{"mode":"unlock"}') },
		}
		const call = (path: string, method = "GET") =>
			handleSimplexProtocol(new Request(`simplex://local${path}`, { method }), options)

		// A rejection, as for a socket that is not there: an HTTP status would end an EventSource.
		for (const path of ["/api/status", "/api/events", "/health"]) {
			await expect(call(path)).rejects.toThrow(/has not proved it is this profile's solver/)
		}
		await expect(call("/api/stop", "POST")).rejects.toThrow(/has not proved/)
		expect((await call("/")).status).toBe(200)
		expect(await (await call("/api/desktop/security")).json()).toEqual({ mode: "unlock" })
		unlocked = false
		expect((await call("/api/status")).status).toBe(423)
		expect(requests).toBe(0)

		unlocked = true
		unproven = false
		expect((await call("/api/status")).status).toBe(200)
		expect(requests).toBe(1)
	})

	it("proves the solver afresh before each request that is not a read, and not for one that is", async () => {
		const forwarded: string[] = []
		const socketPath = await listen((request, response) => {
			forwarded.push(`${request.method} ${request.url}`)
			response.end("{}")
		})
		let proved = true
		const proveSolver = vi.fn(async () => proved)
		const options = { socketPath, uiDistDir: uiFixture(), solverUnproven: () => false, proveSolver }
		const call = (method: string) =>
			handleSimplexProtocol(new Request("simplex://local/api/setup/save", { method }), options)

		expect((await call("GET")).status).toBe(200)
		expect(proveSolver).not.toHaveBeenCalled()
		for (const method of ["POST", "PUT", "DELETE"]) expect((await call(method)).status).toBe(200)
		expect(proveSolver).toHaveBeenCalledTimes(3)

		// The last poll still says the endpoint is the solver, and it no longer is.
		proved = false
		await expect(call("POST")).rejects.toThrow(/has not proved/)
		expect(forwarded).toHaveLength(4)
	})

	it("proves the solver once for the reads that find it unproven, and refuses them only if that fails", async () => {
		const forwarded: string[] = []
		const socketPath = await listen((request, response) => {
			forwarded.push(`${request.method} ${request.url}`)
			response.end("{}")
		})
		const proofs: Array<(proved: boolean) => void> = []
		const proveSolver = vi.fn(() => new Promise<boolean>((resolve) => proofs.push(resolve)))
		const options = { socketPath, uiDistDir: uiFixture(), solverUnproven: () => true, proveSolver }
		const read = (path: string) => handleSimplexProtocol(new Request(`simplex://local${path}`), options)

		// One slow probe has left a live solver unproven. What the dashboard reads next waits for a proof.
		const reads = [read("/api/status"), read("/api/events"), read("/health")]
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(proveSolver).toHaveBeenCalledTimes(1)
		expect(forwarded).toEqual([])
		proofs[0](true)
		for (const response of await Promise.all(reads)) expect(response.status).toBe(200)
		expect(proveSolver).toHaveBeenCalledTimes(1)
		expect(forwarded).toHaveLength(3)

		// Another listener has the address: the next proof fails, and nothing is sent to it.
		const refused = [read("/api/status"), read("/api/events")]
		proofs[1](false)
		for (const outcome of await Promise.allSettled(refused)) {
			expect(outcome).toMatchObject({
				status: "rejected",
				reason: { message: expect.stringMatching(/has not proved/) },
			})
		}
		expect(proveSolver).toHaveBeenCalledTimes(2)
		expect(forwarded).toHaveLength(3)
	})

	it("tells a change that the solver is busy when the proof gets no answer in time, and still rejects a read", async () => {
		let requests = 0
		const socketPath = await listen((_request, response) => {
			requests++
			response.end("{}")
		})
		const timedOut = Object.assign(new Error("The solver did not answer in time"), { code: "ETIMEDOUT" })
		const options = {
			socketPath,
			uiDistDir: uiFixture(),
			solverUnproven: () => true,
			proveSolver: async (): Promise<boolean> => {
				throw timedOut
			},
		}
		const call = (method: string) =>
			handleSimplexProtocol(new Request("simplex://local/api/pause", { method }), options)

		// An answer the dashboard can show beside the button. It is never the answer to an EventSource.
		const answer = await call("POST")
		expect(answer.status).toBe(503)
		expect(await answer.json()).toEqual({ error: expect.stringMatching(/busy/) })
		await expect(call("GET")).rejects.toBe(timedOut)
		expect(requests).toBe(0)
	})

	it("reports the update state and installs only for an unlocked dashboard request", async () => {
		let unlocked = false
		let outcome: Error | undefined
		const install = vi.fn(async () => {
			if (outcome) throw outcome
		})
		const options = {
			socketPath: "/nonexistent/simplex.sock",
			uiDistDir: uiFixture(),
			access: { isUnlocked: () => unlocked, handle: async () => new Response("{}", { status: 404 }) },
			update: { status: () => ({ state: "ready", channel: "stable", targetVersion: "0.21.0" }), install },
		}
		const call = (method: string, headers?: Record<string, string>) =>
			handleSimplexProtocol(new Request("simplex://local/api/desktop/update", { method, headers }), options)
		const fromUi = { "X-Simplex-UI": "1" }

		expect((await call("GET")).status).toBe(423)
		expect((await call("POST", fromUi)).status).toBe(423)
		unlocked = true
		expect(await (await call("GET")).json()).toEqual({ state: "ready", channel: "stable", targetVersion: "0.21.0" })
		expect((await call("POST")).status).toBe(403)
		expect((await call("POST", { ...fromUi, Origin: "https://example.com" })).status).toBe(403)
		expect((await call("DELETE", fromUi)).status).toBe(405)
		expect(install).not.toHaveBeenCalled()

		expect(await (await call("POST", fromUi)).json()).toEqual({ ok: true })
		expect(install).toHaveBeenCalledOnce()
		outcome = new Error("The solver is stopped. Restart it, then install the update.")
		const refused = await call("POST", fromUi)
		expect(refused.status).toBe(409)
		expect(await refused.json()).toEqual({ error: outcome.message })
	})

	it("preserves a GET path, query, status and response headers", async () => {
		const path = await listen((request, response) => {
			response.writeHead(206, { "Content-Type": "application/json", "X-Upstream": "simplex" })
			response.end(JSON.stringify({ path: request.url }))
		})
		const response = await proxyToSimplex(new Request("simplex://local/api/activity?before=42"), path)
		expect(response.status).toBe(206)
		expect(response.headers.get("content-type")).toBe("application/json")
		expect(response.headers.get("x-upstream")).toBe("simplex")
		expect(await response.json()).toEqual({ path: "/api/activity?before=42" })
	})

	it("exposes the immutable desktop version without changing the upstream body", async () => {
		const path = await listen((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" })
			response.end(JSON.stringify({ version: "old-solver" }))
		})
		const response = await proxyToSimplex(new Request("simplex://local/api/status"), path, undefined, "new-desktop")
		expect(response.headers.get("x-simplex-desktop-version")).toBe("new-desktop")
		expect(await response.json()).toEqual({ version: "old-solver" })
	})

	it("preserves status, headers, request headers and a POST body", async () => {
		const path = await listen((request, response) => {
			let body = ""
			request.setEncoding("utf8")
			request.on("data", (chunk: Buffer | string) => (body += chunk.toString()))
			request.on("end", () => {
				response.writeHead(201, { "Content-Type": "application/json", "X-Upstream": "simplex" })
				response.end(JSON.stringify({ body, csrf: request.headers["x-simplex-ui"], path: request.url }))
			})
		})
		const request = new Request("simplex://local/api/setup?step=one", {
			method: "POST",
			headers: { "Content-Type": "text/plain", "X-Simplex-UI": "1" },
			body: "byte-identical",
		})
		const response = await proxyToSimplex(request, path)
		expect(response.status).toBe(201)
		expect(response.headers.get("content-type")).toBe("application/json")
		expect(response.headers.get("x-upstream")).toBe("simplex")
		expect(await response.json()).toEqual({ body: "byte-identical", csrf: "1", path: "/api/setup?step=one" })
	})

	it("streams upstream chunks without buffering", async () => {
		const path = await listen((_request, response) => {
			response.writeHead(200, { "Content-Type": "text/event-stream" })
			response.write(":ok\n\n")
			setTimeout(() => response.end("data: next\n\n"), 10)
		})
		const response = await proxyToSimplex(new Request("simplex://local/api/events"), path)
		const reader = response.body!.getReader()
		const first = await reader.read()
		expect(new TextDecoder().decode(first.value)).toBe(":ok\n\n")
		const second = await reader.read()
		expect(new TextDecoder().decode(second.value)).toBe("data: next\n\n")
	})

	it("closes the upstream stream when Chromium cancels", async () => {
		let upstreamClosed!: () => void
		const closed = new Promise<void>((resolve) => {
			upstreamClosed = resolve
		})
		const path = await listen((_request, response) => {
			response.writeHead(200, { "Content-Type": "text/event-stream" })
			response.write(":connected\n\n")
			response.once("close", upstreamClosed)
		})
		const controller = new AbortController()
		const response = await proxyToSimplex(
			new Request("simplex://local/api/events", { signal: controller.signal }),
			path,
		)
		expect(response.status).toBe(200)
		controller.abort()
		await expect(closed).resolves.toBeUndefined()
	})

	it("rejects transport failures instead of returning an HTTP error", async () => {
		const missing =
			process.platform === "win32"
				? `\\\\.\\pipe\\missing-simplex-${process.pid}-${randomUUID()}`
				: join(tmpdir(), `missing-simplex-${process.pid}.sock`)
		await expect(proxyToSimplex(new Request("simplex://local/api/events"), missing)).rejects.toMatchObject({
			code: "ENOENT",
		})
	})

	it("rejects every authority except simplex://local", async () => {
		await expect(proxyToSimplex(new Request("simplex://other/"), "/tmp/unused.sock")).rejects.toThrow(
			/unexpected Simplex origin/,
		)
	})
})
