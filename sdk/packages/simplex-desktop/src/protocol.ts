import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { extname, resolve, sep } from "node:path"
import { Readable } from "node:stream"

type HttpRequest = typeof httpRequest

const MIME_TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".ico": "image/x-icon",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".map": "application/json",
	".mjs": "text/javascript; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".webp": "image/webp",
	".woff2": "font/woff2",
}

function simplexUrl(request: Request): URL {
	const url = new URL(request.url)
	if (url.protocol !== "simplex:" || url.hostname !== "local" || url.port || url.username || url.password) {
		throw new Error(`Refusing unexpected Simplex origin: ${url.origin}`)
	}
	return url
}

function responseHeaders(headers: IncomingHttpHeaders): Headers {
	const output = new Headers()
	for (const [name, value] of Object.entries(headers)) {
		if (Array.isArray(value)) for (const item of value) output.append(name, item)
		else if (value !== undefined) output.set(name, value)
	}
	return output
}

/** Proxies one Chromium request to the daemon without changing its HTTP semantics. */
export function proxyToSimplex(
	request: Request,
	socketPath: string,
	requestImpl: HttpRequest = httpRequest,
	desktopVersion?: string,
): Promise<Response> {
	let url: URL
	try {
		url = simplexUrl(request)
	} catch (error) {
		return Promise.reject(error)
	}

	return new Promise((resolve, reject) => {
		let settled = false
		const options: RequestOptions = {
			socketPath,
			path: url.pathname + url.search,
			method: request.method,
			headers: Object.fromEntries(request.headers.entries()),
		}
		const proxied = requestImpl(options, (response) => {
			settled = true
			const status = response.statusCode ?? 502
			const noBody = status === 204 || status === 205 || status === 304
			if (noBody) response.resume()
			const headers = responseHeaders(response.headers)
			if (desktopVersion) headers.set("X-Simplex-Desktop-Version", desktopVersion)
			resolve(
				new Response(noBody ? null : (Readable.toWeb(response) as ReadableStream), {
					status,
					headers,
				}),
			)
		})
		const fail = (error: Error) => {
			if (!settled) reject(error)
		}
		proxied.once("error", fail)

		const abort = () =>
			proxied.destroy(Object.assign(new Error("Renderer request was aborted"), { code: "ABORT_ERR" }))
		if (request.signal.aborted) abort()
		else request.signal.addEventListener("abort", abort, { once: true })
		proxied.once("close", () => request.signal.removeEventListener("abort", abort))

		if (request.body) {
			const body = Readable.fromWeb(
				request.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
			)
			body.once("error", (error) => proxied.destroy(error))
			body.pipe(proxied)
		} else {
			proxied.end()
		}
	})
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
	})
}

/** The desktop updater, as the dashboard reads it and asks it to install. */
export interface DesktopUpdateControl {
	status(): unknown
	install(): Promise<void>
}

/** `GET` reports the update state; `POST` installs the downloaded update. */
async function handleUpdateRequest(request: Request, update: DesktopUpdateControl): Promise<Response> {
	if (request.method === "GET") return json(update.status())
	if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, { Allow: "GET, POST" })
	const origin = request.headers.get("origin")
	if (request.headers.get("x-simplex-ui") !== "1" || (origin && origin !== "simplex://local")) {
		return json({ error: "Forbidden" }, 403)
	}
	try {
		await update.install()
		return json({ ok: true })
	} catch (error) {
		return json({ error: error instanceof Error ? error.message : String(error) }, 409)
	}
}

/** What a change is told when the proof ahead of it got no answer in time. The change was not sent. */
const SOLVER_BUSY = "The solver is busy and did not answer in time. Nothing was changed. Try again."

/**
 * The proof under way for the reads of each socket. The dashboard reads several things at once,
 * and one probe answers for every read that finds the endpoint unproven while it is out.
 */
const readProofs = new Map<string, Promise<boolean>>()

function proveForRead(socketPath: string, prove: () => Promise<boolean>): Promise<boolean> {
	let proof = readProofs.get(socketPath)
	if (!proof) {
		proof = prove().finally(() => readProofs.delete(socketPath))
		readProofs.set(socketPath, proof)
	}
	return proof
}

async function regularFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile()
	} catch {
		return false
	}
}

/** Serves the renderer shipped with Electron while keeping solver APIs on the private socket. */
export async function handleSimplexProtocol(
	request: Request,
	options: {
		socketPath: string
		uiDistDir: string
		desktopVersion?: string
		onSolverStop?: () => void
		/** True unless the latest probe proved that this profile's solver is on the endpoint. */
		solverUnproven?: () => boolean
		/**
		 * Probes the endpoint afresh. Asked before each request that can change something or carry a
		 * secret, and once for the reads that find the endpoint unproven. It rejects with the code
		 * `ETIMEDOUT` when the endpoint gave no answer in time.
		 */
		proveSolver?: () => Promise<boolean>
		access?: { isUnlocked(): boolean; handle(request: Request): Promise<Response> }
		update?: DesktopUpdateControl
	},
): Promise<Response> {
	const url = simplexUrl(request)
	const locked = Boolean(options.access && !options.access.isUnlocked())
	// Installing stops the solver, so it needs the same unlocked session as the solver's own API.
	if (options.update && url.pathname === "/api/desktop/update") {
		return locked ? json({ error: "Unlock Simplex to continue" }, 423) : handleUpdateRequest(request, options.update)
	}
	if (options.access && url.pathname.startsWith("/api/desktop/")) return options.access.handle(request)
	if (url.pathname === "/health" || url.pathname.startsWith("/api/")) {
		if (locked) return json({ error: "Unlock Simplex to continue" }, 423)
		const reads = request.method === "GET" || request.method === "HEAD"
		const prove = options.proveSolver
		let proved: boolean
		try {
			// A change is sent only behind a probe of its own. A read rides the latest probe while that
			// stands. One late answer from a busy solver fails a probe too, so a read that finds the
			// endpoint unproven waits for a new probe and is refused only if that one fails.
			if (prove && !reads) proved = await prove()
			else if (!options.solverUnproven?.()) proved = true
			else proved = prove ? await proveForRead(options.socketPath, prove) : false
		} catch (error) {
			// A change is not an EventSource, so it can be answered, and the dashboard shows the answer.
			const timedOut = (error as NodeJS.ErrnoException).code === "ETIMEDOUT"
			if (timedOut && !reads) return json({ error: SOLVER_BUSY }, 503)
			throw error
		}
		// Rejected like a socket that cannot be reached, and not answered with a status: an HTTP
		// error closes an EventSource for good, while a failed request leaves Chromium retrying.
		if (!proved)
			throw new Error("The Simplex endpoint has not proved it is this profile's solver")
		const response = await proxyToSimplex(request, options.socketPath, undefined, options.desktopVersion)
		if (request.method === "POST" && url.pathname === "/api/stop" && response.ok) options.onSolverStop?.()
		return response
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(JSON.stringify({ error: "Method not allowed" }), {
			status: 405,
			headers: { "Content-Type": "application/json", Allow: "GET, HEAD" },
		})
	}

	let decodedPath: string
	try {
		decodedPath = decodeURIComponent(url.pathname)
	} catch {
		return new Response("Bad request", { status: 400, headers: { "Content-Type": "text/plain" } })
	}
	if (decodedPath.includes("\0")) {
		return new Response("Bad request", { status: 400, headers: { "Content-Type": "text/plain" } })
	}
	const root = resolve(options.uiDistDir)
	const requested = resolve(root, `.${decodedPath === "/" ? "/index.html" : decodedPath}`)
	if (requested !== root && !requested.startsWith(`${root}${sep}`)) {
		return new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain" } })
	}
	const target = (await regularFile(requested)) ? requested : resolve(root, "index.html")
	if (!(await regularFile(target))) {
		return new Response("Desktop UI not found", { status: 404, headers: { "Content-Type": "text/plain" } })
	}
	const immutableAsset = target === requested && requested.startsWith(`${root}${sep}assets${sep}`)
	return new Response(request.method === "HEAD" ? null : new Uint8Array(await readFile(target)), {
		status: 200,
		headers: {
			"Content-Type": MIME_TYPES[extname(target)] ?? "application/octet-stream",
			"Cache-Control": immutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
		},
	})
}
