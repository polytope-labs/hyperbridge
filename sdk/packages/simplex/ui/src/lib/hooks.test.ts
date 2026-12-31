// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAction } from "./hooks"

type Action = ReturnType<typeof useAction>
let action: Action
let root: Root

function Harness() {
	action = useAction()
	return null
}

const works = async () => {}
const fails = (text: string) => async () => {
	throw new Error(text)
}

/** Runs one request to its end, and lets what it came to be drawn. */
const run = (...args: Parameters<Action["run"]>) => act(() => action.run(...args))

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
	root = createRoot(document.createElement("div"))
	await act(async () => root.render(createElement(Harness)))
})
afterEach(async () => {
	await act(async () => root.unmount())
	vi.unstubAllGlobals()
})

/** The two ways a run is one of the panel's own: by its key, and by the caller saying so. */
const BACKGROUND: [string, [key: string, background?: boolean]][] = [
	["keyed as a poll", ["poll"]],
	["marked as in the background", ["pair", true]],
]

describe("useAction", () => {
	it("shows what the operator's last action came to, in place of the one before", async () => {
		await run(works, "Saved")
		expect(action.message).toBe("Saved")

		await run(fails("refused"))
		expect(action.message).toBeUndefined()
		expect(action.error).toBe("refused")

		await run(works)
		expect(action.error).toBeUndefined()
	})

	it.each(BACKGROUND)("leaves the operator's result on show for a run %s", async (_which, how) => {
		await run(works, "Saved")
		await run(works, undefined, ...how)
		expect(action.message).toBe("Saved")
		await run(fails("offline"), undefined, ...how)
		expect(action.message).toBe("Saved")
		expect(action.error).toBe("offline")

		await run(fails("refused"))
		await run(fails("offline"), undefined, ...how)
		expect(action.error).toBe("refused")
		await run(works, undefined, ...how)
		expect(action.error).toBe("refused")
	})

	it.each(BACKGROUND)("clears a background run's error once a run %s succeeds", async (_which, how) => {
		await run(fails("offline"), undefined, "pair", true)
		expect(action.error).toBe("offline")
		await run(works, undefined, ...how)
		expect(action.error).toBeUndefined()
	})

	it("clears the last result for a run under the same key that is not in the background", async () => {
		await run(works, "Saved")
		await run(works, undefined, "pair")
		expect(action.message).toBeUndefined()
	})

	it("drops a run made while another under its key is out, and says the key is taken", async () => {
		let answer!: () => void
		const first = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)))
		const second = vi.fn(works)
		let done!: Promise<void>
		await act(async () => {
			done = action.run(first, undefined, "pair")
		})
		expect(action.isPending("pair")).toBe(true)

		await run(second, "Saved", "pair")
		expect(second).not.toHaveBeenCalled()
		expect(action.message).toBeUndefined()

		await act(async () => {
			answer()
			await done
		})
		expect(action.isPending("pair")).toBe(false)
	})
})
