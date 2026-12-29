import { EventEmitter } from "node:events"
import { formatUnits } from "viem"
import type { IntentsCoprocessor } from "@hyperbridge/sdk"
import { nativeTokenSymbol } from "@/cli/init/chains"
import { LIMIT_ORDER_FEE_RESERVE_TOKENS } from "@/config/defaults"
import { ERC20_ABI } from "@/config/abis/ERC20"
import type { VaultBalancePosition } from "@/funding/types"
import type { ChainClientManager } from "./ChainClientManager"
import type { FillerConfigService } from "./FillerConfigService"
import { moduleLogger, type Logger } from "./Logger"
import { readChainFunding } from "./read-chain-funding"
import type { ChainFunding } from "./chain-funding"
import type { NativeSetupNeed } from "./native-setup"
import { deriveSubstrateKeyPair } from "./substrate-key"

export interface ChainBalanceRow {
	chainId: number
	native?: { symbol: string; amount: number }
	usdc?: number
	usdt?: number
	exotics?: Array<{ symbol: string; amount: number }>
	/** Canonical token balances, including funds held in configured ERC-4626 vaults. */
	assets: AssetBalanceRow[]
	/** Set when the paymaster cannot sponsor this chain until the wallet holds some native gas. */
	nativeSetup?: NativeSetupNeed
	/** Whether the wallet can fill here, and whether fills are enabled. Absent when it could not be read. */
	funding?: ChainFunding
}

export type AssetBalanceStatus = "fresh" | "partial" | "unavailable"

export interface VaultBalanceRow {
	address: string
	position: number
	available: number
	/** False while the vault reports `maxDeposit(solver) == 0`; sweeps into it are idle until it reopens. */
	acceptsDeposits: boolean
}

export interface AssetBalanceRow {
	address: string
	symbol: string
	/** Direct underlying balance held by the solver account. Null when its RPC read failed. */
	wallet: number | null
	/** Configured wallet floor that must remain liquid. */
	walletReserve: number
	/** Total solver-owned underlying represented by vault shares. */
	vaultPosition: number
	/** Vault assets that can be withdrawn now: the vault's `maxWithdraw(solver)`. */
	vaultAvailable: number
	/** Wallet plus vault position. Null when any required source was unavailable. */
	total: number | null
	/** Spendable wallet above reserve plus currently withdrawable vault assets. */
	available: number | null
	/**
	 * Set on the chain's fee token: what a limit order paying it out must leave unpromised, for the
	 * fill's dispatch fee. Not taken off `available`, which the fill itself can spend.
	 */
	limitOrderFeeReserve?: number
	vaults: VaultBalanceRow[]
	status: AssetBalanceStatus
}

export type BalanceIssueSource = "chain" | "native" | "token" | "vault"

export interface BalanceIssue {
	chainId?: number
	source: BalanceIssueSource
	asset?: string
	message: string
}

export type BalanceSnapshotStatus = "loading" | "fresh" | "partial" | "unavailable"

export interface HyperbridgeBalance {
	address: string
	free: number
	reserved: number
}

export interface BalanceSnapshot {
	/** null until the first refresh attempt completes. */
	updatedAt: number | null
	status: BalanceSnapshotStatus
	chains: ChainBalanceRow[]
	issues: BalanceIssue[]
	hyperbridge?: HyperbridgeBalance
}

/** Narrow read-only seam implemented by the vault funding planner. */
export interface VaultBalanceSource {
	getBalanceSnapshot(chain?: string): Promise<VaultBalancePosition[]>
}

export interface BalanceProviderOptions {
	chainClientManager: ChainClientManager
	configService: FillerConfigService
	fillerAddress: string
	/**
	 * Token addresses to read beyond USDC and USDT, by state machine id: every token of the
	 * orderbook's books. Asked on each refresh, so a book the orderbook adds is picked up
	 * without a restart.
	 */
	tokens: () => Promise<Record<string, string[]>>
	/**
	 * The filler's Hyperbridge connection, reused rather than dialled again. A second socket to the
	 * same node doubles the reconnect traffic during an outage for a balance read that is only
	 * needed once a minute.
	 */
	hyperbridge?: Promise<IntentsCoprocessor>
	substratePrivateKey?: string
	refreshIntervalMs?: number
	vaultBalances?: VaultBalanceSource
	/** The fee token of a chain's host, which marks the asset a limit order holds some of back. */
	feeToken?: (chain: string) => Promise<string>
}

/**
 * Periodically collects wallet balances (native, USDC, USDT and the other tokens
 * of the orderbook's books per chain, plus the BRIDGE balance of the substrate
 * account) into a plain snapshot,
 * consumed by the UI JSON API and `wallet.balances()`.
 */
export class BalanceProvider extends EventEmitter {
	private snapshot: BalanceSnapshot = { updatedAt: null, status: "loading", chains: [], issues: [] }
	/** The read in progress and the one waiting behind it; see {@link refresh}. */
	private reading?: Promise<BalanceSnapshot>
	private queued?: Promise<BalanceSnapshot>
	private stopped = false
	private refreshInterval?: NodeJS.Timeout
	private hyperbridgeInterval?: NodeJS.Timeout
	private logger: Logger
	private options: BalanceProviderOptions
	private intervalMs: number

	constructor(options: BalanceProviderOptions) {
		super()
		this.logger = moduleLogger(options.configService.loggers, "balances")
		this.options = options
		this.intervalMs = options.refreshIntervalMs ?? 60_000
	}

	async start(): Promise<void> {
		this.stopped = false
		await this.refresh()
		if (this.stopped) return
		this.refreshInterval = setInterval(() => void this.refresh(), this.intervalMs)

		if (this.options.hyperbridge && this.options.substratePrivateKey) {
			this.trackHyperbridgeBalance().catch((err) => {
				this.logger.warn({ err }, "Failed to start Hyperbridge balance tracking")
			})
		}
	}

	stop(): void {
		this.stopped = true
		if (this.refreshInterval) clearInterval(this.refreshInterval)
		if (this.hyperbridgeInterval) clearInterval(this.hyperbridgeInterval)
		// The Hyperbridge connection belongs to the filler; it is not ours to close.
	}

	getSnapshot(): BalanceSnapshot {
		return this.snapshot
	}

	/**
	 * Re-reads every chain and resolves with the new snapshot.
	 *
	 * One read runs at a time, however many callers ask. A caller that arrives while
	 * one is running waits for a single read queued behind it, shared with everyone
	 * else who arrived meanwhile. It is not handed the running read, which may have
	 * looked at a chain before the deposit or delegation the caller is waiting for
	 * landed. A burst of refresh requests therefore costs two reads at most.
	 */
	refresh(): Promise<BalanceSnapshot> {
		if (!this.reading) return this.beginRead()
		// The queued read follows the running one whether that one succeeds or fails.
		this.queued ??= this.reading.then(
			() => this.beginRead(),
			() => this.beginRead(),
		)
		return this.queued
	}

	private beginRead(): Promise<BalanceSnapshot> {
		this.queued = undefined
		const read = this.readChains()
		this.reading = read
		const settled = () => {
			// A read queued behind this one takes the slot over when it starts.
			if (!this.queued) this.reading = undefined
		}
		read.then(settled, settled)
		return read
	}

	private async readChains(): Promise<BalanceSnapshot> {
		const chainIds = this.options.configService.getConfiguredChainIds()
		const issues: BalanceIssue[] = []
		const vaultPositionsByChain = new Map<number, VaultBalancePosition[]>()
		const unavailableVaultChains = new Set<number>()

		if (this.options.vaultBalances) {
			await Promise.all(
				chainIds.map(async (chainId) => {
					try {
						const positions = await this.options.vaultBalances!.getBalanceSnapshot(`EVM-${chainId}`)
						vaultPositionsByChain.set(chainId, positions)
					} catch (err) {
						unavailableVaultChains.add(chainId)
						issues.push({ chainId, source: "vault", message: errorMessage(err) })
						this.logger.trace({ err, chainId }, "Failed to refresh vault balances")
					}
				}),
			)
		}

		// USDC and USDT are read without the orderbook, so a failed books read only drops the rest.
		let tokens: Record<string, string[]> = {}
		try {
			tokens = await this.options.tokens()
		} catch (err) {
			this.logger.trace({ err }, "Could not read the orderbook's books; reading USDC and USDT balances only")
		}

		const fxExoticByChain = new Map<number, string[]>()
		for (const [chainKey, addrs] of Object.entries(tokens)) {
			const id = Number.parseInt(chainKey.replace("EVM-", ""), 10)
			if (!isNaN(id)) fxExoticByChain.set(id, addrs)
		}

		const results = await Promise.all(
			chainIds.map(async (chainId) => {
				try {
					return await this.collectChain(
						chainId,
						fxExoticByChain,
						vaultPositionsByChain.get(chainId) ?? [],
						!unavailableVaultChains.has(chainId),
					)
				} catch (err) {
					return {
						row: { chainId, assets: [] },
						issues: [{ chainId, source: "chain" as const, message: errorMessage(err) }],
					}
				}
			}),
		)
		const rows = results.map((result) => result.row)
		issues.push(...results.flatMap((result) => result.issues))
		const hasData =
			Array.from(vaultPositionsByChain.values()).some((positions) => positions.length > 0) ||
			rows.some((row) => row.native !== undefined || row.assets.some((asset) => asset.wallet !== null))

		this.snapshot = {
			updatedAt: Date.now(),
			status: issues.length === 0 ? "fresh" : hasData ? "partial" : "unavailable",
			chains: rows,
			issues,
			hyperbridge: this.snapshot.hyperbridge,
		}
		this.emit("snapshot", this.snapshot)
		this.logger.debug({ chains: chainIds.length }, "Balances refreshed")
		return this.snapshot
	}

	private async collectChain(
		chainId: number,
		fxExoticByChain: Map<number, string[]>,
		vaultPositions: VaultBalancePosition[],
		vaultDataAvailable: boolean,
	): Promise<{ row: ChainBalanceRow; issues: BalanceIssue[] }> {
		const chain = `EVM-${chainId}`
		const client = this.options.chainClientManager.getPublicClient(chain)
		const fillerAddr = this.options.fillerAddress as `0x${string}`
		const row: ChainBalanceRow = { chainId, assets: [] }
		const issues: BalanceIssue[] = []

		try {
			const native = await client.getBalance({ address: fillerAddr })
			const symbol = nativeTokenSymbol(chainId)
			row.native = { symbol, amount: Number.parseFloat(formatUnits(native, 18)) }
			// Best-effort: a failed check only means no fill status this round, not a missing balance.
			const funding = await readChainFunding(client, this.options.configService, fillerAddr, chain, native).catch(
				(err) => {
					this.logger.debug({ err, chainId }, "Could not read whether the chain can fill")
					return null
				},
			)
			if (funding) row.funding = funding
			if (funding?.nativeSetup) row.nativeSetup = funding.nativeSetup
		} catch (err) {
			issues.push({ chainId, source: "native", message: errorMessage(err) })
		}

		// Best-effort, like the fill status: without it the row only lacks its limit order reserve.
		const feeToken = await this.options
			.feeToken?.(chain)
			.then((address) => address.toLowerCase())
			.catch((err) => {
				this.logger.debug({ err, chainId }, "Could not read the chain's fee token")
				return undefined
			})

		const definitions = new Map<string, TokenDefinition>()
		this.addConfiguredStable(definitions, chainId, "USDC", () => ({
			address: this.options.configService.getUsdcAsset(chain),
			decimals: this.options.configService.getUsdcDecimals(chain),
		}), issues)
		this.addConfiguredStable(definitions, chainId, "USDT", () => ({
			address: this.options.configService.getUsdtAsset(chain),
			decimals: this.options.configService.getUsdtDecimals(chain),
		}), issues)

		for (const fxAddr of new Set(fxExoticByChain.get(chainId) ?? [])) {
			if (!isConfiguredAddress(fxAddr)) {
				if (!isUnsetAddress(fxAddr)) {
					issues.push({ chainId, source: "token", asset: fxAddr, message: "Invalid token address" })
				}
				continue
			}
			if (definitions.has(fxAddr.toLowerCase())) continue

			let symbol = "EXOTIC"
			let decimals: number | null = null
			try {
				symbol = (await client.readContract({
					address: fxAddr as `0x${string}`,
					abi: ERC20_ABI,
					functionName: "symbol",
					args: [],
				})) as string
			} catch (err) {
				issues.push({ chainId, source: "token", asset: fxAddr, message: `Symbol read failed: ${errorMessage(err)}` })
			}
			try {
				decimals = (await client.readContract({
					address: fxAddr as `0x${string}`,
					abi: ERC20_ABI,
					functionName: "decimals",
					args: [],
				})) as number
			} catch (err) {
				issues.push({ chainId, source: "token", asset: fxAddr, message: `Decimals read failed: ${errorMessage(err)}` })
			}
			definitions.set(fxAddr.toLowerCase(), { address: fxAddr, symbol, decimals, kind: "exotic" })
		}

		for (const position of vaultPositions) {
			const key = position.asset.toLowerCase()
			const existing = definitions.get(key)
			if (existing) {
				if (existing.decimals === null) existing.decimals = position.decimals
				if (existing.symbol === "EXOTIC") existing.symbol = position.symbol
			} else {
				definitions.set(key, {
					address: position.asset,
					symbol: position.symbol,
					decimals: position.decimals,
					kind: "vault",
				})
			}
		}

		row.assets = await Promise.all(
			Array.from(definitions.values()).map(async (definition) => {
				let wallet: number | null = null
				if (definition.decimals !== null) {
					try {
						const balance = await client.readContract({
							address: definition.address as `0x${string}`,
							abi: ERC20_ABI,
							functionName: "balanceOf",
							args: [fillerAddr],
						})
						wallet = Number.parseFloat(formatUnits(balance as bigint, definition.decimals))
					} catch (err) {
						issues.push({
							chainId,
							source: "token",
							asset: definition.symbol,
							message: errorMessage(err),
						})
					}
				}

				const positions = vaultPositions.filter(
					(position) => position.asset.toLowerCase() === definition.address.toLowerCase(),
				)
				const walletReserve = sumFormatted(positions, "walletReserve")
				const vaultPosition = sumFormatted(positions, "positionAssets")
				const vaultAvailable = sumFormatted(positions, "availableAssets")
				const complete = wallet !== null && vaultDataAvailable
				const asset: AssetBalanceRow = {
					address: definition.address,
					symbol: definition.symbol,
					wallet,
					walletReserve,
					vaultPosition,
					vaultAvailable,
					total: wallet !== null && vaultDataAvailable ? wallet + vaultPosition : null,
					available:
						wallet !== null && vaultDataAvailable ? Math.max(wallet - walletReserve, 0) + vaultAvailable : null,
					...(definition.address.toLowerCase() === feeToken
						? { limitOrderFeeReserve: Number(LIMIT_ORDER_FEE_RESERVE_TOKENS) }
						: {}),
					vaults: positions.map((position) => ({
						address: position.vault,
						position: Number.parseFloat(formatUnits(position.positionAssets, position.decimals)),
						available: Number.parseFloat(formatUnits(position.availableAssets, position.decimals)),
						acceptsDeposits: position.acceptsDeposits,
					})),
					status: complete ? "fresh" : wallet !== null || positions.length > 0 ? "partial" : "unavailable",
				}

				if (definition.kind === "usdc" && wallet !== null) row.usdc = wallet
				if (definition.kind === "usdt" && wallet !== null) row.usdt = wallet
				if (definition.kind === "exotic" && wallet !== null) {
					;(row.exotics ??= []).push({ symbol: definition.symbol, amount: wallet })
				}
				return asset
			}),
		)

		return { row, issues }
	}

	private addConfiguredStable(
		definitions: Map<string, TokenDefinition>,
		chainId: number,
		symbol: "USDC" | "USDT",
		resolve: () => { address: string; decimals: number },
		issues: BalanceIssue[],
	): void {
		try {
			const { address, decimals } = resolve()
			if (isUnsetAddress(address)) return
			if (!isConfiguredAddress(address)) {
				issues.push({ chainId, source: "token", asset: symbol, message: "Invalid token address" })
				return
			}
			definitions.set(address.toLowerCase(), {
				address,
				symbol,
				decimals,
				kind: symbol.toLowerCase() as "usdc" | "usdt",
			})
		} catch (err) {
			issues.push({ chainId, source: "token", asset: symbol, message: errorMessage(err) })
		}
	}

	private hyperbridgeAccount?: { coprocessor: IntentsCoprocessor; address: string }

	/**
	 * Re-reads the filler's BRIDGE balance on Hyperbridge, outside the once-a-minute interval:
	 * a BRIDGE top-up calls it the moment its delivery lands, so the dashboard's reload shows
	 * the new balance. A failed read leaves the last snapshot in place. No-op while tracking
	 * is not initialized (no Hyperbridge key).
	 */
	async refreshHyperbridgeBalance(): Promise<void> {
		const hyperbridge = this.hyperbridgeAccount
		if (!hyperbridge) return
		try {
			// Queried over HTTP, so a websocket outage does not stall the balance read; a failed
			// request leaves the last snapshot in place and the next tick picks it up.
			const api = await hyperbridge.coprocessor.queryApi()
			const account = (await api.query.system.account(hyperbridge.address)) as any
			const decimals = (api.registry.chainDecimals as number[])[0] ?? 12

			const free = Number.parseFloat(formatUnits(BigInt(account.data.free.toString()), decimals))
			const reserved = Number.parseFloat(formatUnits(BigInt(account.data.reserved.toString()), decimals))

			this.snapshot = { ...this.snapshot, hyperbridge: { address: hyperbridge.address, free, reserved } }
		} catch (err) {
			this.logger.trace({ err }, "Failed to fetch Hyperbridge balance")
		}
	}

	private async trackHyperbridgeBalance(): Promise<void> {
		const coprocessor = await this.options.hyperbridge!
		const keypair = await deriveSubstrateKeyPair(this.options.substratePrivateKey!)
		const address = keypair.address
		this.hyperbridgeAccount = { coprocessor, address }

		await this.refreshHyperbridgeBalance()
		// stop() may have run while the awaits above were in flight; a timer
		// installed now would outlive the provider.
		if (this.stopped) return
		this.hyperbridgeInterval = setInterval(() => void this.refreshHyperbridgeBalance(), this.intervalMs)
		this.logger.info({ address }, "Hyperbridge balance tracking initialized")
	}
}

interface TokenDefinition {
	address: string
	symbol: string
	decimals: number | null
	kind: "usdc" | "usdt" | "exotic" | "vault"
}

function isUnsetAddress(address: string): boolean {
	return /^0x0*$/i.test(address)
}

function isConfiguredAddress(address: string): boolean {
	return /^0x[0-9a-f]{40}$/i.test(address) && !isUnsetAddress(address)
}

function sumFormatted(
	positions: VaultBalancePosition[],
	field: "walletReserve" | "positionAssets" | "availableAssets",
): number {
	return positions.reduce(
		(total, position) => total + Number.parseFloat(formatUnits(position[field], position.decimals)),
		0,
	)
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
