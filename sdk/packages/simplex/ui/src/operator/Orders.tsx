import { useCallback, useEffect, useRef, useState } from "react"
import { INIT_CHAINS } from "@/cli/init/chains"
import { parseChainKey } from "@/config/interpolated-curve"
import externalLinks from "@/config/external-links.json"
import { api } from "../api"
import { Pager } from "../components/Pager"
import { ChainLogo } from "../components/ChainLogo"
import { CopyHash } from "../components/CopyHash"
import { ExternalLinkIcon } from "../components/InterfaceIcons"
import { TokenIcon } from "../components/TokenIcon"
import {
	describeReferrer,
	formatClockTime,
	formatDate,
	formatTokenAmount,
	shortAddress,
	sqliteUtcToMs,
} from "../lib/format"
import type { ActivityEventDto, BidDto, BidStatsDto, OrderHistoryDto, OrderLeg, OrderSummary } from "../types"
import { filledLeg } from "./ordersModel"

/** Where an order's full record lives; the same page the HyperFX app links to. */
const HYPERFX_ORDER_URL = `${externalLinks.hyperfxApp}/history/details/?id=`
const PAGE_SIZE = 20

const CHAIN_META = new Map(INIT_CHAINS.map((meta) => [meta.stateMachineId, meta]))

type OrderRow = OrderHistoryDto["orders"][number]

type Status = { label: string; tone: "" | "ok" | "warn" | "err"; detail?: string; detailKind?: "winner" }

/**
 * The order's outcome so far. Precedence, not recency: a detection row can be
 * written after the skip that followed it (its token lookups are async), so
 * the strongest event wins regardless of id order.
 */
function statusOf(events: ActivityEventDto[], bids: BidDto[]): Status {
	const find = (type: ActivityEventDto["type"]) => events.find((event) => event.type === type)
	// The amount columns say what the solver's fills moved; no volume or profit line here.
	if (find("filled")) return { label: "Filled", tone: "ok" }
	const lost = find("lost")
	// Losing an auction is a market outcome, not a fault: neutral badge, the winner as data.
	if (lost) {
		return {
			label: "Outbid",
			tone: "",
			detail: lost.reason ? `by ${shortAddress(lost.reason)}` : undefined,
			detailKind: "winner",
		}
	}
	if (find("bid")) {
		// Awaiting the on-chain outcome, unless the bid has since been pulled.
		const latest = bids[0]
		return latest?.retracted ? { label: "Bid retracted", tone: "" } : { label: "Bid placed", tone: "" }
	}
	const executed = find("executed")
	if (executed) {
		return executed.success
			? { label: "Executed", tone: "ok", detail: executed.strategy ? `via ${executed.strategy}` : undefined }
			: { label: "Failed", tone: "err", detail: executed.reason ?? undefined }
	}
	const skipped = find("skipped")
	if (skipped) return { label: "Skipped", tone: "warn", detail: skipped.reason ?? undefined }
	return { label: "Detected", tone: "" }
}

/** Hyperbridge's explorer for the network the filler bids on. */
function hyperbridgeExplorer(network: OrderHistoryDto["network"]): string {
	return externalLinks.hyperbridgeExplorers[network]
}

function ArrowIcon({ direction }: { direction: "up" | "down" }) {
	return (
		<svg
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			aria-hidden="true"
		>
			{direction === "up" ? (
				<path d="M8 13.5v-11M3.5 7 8 2.5 12.5 7" />
			) : (
				<path d="M8 2.5v11M3.5 9 8 13.5 12.5 9" />
			)}
		</svg>
	)
}

/** Time of a SQLite-style UTC timestamp for a tooltip, falling back to the raw value. */
function clockOf(at: string): string {
	const ms = sqliteUtcToMs(at)
	return Number.isNaN(ms) ? at : formatClockTime(ms)
}

/**
 * The order's latest bid as two explorer links: up for the bid extrinsic, down
 * for its retraction. Re-bids after a retraction replace earlier ones. A failed
 * bid has no extrinsic to link, so it shows as text with the error on hover. A
 * bid the orderbook holds that Hyperbridge did not take (no BRIDGE for the
 * deposit, or a refusal) has nothing to link either, and says where it is.
 */
function BidLinks(props: { bid: BidDto | undefined; explorer: string }) {
	const { bid, explorer } = props
	if (!bid) return <Empty />
	if (!bid.success) {
		if (bid.onOrderbook) {
			return (
				<span
					className="history-bids"
					title={bid.error ? `Posted to the orderbook; Hyperbridge: ${bid.error}` : "Posted to the orderbook only"}
				>
					<strong>Orderbook</strong>
				</span>
			)
		}
		return (
			<span className="history-bids" title={bid.error ?? undefined}>
				<strong>Failed</strong>
			</span>
		)
	}
	const retraction = bid.retracted && bid.retractExtrinsicHash ? bid.retractExtrinsicHash : null
	return (
		<span className="history-links history-bid-links">
			{bid.extrinsicHash ? (
				<a
					href={`${explorer}/#/extrinsics/${bid.extrinsicHash}`}
					data-kind="bid"
					target="_blank"
					rel="noreferrer"
					title={`Bid placed ${clockOf(bid.createdAt)} · ${shortAddress(bid.extrinsicHash, 8, 4)}`}
					aria-label="Bid extrinsic on the Hyperbridge explorer"
				>
					<ArrowIcon direction="up" />
				</a>
			) : (
				<span
					className="history-link-placeholder"
					title={`Bid placed ${clockOf(bid.createdAt)}`}
					aria-hidden="true"
				>
					<ArrowIcon direction="up" />
				</span>
			)}
			{retraction ? (
				<a
					href={`${explorer}/#/extrinsics/${retraction}`}
					data-kind="retraction"
					target="_blank"
					rel="noreferrer"
					title={`Retracted ${clockOf(bid.retractedAt ?? bid.createdAt)} · ${shortAddress(retraction, 8, 4)}`}
					aria-label="Retraction extrinsic on the Hyperbridge explorer"
				>
					<ArrowIcon direction="down" />
				</a>
			) : (
				<span className="history-link-placeholder" title="Not retracted" aria-hidden="true">
					<ArrowIcon direction="down" />
				</span>
			)}
		</span>
	)
}

function chainLabelFor(stateMachineId: string, chainLabels?: Record<string, string>): string {
	const chainId = parseChainKey(stateMachineId)
	if (chainId !== null && chainLabels?.[String(chainId)]) return chainLabels[String(chainId)]
	return CHAIN_META.get(stateMachineId)?.label ?? stateMachineId
}

function Empty() {
	return (
		<span className="history-referrer" data-empty="true">
			—
		</span>
	)
}

function LegCell(props: {
	leg: OrderLeg | undefined
	chain: string | undefined
	chainLabels?: Record<string, string>
}) {
	const { leg, chain, chainLabels } = props
	if (!leg || !chain) return <Empty />
	const label = chainLabelFor(chain, chainLabels)
	const symbol =
		leg.symbol ?? (leg.token === "0x0000000000000000000000000000000000000000" ? "native" : shortAddress(leg.token))
	return (
		<span
			className="history-leg"
			title={`${formatTokenAmount(leg.amount, leg.decimals, leg.decimals ?? 0)} ${symbol}`}
		>
			<span className="history-leg-icon" aria-hidden="true">
				<TokenIcon symbol={leg.symbol ?? ""} />
				<ChainLogo label={label} />
			</span>
			<span className="history-leg-copy">
				<strong>
					<span>{formatTokenAmount(leg.amount, leg.decimals)}</span>
					<span>{symbol}</span>
				</strong>
				<small>{label}</small>
			</span>
		</span>
	)
}

function OrderHistoryRow(props: { row: OrderRow; chainLabels?: Record<string, string>; explorer: string }) {
	const { row, chainLabels, explorer } = props
	const status = statusOf(row.events, row.bids)
	// The latest bid: re-bids after a retraction replace earlier ones.
	const bid: BidDto | undefined = row.bids[0]
	const summary: OrderSummary | null = row.events.find((event) => event.order)?.order ?? null
	const detectedAt = row.events.reduce((earliest, event) => Math.min(earliest, event.ts), Number.POSITIVE_INFINITY)

	return (
		<tr>
			<td data-label="Referrer" data-field="referrer">
				{summary?.referrer ? (
					<span className="history-referrer" title={summary.referrer}>
						{describeReferrer(summary.referrer)}
					</span>
				) : (
					<Empty />
				)}
			</td>
			<td data-label="Status" data-field="status">
				<span className="history-status">
					<span className={`badge ${status.tone}`}>{status.label}</span>
					{status.detail && (
						<small
							data-kind={status.detailKind}
							title={
								status.detailKind === "winner"
									? (row.events.find((event) => event.type === "lost")?.reason ?? status.detail)
									: status.detail
							}
						>
							{status.detail}
						</small>
					)}
					{/* Rows recorded before order summaries existed: keep the id visible. */}
					{!summary && <small title={row.orderId}>order {shortAddress(row.orderId, 8, 4)}</small>}
				</span>
			</td>
			<td data-label="Amount in" data-field="amount-in">
				<LegCell
					leg={filledLeg(summary?.inputs[0], row.filled?.in)}
					chain={summary?.source}
					chainLabels={chainLabels}
				/>
			</td>
			<td data-label="Amount out" data-field="amount-out">
				<LegCell
					leg={filledLeg(summary?.outputs[0], row.filled?.out)}
					chain={summary?.destination}
					chainLabels={chainLabels}
				/>
			</td>
			<td data-label="Bids" data-field="bids">
				<BidLinks bid={bid} explorer={explorer} />
			</td>
			<td data-label="User" data-field="user">
				{summary ? (
					<span className="history-user">
						<CopyHash value={summary.user} copyLabel="Copy user address">
							{shortAddress(summary.user)}
						</CopyHash>
					</span>
				) : (
					<Empty />
				)}
			</td>
			<td data-label="Placed" data-field="placed">
				<span className="history-time">
					<strong>{formatClockTime(detectedAt)}</strong>
					<small>{formatDate(detectedAt)}</small>
				</span>
			</td>
			<td data-label="Order" data-field="links">
				<span className="history-links">
					<a
						href={`${HYPERFX_ORDER_URL}${row.orderId}`}
						target="_blank"
						rel="noreferrer"
						title="Open order on HyperFX"
						aria-label="Open order on HyperFX"
					>
						<ExternalLinkIcon aria-hidden="true" />
						<span className="history-link-label">View order</span>
					</a>
				</span>
			</td>
		</tr>
	)
}

export function Orders(props: { chainLabels?: Record<string, string> }) {
	const [page, setPage] = useState(1)
	const [history, setHistory] = useState<OrderHistoryDto>()
	const [stats, setStats] = useState<BidStatsDto | null>(null)
	const [live, setLive] = useState(false)
	const [error, setError] = useState<string>()
	const refreshTimer = useRef<number | undefined>(undefined)

	const load = useCallback(async (target: number) => {
		try {
			const [feed, bidFeed] = await Promise.all([
				api.get<OrderHistoryDto>(`/api/activity/history?page=${target}&pageSize=${PAGE_SIZE}`),
				api.get<{ stats: BidStatsDto | null }>("/api/activity/bids?limit=1"),
			])
			setHistory(feed)
			setStats(bidFeed.stats)
			setError(undefined)
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
		}
	}, [])

	useEffect(() => {
		void load(page)
	}, [load, page])

	// Live tail: any new row re-reads the page being viewed, coalescing bursts
	// (a detection is followed within a second by its skip or fill).
	useEffect(() => {
		const source = new EventSource("/api/events")
		source.onopen = () => {
			setLive(true)
			// The daemon does not replay events written while this stream was down.
			// Re-read the current page when Chromium reconnects so a restarted solver
			// cannot leave a live badge over stale activity until the next fill.
			void load(page)
		}
		source.onerror = () => setLive(false)
		source.onmessage = () => {
			window.clearTimeout(refreshTimer.current)
			refreshTimer.current = window.setTimeout(() => void load(page), 400)
		}
		return () => {
			source.close()
			window.clearTimeout(refreshTimer.current)
		}
	}, [load, page])

	const orders = history?.orders ?? []
	const other = history?.other ?? []

	return (
		<div className="operator-page-content">
			{stats ? (
				<section className="operator-metrics" aria-label="Bid summary">
					<div>
						<span>Total bids</span>
						<strong>{stats.total}</strong>
					</div>
					<div>
						<span>Successful</span>
						<strong>{stats.successful}</strong>
					</div>
					<div>
						<span>Failed</span>
						<strong>{stats.failed}</strong>
					</div>
					<div>
						<span>Retracted</span>
						<strong>{stats.retracted}</strong>
					</div>
				</section>
			) : null}
			<section className="operator-section">
				<div className="operator-section-heading">
					<div>
						<span className="eyebrow">Orders</span>
						<h2>Order history</h2>
					</div>
					<span className="row" style={{ gap: "0.5rem" }}>
						{stats?.pendingRetraction ? (
							<span className="badge warn">{stats.pendingRetraction} retractions pending</span>
						) : null}
						<span className={`badge ${live ? "ok" : "warn"}`}>{live ? "live" : "reconnecting…"}</span>
					</span>
				</div>
				{history && orders.length === 0 && (
					<p className="operator-empty">
						{history.total === 0
							? "No orders yet. Rows appear as orders are detected."
							: "No orders on this page."}
					</p>
				)}
				{orders.length > 0 && (
					<div className="history-table-scroll">
						<table className="history-table">
							<thead>
								<tr>
									<th>Referrer</th>
									<th>Status</th>
									<th>Amount in</th>
									<th>Amount out</th>
									<th>Bids</th>
									<th>User</th>
									<th>Placed</th>
									<th aria-label="Links" />
								</tr>
							</thead>
							<tbody>
								{orders.map((row) => (
									<OrderHistoryRow
										key={row.orderId}
										row={row}
										chainLabels={props.chainLabels}
										explorer={hyperbridgeExplorer(history?.network ?? "mainnet")}
									/>
								))}
							</tbody>
						</table>
					</div>
				)}
				{history && history.total > 0 && (
					<Pager
						page={history.page}
						pageSize={history.pageSize}
						total={history.total}
						noun="orders"
						onPage={setPage}
					/>
				)}
				{page === 1 && other.length > 0 && (
					<div className="history-misc" aria-label="Other events">
						<ul>
							{other.map((event) => (
								<li key={event.id}>
									<span className={`badge ${event.success === false ? "err" : ""}`}>
										{event.type}
									</span>
									<span>{event.reason ?? (event.success ? "ok" : "")}</span>
									<span>{formatClockTime(event.ts)}</span>
								</li>
							))}
						</ul>
					</div>
				)}
			</section>
			{error && <p className="error">{error}</p>}
		</div>
	)
}
