import type { ActivityEvent, FillLeg, LimitOrderFillRecord, OrderLeg } from "@/data/types"
import type { LedgerLeg } from "./dto"

/** What a fill moved: what came into the wallet and what left it. */
export interface FillLedgerLegs {
	in: LedgerLeg | null
	out: LedgerLeg | null
}

/** Limit orders keep their amounts at 1e18, whatever the token. */
const SETTLED_DECIMALS = 18

/**
 * What each `filled` event moved, by event id, with one entry per settlement or per leg. An
 * event has no entry when it kept nothing of its own to say.
 *
 * A fill's amounts are its own, which are less than its order's when it settled part of the
 * order. They come from the first of these that the fill has:
 *
 * 1. Its settlements against limit orders (`settled`): what the gateway charged the order and
 *    the escrow it released. This is what left the wallet and what came in.
 * 2. Its log (`event.fill`): the escrow released, and what the order was credited with. The
 *    credit is less than what was paid when the bid was above the order's rate, so it stands in
 *    only for a fill that is not settled, or not yet.
 */
export function fillLedger(
	events: readonly ActivityEvent[],
	settled: readonly LimitOrderFillRecord[],
): Map<number, FillLedgerLegs[]> {
	// A settlement belongs to the fill whose log it was read from. Several fills of one order in
	// one transaction pair up with their settlements in the order both happened.
	const byFill = new Map<string, LimitOrderFillRecord[]>()
	for (const record of settled) {
		// One from before what a fill took in was kept says only half of what moved.
		if (record.transactionHash === null || record.amountIn === null) continue
		const key = fillKey(record.commitment, record.transactionHash)
		byFill.set(key, [...(byFill.get(key) ?? []), record])
	}
	for (const records of byFill.values()) {
		records.sort((a, b) => (a.logIndex ?? a.id) - (b.logIndex ?? b.id) || a.id - b.id)
	}

	const ledger = new Map<number, FillLedgerLegs[]>()
	const sameFill = new Map<string, ActivityEvent[]>()
	for (const event of [...events].sort((a, b) => a.id - b.id)) {
		const key = event.orderId && event.txHash ? fillKey(event.orderId, event.txHash) : null
		if (key && byFill.has(key)) sameFill.set(key, [...(sameFill.get(key) ?? []), event])
		else if (event.fill) ledger.set(event.id, loggedLegs(event))
	}
	for (const [key, fills] of sameFill) {
		const records = byFill.get(key) ?? []
		for (const [position, event] of fills.entries()) {
			// The last fill takes what is left, so no settlement goes unshown.
			const own = position === fills.length - 1 ? records.slice(position) : records.slice(position, position + 1)
			if (own.length > 0) ledger.set(event.id, own.map(settledLegs))
			else if (event.fill) ledger.set(event.id, loggedLegs(event))
		}
	}
	return ledger
}

/**
 * The first leg of the event's order, the whole order: all there is to show for a fill from
 * before any of its own amounts were kept.
 */
export function orderLegs(event: ActivityEvent): FillLedgerLegs {
	return { in: orderLeg(event.order?.inputs[0]), out: orderLeg(event.order?.outputs[0]) }
}

/**
 * What an order's `filled` events moved in all: its first token in and its first token out,
 * summed. Null when it has no such event, or when one of them kept no amounts of its own, since
 * what the order's fills came to is then not known.
 */
export function filledTotal(
	events: readonly ActivityEvent[],
	settled: readonly LimitOrderFillRecord[],
): FillLedgerLegs | null {
	// Oldest first, whatever order they came in, so the same fill names the tokens every time.
	const fills = events
		.filter((event) => event.type === "filled" && event.txHash !== null && event.chainId !== null)
		.sort((a, b) => a.id - b.id)
	if (fills.length === 0) return null
	const ledger = fillLedger(fills, settled)
	const legs: FillLedgerLegs[] = []
	for (const event of fills) {
		const own = ledger.get(event.id)
		if (!own) return null
		legs.push(...own)
	}
	if (legs.length === 0) return null
	return { in: sum(legs.map((leg) => leg.in)), out: sum(legs.map((leg) => leg.out)) }
}

/** The legs of the first one's token, added up at the finer of their precisions. */
function sum(legs: Array<LedgerLeg | null>): LedgerLeg | null {
	const [first, ...rest] = legs.filter((leg): leg is LedgerLeg => leg !== null)
	if (!first) return null
	let total = first
	for (const leg of rest) {
		if (leg.symbol.toLowerCase() !== total.symbol.toLowerCase()) continue
		if (leg.decimals === null || total.decimals === null) continue
		try {
			const decimals = Math.max(leg.decimals, total.decimals)
			const scaled = (part: LedgerLeg) => BigInt(part.amount) * 10n ** BigInt(decimals - (part.decimals ?? decimals))
			total = { ...total, decimals, amount: (scaled(total) + scaled(leg)).toString() }
		} catch {
			// An amount that is not a whole number of units cannot be added to.
		}
	}
	return total
}

function fillKey(commitment: string, transactionHash: string): string {
	return `${commitment.toLowerCase()}|${transactionHash.toLowerCase()}`
}

/** A bid pays quote and takes base; an ask pays base and takes quote. */
function settledLegs(record: LimitOrderFillRecord): FillLedgerLegs {
	const [paid, taken] = record.side === "BID" ? [record.quote, record.base] : [record.base, record.quote]
	const leg = (symbol: string, amount: string): LedgerLeg => ({
		symbol,
		amount,
		decimals: SETTLED_DECIMALS,
		icon: symbol,
		vault: false,
	})
	return { in: leg(taken, record.amountIn as string), out: leg(paid, record.amount) }
}

/** What the fill's log reports, a leg at a time. */
function loggedLegs(event: ActivityEvent): FillLedgerLegs[] {
	const { order, fill } = event
	if (!fill) return []
	const legs: FillLedgerLegs[] = []
	for (let index = 0; index < Math.max(fill.inputs.length, fill.outputs.length); index++) {
		const [input, output] = [fill.inputs[index], fill.outputs[index]]
		// A fill's log has every leg of its order, at zero where the fill moved nothing.
		if (!moved(input) && !moved(output)) continue
		legs.push({ in: loggedLeg(input, order?.inputs, index), out: loggedLeg(output, order?.outputs, index) })
	}
	return legs
}

function moved(leg: FillLeg | undefined): boolean {
	if (!leg) return false
	try {
		return BigInt(leg.amount) > 0n
	} catch {
		return false
	}
}

function orderLeg(leg: OrderLeg | undefined): LedgerLeg | null {
	return leg
		? { symbol: leg.symbol ?? leg.token, amount: leg.amount, decimals: leg.decimals, icon: leg.symbol ?? "", vault: false }
		: null
}

/** A logged leg, named by the order's leg for the same token: a fill's legs follow its order's. */
function loggedLeg(leg: FillLeg | undefined, named: OrderLeg[] | undefined, index: number): LedgerLeg | null {
	if (!leg) return null
	const same = (candidate: OrderLeg | undefined) => candidate?.token.toLowerCase() === leg.token.toLowerCase()
	const known = same(named?.[index]) ? named?.[index] : named?.find(same)
	return orderLeg({ token: leg.token, amount: leg.amount, symbol: known?.symbol ?? null, decimals: known?.decimals ?? null })
}
