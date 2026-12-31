import { useEffect, useState } from "react"
import { api } from "../../api"
import type { OrderbookLevelOrder } from "../../types"
import type { DepthLevel } from "./orderbookModel"

/** Between one level's query and the next in a row's key; no query string holds a line break. */
const QUERY_BREAK = "\n"

interface LevelOrdersState {
	key: string
	orders?: OrderbookLevelOrder[]
	error?: string
}

/**
 * The orders behind one row of the ladder, read once when it is opened: a request for each of
 * the orderbook's levels the row stands for, answered together. Nothing is read while `level` is
 * null.
 */
export function useLevelOrders(book: string, level: DepthLevel | null, sourceChain: string) {
	const queries = (level?.levels ?? []).map((part) => {
		const params = new URLSearchParams()
		params.set("book", book)
		params.set("side", level?.side ?? "")
		params.set("fillChain", part.fillChain)
		params.set("priceBucket", part.priceBucket)
		if (sourceChain) params.set("sourceChain", sourceChain)
		return params.toString()
	})
	const key = queries.join(QUERY_BREAK)
	const [state, setState] = useState<LevelOrdersState>({ key: "" })

	useEffect(() => {
		if (!key) return
		const controller = new AbortController()
		Promise.all(
			key
				.split(QUERY_BREAK)
				.map((query) =>
					api.get<OrderbookLevelOrder[]>(`/api/orderbook/level-orders?${query}`, { signal: controller.signal }),
				),
		)
			.then((parts) => {
				if (controller.signal.aborted) return
				// An order is at one level; were it sent with two, it is still listed once.
				const orders = new Map(parts.flat().map((order) => [order.commitment, order]))
				setState({ key, orders: [...orders.values()] })
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted)
					setState({ key, error: err instanceof Error ? err.message : "Could not read this level's orders" })
			})
		return () => controller.abort()
	}, [key])

	return state.key === key ? state : { key }
}
