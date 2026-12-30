// @vitest-environment jsdom
import { act, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "../api"
import type { TunnelStatusDto } from "../types"
import { RemoteAccess } from "./RemoteAccess"

// jsdom draws nothing, so the QR is stood in for by a URL that names the code it would encode.
vi.mock("qrcode", () => ({ default: { toDataURL: async (text: string) => `data:text/plain,${text}` } }))

const PAIRING = "/api/tunnel/pairing"

/** One request to the pairing route, as the solver receives it. */
interface PairingRequest {
	method: string
	keepalive: boolean
	headers: Record<string, string>
}

let root: Root
let element: HTMLDivElement
/** The stand-in solver: its tunnel, its one outstanding code, and what was asked of it. */
let tunnel: TunnelStatusDto["state"]
let outstanding: { expiresAt: number; expiresInMs: number; code: string } | undefined
/** What a test has the status say beyond the tunnel and its code. */
let extra: Partial<TunnelStatusDto>
/** How far the solver's clock is behind the browser's. */
let behindMs: number
let requests: PairingRequest[]
let asked: number
/** Requests a test has asked the solver to hold, to have one on its way when something else happens. */
let held: { method: string; released: Promise<void> }[]
let visibility: DocumentVisibilityState

function status(): TunnelStatusDto {
	const connection = {
		host: "relay.example",
		port: 41022,
		username: "simplex",
		hostFingerprint: "SHA256:host",
		localForward: "8686:127.0.0.1:8686",
	}
	return {
		enabled: true,
		state: tunnel,
		relay: "relay.example:22",
		port: connection.port,
		hostFingerprint: connection.hostFingerprint,
		operatorFingerprint: "SHA256:operator",
		devices: [],
		activeConnections: 0,
		connection,
		...(outstanding ? { pairing: { expiresAt: outstanding.expiresAt } } : {}),
		...extra,
	}
}

async function whileHeld(method: string) {
	const waiting = held.findIndex((entry) => entry.method === method)
	if (waiting !== -1) await held.splice(waiting, 1)[0].released
}

async function solver(path: string, init?: RequestInit): Promise<Response> {
	const method = init?.method ?? "GET"
	asked += 1
	if (path === "/api/tunnel" && method === "GET") {
		// A status that is held was read when it was asked for, and is late getting back.
		const read = status()
		await whileHeld(method)
		return Response.json(read)
	}
	if (path === "/api/tunnel" && method === "PUT") {
		const { enabled } = JSON.parse(String(init?.body)) as { enabled: boolean }
		extra = { ...extra, enabled }
		tunnel = enabled ? "connected" : "disabled"
		return Response.json({ ...status(), persisted: true })
	}
	if (path === "/api/tunnel/devices/revoke") {
		if (!extra.devices?.length) return Response.json({ error: "No device with that fingerprint" }, { status: 404 })
		extra = { ...extra, devices: [] }
		return Response.json({ removed: true })
	}
	const [route, query] = path.split("?")
	if (route !== PAIRING) throw new Error(`Unexpected request: ${method} ${path}`)
	requests.push({
		method,
		keepalive: init?.keepalive === true,
		headers: { ...(init?.headers as Record<string, string>) },
	})
	// A pairing request that is held is late reaching the solver, so one sent after it is taken first.
	await whileHeld(method)
	if (method === "DELETE") {
		// Only the code the request names.
		const cancelled = outstanding !== undefined && query === `expiresAt=${outstanding.expiresAt}`
		if (cancelled) outstanding = undefined
		return Response.json({ cancelled })
	}
	// The panel tells its code from another by when it lapses. The clock here stands still, so
	// each code is given a lapse of its own, as codes issued a moment apart have.
	outstanding = {
		expiresAt: Date.now() - behindMs + 300_000 - mints(),
		expiresInMs: 300_000,
		code: `code-${mints()}`,
	}
	return Response.json(outstanding, { status: 201 })
}

/** Lets the requests on their way be answered and what they change be drawn, until nothing more changes. */
async function settle() {
	let before: string
	do {
		before = `${asked} ${element.innerHTML}`
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
	} while (before !== `${asked} ${element.innerHTML}`)
}

/** Holds the solver's next `method` request. The function it returns lets that request go. */
function hold(method: "GET" | "POST" | "DELETE"): () => Promise<void> {
	let release!: () => void
	const released = new Promise<void>((resolve) => {
		release = resolve
	})
	held.push({ method, released })
	return async () => {
		release()
		await settle()
	}
}

async function open(panel = <RemoteAccess />) {
	await act(async () => root.render(panel))
	await settle()
}

/** Hides the page or brings it back, the way a browser reports either. */
async function see(next: DocumentVisibilityState) {
	visibility = next
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"))
	})
	await settle()
}

async function fire(type: "pagehide" | "pageshow") {
	await act(async () => {
		window.dispatchEvent(new Event(type))
	})
	await settle()
}

/** Moves the clock, which the panel's status polling and the code's countdown run on. */
async function wait(ms: number) {
	await act(async () => {
		vi.advanceTimersByTime(ms)
	})
	await settle()
}

const button = (label: string) => [...element.querySelectorAll("button")].find((entry) => entry.textContent === label)

async function click(label: string) {
	await act(async () => button(label)?.click())
	await settle()
}

/** The code whose QR is on the screen. */
const onShow = () =>
	element.querySelector(".tunnel-pair-code img")?.getAttribute("src")?.replace("data:text/plain,", "")
const title = () => element.querySelector(".tunnel-pair h3")?.textContent
const mints = () => requests.filter((request) => request.method === "POST").length
const withdrawals = () => requests.filter((request) => request.method === "DELETE")

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
	// The panel polls and counts down on intervals, which the tests step through. Timeouts stay
	// real, for `settle`.
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
	tunnel = "connected"
	outstanding = undefined
	extra = {}
	behindMs = 0
	requests = []
	asked = 0
	held = []
	visibility = "visible"
	vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility)
	vi.stubGlobal("fetch", vi.fn(solver))
	element = document.createElement("div")
	document.body.append(element)
	root = createRoot(element)
})
afterEach(async () => {
	await act(async () => root.unmount())
	element.remove()
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

describe("the pairing code", () => {
	it("is asked for when the tab opens, and withdrawn when the tab is left", async () => {
		await open()
		expect(onShow()).toBe("code-1")
		expect(requests.map((request) => request.method)).toEqual(["POST"])

		await click("SSH client")
		expect(requests.map((request) => request.method)).toEqual(["POST", "DELETE"])
		expect(requests[1].keepalive).toBe(false)
		expect(outstanding).toBeUndefined()
	})

	it("is withdrawn when the page is hidden, by a request that outlives the page", async () => {
		await open()
		await see("hidden")
		expect(withdrawals()).toHaveLength(1)
		expect(withdrawals()[0].keepalive).toBe(true)
		expect(outstanding).toBeUndefined()
		// Nothing of the code is left in the page.
		expect(onShow()).toBeUndefined()
		expect(element.innerHTML).not.toContain("code-1")

		// The solver refuses a change without the headers `api` sends, so the two have to agree.
		await api.del(`${PAIRING}?expiresAt=1`)
		expect(withdrawals()[0].headers).toEqual(withdrawals()[1].headers)
		expect(withdrawals()[0].headers["X-Simplex-UI"]).toBe("1")
	})

	it("is replaced by a new one when the page is seen again", async () => {
		await open()
		await see("hidden")
		await see("visible")
		expect(onShow()).toBe("code-2")
		expect(outstanding?.code).toBe("code-2")
		expect(requests.map((request) => request.method)).toEqual(["POST", "DELETE", "POST"])
	})

	it("is withdrawn when the page is closed or reloaded, once however the browser reports it", async () => {
		await open()
		await fire("pagehide")
		expect(withdrawals()).toHaveLength(1)
		expect(withdrawals()[0].keepalive).toBe(true)
		expect(onShow()).toBeUndefined()

		await see("hidden")
		expect(withdrawals()).toHaveLength(1)
	})

	it("is withdrawn once it arrives when the page was closed while it was on its way", async () => {
		const arrive = hold("POST")
		await open()
		await fire("pagehide")
		await see("hidden")
		// Nothing says yet which code is meant, and another dashboard's may be out.
		expect(withdrawals()).toHaveLength(0)

		await arrive()
		expect(withdrawals()).toHaveLength(1)
		expect(outstanding).toBeUndefined()
	})

	it("is replaced when a page the browser kept is gone back to", async () => {
		await open()
		await fire("pagehide")
		await fire("pageshow")
		expect(onShow()).toBe("code-2")
		expect(outstanding?.code).toBe("code-2")
	})

	it("is withdrawn when it arrives after the page was hidden", async () => {
		const arrive = hold("POST")
		await open()
		expect(title()).toBe("Scan to pair")
		await see("hidden")
		// The solver takes the request after the withdrawal that was sent as the page went.
		await arrive()
		expect(outstanding).toBeUndefined()
		expect(withdrawals().every((request) => request.keepalive)).toBe(true)
		expect(onShow()).toBeUndefined()
		expect(mints()).toBe(1)

		await see("visible")
		expect(onShow()).toBe("code-2")
	})

	it("is asked for again when the page was hidden and seen again while it was on its way", async () => {
		const arrive = hold("POST")
		await open()
		await see("hidden")
		await see("visible")
		const answer = hold("DELETE")
		await arrive()
		// The code that came back is withdrawn, and the next waits for that to be answered.
		expect(withdrawals()).toHaveLength(1)
		expect(mints()).toBe(1)

		await answer()
		expect(onShow()).toBe("code-2")
		expect(outstanding?.code).toBe("code-2")
	})

	it("is asked for again when the page was hidden and seen again while the status was read", async () => {
		const arrive = hold("POST")
		await open()
		const read = hold("GET")
		await arrive()
		await see("hidden")
		await see("visible")
		// The status that comes back still names the first code, which was withdrawn after it was read.
		await read()
		expect(onShow()).toBe("code-2")
		expect(outstanding?.code).toBe("code-2")
	})

	it("is asked for only once the last withdrawal has been answered", async () => {
		await open()
		const answer = hold("DELETE")
		await see("hidden")
		await see("visible")
		expect(mints()).toBe(1)

		await answer()
		expect(onShow()).toBe("code-2")
		expect(outstanding?.code).toBe("code-2")
	})

	it("is not asked for when the page is hidden again before that answer", async () => {
		await open()
		const answer = hold("DELETE")
		await see("hidden")
		await see("visible")
		await see("hidden")
		await answer()
		expect(mints()).toBe(1)
		expect(outstanding).toBeUndefined()

		await see("visible")
		expect(onShow()).toBe("code-2")
	})

	it("is withdrawn when it arrives after the tab was left", async () => {
		const arrive = hold("POST")
		await open()
		await click("SSH client")
		await arrive()
		expect(outstanding).toBeUndefined()
		expect(mints()).toBe(1)
	})

	it("is not asked for while the page is hidden", async () => {
		tunnel = "connecting"
		await open()
		expect(title()).toBe("Waiting for the relay")
		await see("hidden")
		tunnel = "connected"
		await wait(3000)
		expect(title()).toBe("No code showing")
		expect(mints()).toBe(0)

		await see("visible")
		expect(onShow()).toBe("code-1")
	})

	it("stays unasked for after it was used, until the operator asks", async () => {
		await open()
		// A device presents the code, which spends it.
		outstanding = undefined
		await wait(1000)
		expect(title()).toBe("No code showing")

		await see("hidden")
		await see("visible")
		expect(mints()).toBe(1)
		expect(title()).toBe("No code showing")

		await click("Show a new code")
		expect(onShow()).toBe("code-2")
	})

	it("leaves the code another dashboard has issued since standing", async () => {
		await open()
		outstanding = { expiresAt: Date.now() + 300_000, expiresInMs: 300_000, code: "theirs" }
		await see("hidden")
		expect(withdrawals()).toHaveLength(1)
		expect(outstanding?.code).toBe("theirs")
	})

	it.each([
		["ahead of", 600_000],
		["behind", -600_000],
	])("is on show for its five minutes on a clock ten minutes %s the solver's", async (_which, ms) => {
		behindMs = ms
		await open()
		expect(onShow()).toBe("code-1")
		expect(element.querySelector(".tunnel-pair-expiry")?.textContent).toBe("Expires in 5:00")
		await wait(60_000)
		expect(element.querySelector(".tunnel-pair-expiry")?.textContent).toBe("Expires in 4:00")
		// The solver drops it from the status as it lapses, and the countdown ends with it.
		await wait(240_000)
		expect(title()).toBe("No code showing")
	})

	it("stops listening for the page when the tab is left", async () => {
		const added = [vi.spyOn(document, "addEventListener"), vi.spyOn(window, "addEventListener")]
		const removed = [vi.spyOn(document, "removeEventListener"), vi.spyOn(window, "removeEventListener")]
		const forThePage = (spies: typeof added) =>
			spies
				.flatMap((spy) => spy.mock.calls)
				.filter(([type]) => ["visibilitychange", "pagehide", "pageshow"].includes(type))
		await open()
		expect(forThePage(added).map(([type]) => type)).toEqual(
			expect.arrayContaining(["visibilitychange", "pagehide", "pageshow"]),
		)

		await click("SSH client")
		expect(forThePage(removed)).toEqual(forThePage(added))
		// With the tab gone, hiding the page asks nothing more of the solver.
		const sent = requests.length
		await see("hidden")
		expect(requests).toHaveLength(sent)
	})

	it("is on show once when React mounts the tab twice, as it does in development", async () => {
		await open(
			<StrictMode>
				<RemoteAccess />
			</StrictMode>,
		)
		expect(mints()).toBe(1)
		expect(onShow()).toBe("code-1")
		expect(outstanding?.code).toBe("code-1")
	})

	it("can be copied in a development build, for a simulator", async () => {
		await open()
		expect(onShow()).toBe("code-1")
		expect(button("Copy code")).toBeDefined()
	})

	it("cannot be copied from a released dashboard", async () => {
		vi.stubEnv("DEV", false)
		await open()
		expect(onShow()).toBe("code-1")
		expect(element.querySelector(".tunnel-pair-expiry")?.textContent).toBe("Expires in 5:00")
		expect(button("Copy code")).toBeUndefined()
	})
})

describe("the panel", () => {
	const phone = {
		fingerprint: "SHA256:phone",
		label: "Phone",
		addedAt: 1_790_000_000_000,
		connected: false,
		canConnect: true,
	}
	const toggle = () => element.querySelector<HTMLInputElement>('input[aria-label="Remote access"]')

	it("offers the switch under the desktop app, to turn remote access off and on again", async () => {
		extra = { enabledByDefault: true }
		await open()
		expect(toggle()?.checked).toBe(true)

		await act(async () => toggle()?.click())
		await settle()
		expect(extra.enabled).toBe(false)
		expect(toggle()?.checked).toBe(false)

		await act(async () => toggle()?.click())
		await settle()
		expect(toggle()?.checked).toBe(true)
	})

	it("keeps what an action came to on show while it goes on polling", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(true)
		extra = { devices: [phone] }
		await open()
		await click("Revoke")
		expect(element.textContent).toContain("Device revoked")
		await wait(5000)
		expect(element.textContent).toContain("Device revoked")

		// Revoked from somewhere else in the meantime, so this one is refused.
		extra = { devices: [phone] }
		await wait(3000)
		vi.mocked(window.confirm).mockImplementation(() => {
			extra = { devices: [] }
			return true
		})
		await click("Revoke")
		expect(element.querySelector("p.error")?.textContent).toBe("No device with that fingerprint")
		await wait(5000)
		expect(element.querySelector("p.error")?.textContent).toBe("No device with that fingerprint")
	})

	it("clears an error of the polling's own once a poll succeeds", async () => {
		await open()
		vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"))
		await wait(1000)
		expect(element.querySelector("p.error")?.textContent).toBe("offline")
		await wait(1000)
		expect(element.querySelector("p.error")).toBeNull()
	})

	it("says which device holds a key that can no longer log in, and why the last one was not paired", async () => {
		extra = {
			devices: [phone, { ...phone, fingerprint: "SHA256:old", label: "Old tablet", canConnect: false }],
			pairingError: "Its key could not be saved: disk full",
		}
		await open()
		const rows = [...element.querySelectorAll(".tunnel-device")].map((row) => row.textContent)
		expect(rows[0]).not.toContain("Cannot connect")
		expect(rows[1]).toContain("Cannot connect")
		expect(element.textContent).toContain("Its key could not be saved: disk full")
	})
})
