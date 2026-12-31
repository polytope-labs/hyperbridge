import { describe, it, expect } from "vitest"
import { parse } from "toml"
import { readFileSync } from "fs"
import { resolve } from "path"
import {
	assertConfirmationCoverage,
	validateConfig,
	type FillerConfigFile,
	type FillerTomlConfig,
} from "@/config/filler-toml"
import { SignerType } from "@/services/wallet"

const minimalConfig = (): FillerTomlConfig => ({
	orderbook: { url: "https://orderbook.example/graphql" },
	simplex: {
		maxConcurrentOrders: 5,
		queue: { maxRechecks: 10, recheckDelayMs: 30000 },
		substratePrivateKey: "seed phrase here",
		hyperbridgeWsUrl: "wss://nexus.rpc.polytope.technology",
	},
	chains: [{ rpcUrls: ["https://eth-mainnet.g.alchemy.com/v2/key"] }],
})

describe("validateConfig", () => {
	it("accepts a minimal same-token pair config", () => {
		expect(() => validateConfig(minimalConfig())).not.toThrow()
	})

	it("accepts the example config shape parsed from TOML", () => {
		const example = readFileSync(resolve(__dirname, "../../../filler-config-example.toml"), "utf-8")
		const config = parse(example) as FillerConfigFile
		config.simplex.substratePrivateKey = "seed"
		config.simplex.hyperbridgeWsUrl = "wss://example"
		for (const chain of config.chains) {
			chain.rpcUrls = ["https://rpc.example"]
		}
		expect(() => validateConfig(config)).not.toThrow()
	})

	it("rejects the removed [[strategies]] key with a migration message", () => {
		const config = minimalConfig() as FillerTomlConfig & { strategies?: unknown }
		config.strategies = [{ type: "stable" }]
		expect(() => validateConfig(config)).toThrow(/\[\[strategies\]\] was removed/)
	})

	// `SimplexConfig` has no signer field: the signer is an argument to
	// `Simplex.start`, and the `[simplex.signer]` block belongs to the binary's
	// file format (`FillerConfigFile`). Neither its presence nor its absence is
	// this validator's business — boot rejects a missing signer instead.
	it("ignores a [simplex.signer] block parsed from a config file", () => {
		const config = minimalConfig() as FillerConfigFile
		config.simplex.signer = { type: SignerType.PrivateKey, key: "0xab" }
		expect(() => validateConfig(config)).not.toThrow()
	})

	// A solver without a Hyperbridge key bids on the orderbook alone.
	it("accepts a config without a substratePrivateKey or hyperbridgeWsUrl", () => {
		const config = minimalConfig()
		config.simplex.substratePrivateKey = undefined
		config.simplex.hyperbridgeWsUrl = undefined
		expect(() => validateConfig(config)).not.toThrow()
	})

	it("rejects a hyperbridgeWsUrl missing while a substratePrivateKey is set", () => {
		const config = minimalConfig()
		config.simplex.hyperbridgeWsUrl = ""
		expect(() => validateConfig(config)).toThrow(/hyperbridgeWsUrl is required when simplex.substratePrivateKey is set/)
	})

	it("loads an older config that still carries [[pairs]]", () => {
		const config = { ...minimalConfig(), pairs: [{ token0: "USDC", token1: "USDC" }] }
		expect(() => validateConfig(config)).not.toThrow()
	})

	it("rejects chains without rpcUrls and needs no bundlerUrl", () => {
		const noRpc = minimalConfig()
		noRpc.chains = [{ rpcUrls: [""] }]
		expect(() => validateConfig(noRpc)).toThrow(/rpcUrls/)

		const noBundler = minimalConfig()
		noBundler.chains = [{ rpcUrls: ["https://rpc.example"] }]
		expect(() => validateConfig(noBundler)).not.toThrow()

		// An older config still naming one loads; the value is not used.
		const legacy = minimalConfig()
		legacy.chains = [{ rpcUrls: ["https://rpc.example"], bundlerUrl: "https://bundler.example" }]
		expect(() => validateConfig(legacy)).not.toThrow()
	})

	it("rejects malformed confirmation policy keys and short point lists", () => {
		const badKey = minimalConfig()
		badKey.confirmationPolicies = { ethereum: { points: [{ amount: "1", value: 1 }, { amount: "2", value: 2 }] } }
		expect(() => validateConfig(badKey)).toThrow(/not a chain id/)

		const shortPoints = minimalConfig()
		shortPoints.confirmationPolicies = { "1": { points: [{ amount: "1", value: 1 }] } }
		expect(() => validateConfig(shortPoints)).toThrow(/at least 2 points/)
	})

	it("rejects invalid allowlist addresses", () => {
		const config = minimalConfig()
		config.allowlist = { users: ["not-an-address"] }
		expect(() => validateConfig(config)).toThrow(/invalid address/)
	})

	// The gate constructs the same policies boot does, so anything boot rejects
	// fails at config time — not first on `simplex run`.
	it("rejects fractional confirmation values at the gate, like boot does", () => {
		const config = minimalConfig()
		config.confirmationPolicies = {
			"1": {
				points: [
					{ amount: "1", value: 1.5 },
					{ amount: "100", value: 3 },
				],
			},
		}
		expect(() => validateConfig(config)).toThrow(/non-negative integer/)
	})

	it("gates confirmation coverage like boot: defaults cover mainnets, testnets need entries", () => {
		expect(() => assertConfirmationCoverage(undefined, [1, 137, 42161, 56, 8453, 130])).not.toThrow()
		expect(() => assertConfirmationCoverage(undefined, [11155111])).toThrow(/No confirmation policy/)
		expect(() =>
			assertConfirmationCoverage(
				{
					"11155111": {
						points: [
							{ amount: "100", value: 1 },
							{ amount: "10000", value: 2 },
						],
					},
				},
				[11155111],
			),
		).not.toThrow()
	})

})

describe("validateConfig [simplex.overfillProtection]", () => {
	// Removed, but ignored rather than refused: `simplex init` wrote the section
	// uncommented, and rejecting it would crash-loop those deployments. Boot warns.
	it("accepts the removed section in any form, including an empty table", () => {
		for (const overfillProtection of [{}, { maxOverfillBps: 500 }, { maxConsecutiveClamps: 3 }]) {
			const config = minimalConfig()
			config.simplex.overfillProtection = overfillProtection
			expect(() => validateConfig(config)).not.toThrow()
		}
	})

	it("accepts a config without it, or with it undefined", () => {
		expect(() => validateConfig(minimalConfig())).not.toThrow()
		const config = minimalConfig()
		config.simplex.overfillProtection = undefined
		expect(() => validateConfig(config)).not.toThrow()
	})

	it("accepts a TOML file that still carries the section", () => {
		// The same parse every entry point (`simplex run`, `simplex init`, the desktop) reads the file with.
		const example = readFileSync(resolve(__dirname, "../../../filler-config-example.toml"), "utf-8")
		const config = parse(`${example}\n[simplex.overfillProtection]\nmaxOverfillBps = 500\n`) as FillerConfigFile
		config.simplex.substratePrivateKey = "seed"
		config.simplex.hyperbridgeWsUrl = "wss://example"
		for (const chain of config.chains) chain.rpcUrls = ["https://rpc.example"]
		expect(() => validateConfig(config)).not.toThrow()
	})
})

describe("validateConfig [rebalancing]", () => {
	const withRebalancing = (triggerPercentage: number, base = "12000"): FillerTomlConfig => ({
		...minimalConfig(),
		rebalancing: { triggerPercentage, baseBalances: { USDC: { "8453": base } } },
	})

	it.each([0, 1, -0.1, Number.NaN])("rejects a triggerPercentage of %s", (trigger) => {
		expect(() => validateConfig(withRebalancing(trigger))).toThrow(/triggerPercentage must be a number between 0 and 1/)
	})

	it("accepts a quoted triggerPercentage that parses to a number in range", () => {
		// A TOML `triggerPercentage = "0.5"` parses as a string, which the rebalancer coerces.
		expect(() => validateConfig(withRebalancing("0.5" as unknown as number))).not.toThrow()
	})

	it.each(["abc", "0", "1", "", "-0.5", "Infinity"])("rejects a quoted triggerPercentage of %j", (trigger) => {
		expect(() => validateConfig(withRebalancing(trigger as unknown as number))).toThrow(
			`rebalancing.triggerPercentage must be a number between 0 and 1 (exclusive); got the string ${JSON.stringify(trigger)}`,
		)
	})

	it("accepts a triggerPercentage strictly between 0 and 1", () => {
		expect(() => validateConfig(withRebalancing(0.5))).not.toThrow()
	})

	it.each(["-5", "abc", "Infinity"])("rejects a base balance of %s", (base) => {
		expect(() => validateConfig(withRebalancing(0.5, base))).toThrow(/baseBalances\.USDC for chain 8453/)
	})

	it.each(["0", 0 as unknown as string])("accepts a base balance of %s: finite and not negative", (base) => {
		expect(() => validateConfig(withRebalancing(0.5, base))).not.toThrow()
	})

	it("accepts base balances with no triggerPercentage, because rebalancing is then switched off", () => {
		// Boot starts the rebalancer only when a trigger is set, so these configs run today.
		const config = withRebalancing(0.5, "0")
		config.rebalancing = { baseBalances: { USDC: { "8453": "-5", "1": "abc" } } } as unknown as FillerTomlConfig["rebalancing"]
		expect(() => validateConfig(config)).not.toThrow()
	})
})

describe("validateConfig [orderbook]", () => {
	const withOrderbook = (orderbook: FillerTomlConfig["orderbook"]): FillerTomlConfig => ({
		...minimalConfig(),
		orderbook,
	})

	it("accepts a config with no orderbook section, which boot defaults per network", () => {
		const { orderbook: _dropped, ...noOrderbook } = minimalConfig()
		expect(() => validateConfig(noOrderbook as FillerTomlConfig)).not.toThrow()
	})

	it("accepts a section that leaves the url out", () => {
		expect(() => validateConfig(withOrderbook({ defaultTtlSecs: 1800 }))).not.toThrow()
	})

	it("accepts a well-formed block", () => {
		expect(() =>
			validateConfig(
				withOrderbook({
					url: "https://orderbook.example/graphql",
					defaultTtlSecs: 1800,
					reconcileIntervalSecs: 300,
					requestTimeoutMs: 10000,
				}),
			),
		).not.toThrow()
	})

	it("refuses an empty or non-string url, rather than reading it as the default", () => {
		expect(() => validateConfig(withOrderbook({ url: "" }))).toThrow(/orderbook.url is empty/)
		expect(() => validateConfig(withOrderbook({ url: 123 as unknown as string }))).toThrow(
			/orderbook.url must be a string/,
		)
		expect(() => validateConfig(withOrderbook({ url: null as unknown as string }))).toThrow(
			/orderbook.url must be a string/,
		)
	})

	it("refuses a ttl below the orderbook's own floor", () => {
		expect(() => validateConfig(withOrderbook({ url: "https://example", defaultTtlSecs: 60 }))).toThrow(
			/defaultTtlSecs must be an integer >= 900/,
		)
	})

	it("refuses a quoted delegateHeartbeats, which would leave delegation on", () => {
		const orderbook = { url: "https://example", delegateHeartbeats: "false" as unknown as boolean }
		expect(() => validateConfig(withOrderbook(orderbook))).toThrow(
			/delegateHeartbeats must be true or false; got the string "false"/,
		)
	})
})

describe("validateConfig [simplex.tunnel]", () => {
	const withTunnel = (tunnel: FillerTomlConfig["simplex"]["tunnel"]): FillerTomlConfig => {
		const config = minimalConfig()
		config.simplex.tunnel = tunnel
		return config
	}

	it("accepts enabled as true or false, or left out", () => {
		for (const tunnel of [undefined, {}, { enabled: true }, { enabled: false }, { relay: "relay.example:443" }]) {
			expect(() => validateConfig(withTunnel(tunnel)), JSON.stringify(tunnel)).not.toThrow()
		}
	})

	it("refuses an enabled that is not true or false, which would leave remote access off", () => {
		expect(() => validateConfig(withTunnel({ enabled: "true" as unknown as boolean }))).toThrow(
			/simplex.tunnel.enabled must be true or false; got the string "true"/,
		)
		expect(() => validateConfig(withTunnel({ enabled: "false" as unknown as boolean }))).toThrow(
			/simplex.tunnel.enabled must be true or false; got the string "false"/,
		)
		expect(() => validateConfig(withTunnel({ enabled: 1 as unknown as boolean }))).toThrow(
			/simplex.tunnel.enabled must be true or false; got 1/,
		)
	})

	it("refuses a tunnel that is not a table, which would leave remote access to its default", () => {
		// `tunnel = false` under [simplex] is a value where the [simplex.tunnel]
		// table belongs. Nothing is set in it, so the desktop app would turn remote
		// access on, and under the CLI `tunnel = true` would leave it off.
		for (const line of ["tunnel = false", "tunnel = true"]) {
			const config = minimalConfig()
			Object.assign(config.simplex, parse(line))
			expect(() => validateConfig(config), line).toThrow(/simplex.tunnel must be a table, .*; got boolean/)
		}
		expect(() => validateConfig(withTunnel("off" as never))).toThrow(
			/simplex.tunnel must be a table, .*; got the string "off"/,
		)
		expect(() => validateConfig(withTunnel(0 as never))).toThrow(/simplex.tunnel must be a table, .*; got 0/)
		// [[simplex.tunnel]], with one bracket too many, is a list of tables.
		expect(() => validateConfig(withTunnel([{ enabled: true }] as never))).toThrow(
			/simplex.tunnel must be a table, .*; got an array/,
		)
		// A table written on one line is still a table.
		const inline = minimalConfig()
		Object.assign(inline.simplex, parse("tunnel = { enabled = false }"))
		expect(() => validateConfig(inline)).not.toThrow()
	})
})
