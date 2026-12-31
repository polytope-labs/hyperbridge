// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError, api } from "../api"
import type { BalanceSnapshot, ConfigDto } from "../types"
import { Allowlist, allowlistSize } from "./Allowlist"
import { Operations } from "./Operations"

const ALICE = `0x${"11".repeat(20)}`
const BOB = `0x${"22".repeat(20)}`
const CAROL = `0x${"33".repeat(20)}`

let root: Root
let element: HTMLDivElement
const flush = () => act(async () => {})
const click = (target: HTMLElement) => act(async () => target.click())
const button = (scope: ParentNode, label: string) => {
	const found = [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label)
	if (!found) throw new Error(`No "${label}" button`)
	return found
}
const buttons = (scope: ParentNode) => [...scope.querySelectorAll("button")].map((entry) => entry.textContent?.trim())

beforeEach(() => {
	;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
	// The sheet asks whether it is on a phone; jsdom has no media queries to answer.
	window.matchMedia ??= ((query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	})) as typeof window.matchMedia
	element = document.createElement("div")
	document.body.append(element)
	root = createRoot(element)
})
afterEach(async () => {
	await act(async () => root.unmount())
	element.remove()
	vi.restoreAllMocks()
})

describe("allowlistSize", () => {
	it("counts an address listed for every chain and again for one chain once", () => {
		expect(allowlistSize({ users: [], bySource: {} })).toBe(0)
		expect(allowlistSize({ users: [ALICE, BOB], bySource: { "EVM-8453": [CAROL] } })).toBe(3)
		expect(allowlistSize({ users: [ALICE], bySource: { "EVM-8453": [ALICE.toUpperCase().replace("0X", "0x")] } })).toBe(1)
	})
})

describe("Allowlist", () => {
	async function mount(allowlist: ConfigDto["allowlist"], onCleared = vi.fn().mockResolvedValue(undefined)) {
		await act(async () => root.render(<Allowlist allowlist={allowlist} onCleared={onCleared} />))
		return onCleared
	}
	const groups = () =>
		[...element.querySelectorAll(".allowlist-group")].map((group) => ({
			title: group.querySelector("h3")?.textContent,
			addresses: [...group.querySelectorAll("li")].map((row) => row.textContent),
		}))

	it("lists who is on it, by where their orders come from", async () => {
		await mount({ users: [ALICE, BOB], bySource: { "EVM-8453": [CAROL], "EVM-999999": [ALICE] } })

		expect(element.textContent).toContain("Simplex only fills orders placed by these addresses.")
		expect(groups()).toEqual([
			{ title: "Any network", addresses: [ALICE, BOB] },
			{ title: "Orders from Base", addresses: [CAROL] },
			// A chain the catalog does not know keeps its id.
			{ title: "Orders from EVM-999999", addresses: [ALICE] },
		])
	})

	it("says an empty allowlist fills no orders, and can still be cleared", async () => {
		await mount({ users: [], bySource: {} })

		expect(element.textContent).toContain("The allowlist is empty, so Simplex fills no orders at all.")
		expect(groups()).toEqual([])
		expect(buttons(element)).toEqual(["Clear allowlist"])
	})

	it("asks before it clears, and keeps the allowlist when told to", async () => {
		const del = vi.spyOn(api, "del")
		const onCleared = await mount({ users: [ALICE], bySource: {} })

		await click(button(element, "Clear allowlist"))
		expect(element.textContent).toContain("Clear the allowlist? Simplex will fill orders from everyone.")
		expect(buttons(element)).toEqual(["Keep it", "Clear allowlist"])
		expect(del).not.toHaveBeenCalled()

		await click(button(element, "Keep it"))
		expect(buttons(element)).toEqual(["Clear allowlist"])
		expect(groups()).toHaveLength(1)
		expect(del).not.toHaveBeenCalled()
		expect(onCleared).not.toHaveBeenCalled()
	})

	it("clears it once confirmed, and reloads the config", async () => {
		const del = vi.spyOn(api, "del").mockResolvedValue({ cleared: true, persisted: true })
		const onCleared = await mount({ users: [ALICE], bySource: {} })

		await click(button(element, "Clear allowlist"))
		await click(button(element, "Clear allowlist"))
		await flush()

		expect(del).toHaveBeenCalledTimes(1)
		expect(del).toHaveBeenCalledWith("/api/allowlist")
		expect(onCleared).toHaveBeenCalledTimes(1)
		expect(element.textContent).toBe("Allowlist cleared. Simplex now fills orders from everyone.")
		expect(buttons(element)).toEqual([])

		// The reloaded config has none, and what was done stays on show.
		await mount(undefined, onCleared)
		expect(element.textContent).toBe("Allowlist cleared. Simplex now fills orders from everyone.")
	})

	it("says so when the cleared allowlist could not be saved", async () => {
		vi.spyOn(api, "del").mockResolvedValue({ cleared: true, persisted: false })
		await mount({ users: [ALICE], bySource: {} })

		await click(button(element, "Clear allowlist"))
		await click(button(element, "Clear allowlist"))
		await flush()

		expect(element.textContent).toContain("Allowlist cleared. Simplex now fills orders from everyone.")
		expect(element.querySelector(".error")?.textContent).toContain(
			"Cleared for this run only: the config file could not be written",
		)
	})

	it("keeps the allowlist on show and says why when the request fails", async () => {
		vi.spyOn(api, "del").mockRejectedValue(new ApiError(503, "The solver is busy and did not answer in time."))
		const onCleared = await mount({ users: [ALICE], bySource: {} })

		await click(button(element, "Clear allowlist"))
		await click(button(element, "Clear allowlist"))
		await flush()

		expect(element.querySelector(".error")?.textContent).toBe("The solver is busy and did not answer in time.")
		expect(groups()).toEqual([{ title: "Any network", addresses: [ALICE] }])
		expect(element.textContent).not.toContain("Allowlist cleared")
		expect(onCleared).not.toHaveBeenCalled()
	})

	it("says there is none when it was cleared somewhere else", async () => {
		await mount(undefined)

		expect(element.textContent).toBe("No allowlist is set. Simplex fills orders from everyone.")
		expect(buttons(element)).toEqual([])
	})
})

describe("Operations", () => {
	const config = (allowlist?: ConfigDto["allowlist"]): ConfigDto => ({
		toml: "",
		logLevel: "info",
		vaultConfigured: false,
		vaults: [],
		sendTokens: {},
		knownVaults: {},
		allowlist,
	})
	const balances = { updatedAt: 1, status: "fresh", issues: [], chains: [] } as unknown as BalanceSnapshot
	const rows = () =>
		[...element.querySelectorAll(".operator-tool-row")].map((row) => ({
			title: row.querySelector("strong")?.textContent,
			meta: row.querySelector("em")?.textContent,
		}))

	async function mount(current: () => ConfigDto) {
		vi.spyOn(api, "get").mockImplementation(async () => current())
		await act(async () =>
			root.render(<Operations chains={[8453]} balances={balances} onBalancesChanged={() => {}} />),
		)
		await flush()
	}

	it("does not list the allowlist when the config sets none", async () => {
		await mount(() => config())

		expect(rows().map((row) => row.title)).toEqual(["Chains & endpoints", "Remote access"])
	})

	it("lists an allowlist in force with how many addresses it names", async () => {
		await mount(() => config({ users: [ALICE, BOB], bySource: { "EVM-8453": [CAROL] } }))

		expect(rows()[2]).toEqual({ title: "Order allowlist", meta: "3 addresses" })
	})

	it("says an empty allowlist fills no orders", async () => {
		await mount(() => config({ users: [], bySource: {} }))

		expect(rows()[2]).toEqual({ title: "Order allowlist", meta: "Fills no orders" })
	})

	it("drops the allowlist from the list once it has been cleared", async () => {
		let current = config({ users: [ALICE], bySource: {} })
		vi.spyOn(api, "del").mockImplementation(async () => {
			current = config()
			return { cleared: true, persisted: true }
		})
		await mount(() => current)
		expect(rows()[2]).toEqual({ title: "Order allowlist", meta: "1 address" })

		await click(element.querySelectorAll<HTMLElement>(".operator-tool-row")[2])
		const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!
		expect(sheet.textContent).toContain(ALICE)
		await click(button(sheet, "Clear allowlist"))
		await click(button(sheet, "Clear allowlist"))
		await flush()

		expect(sheet.textContent).toContain("Allowlist cleared. Simplex now fills orders from everyone.")
		expect(rows().map((row) => row.title)).toEqual(["Chains & endpoints", "Remote access"])
	})
})
