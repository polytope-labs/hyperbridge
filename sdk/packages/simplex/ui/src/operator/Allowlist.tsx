import { useState } from "react"
import { INIT_CHAINS } from "@/cli/init/chains"
import { api } from "../api"
import { useAction } from "../lib/hooks"
import type { ConfigDto } from "../types"

type AllowlistDto = NonNullable<ConfigDto["allowlist"]>

const CHAIN_LABELS = new Map(INIT_CHAINS.map((meta) => [meta.stateMachineId, meta.label]))

/** How many addresses an allowlist names, counting one that is listed twice once. */
export function allowlistSize(allowlist: AllowlistDto): number {
	const all = [...allowlist.users, ...Object.values(allowlist.bySource).flat()]
	return new Set(all.map((address) => address.toLowerCase())).size
}

/**
 * The order allowlist in force, with the one thing the dashboard can do to it: take it
 * away. Shown only while the config sets one. It is not edited here.
 */
export function Allowlist(props: {
	/** Absent once it has been cleared, here or from another window. */
	allowlist: AllowlistDto | undefined
	/** Reloads the config, so the rest of the page stops showing the allowlist. */
	onCleared: () => Promise<void>
}) {
	const { allowlist, onCleared } = props
	const { run: act, error, isPending } = useAction()
	const [confirming, setConfirming] = useState(false)
	/** Whether the clear reached the config file; unset until one has been made. */
	const [saved, setSaved] = useState<boolean>()

	if (saved !== undefined) {
		return (
			<div className="allowlist-panel">
				<p className="allowlist-done">Allowlist cleared. Simplex now fills orders from everyone.</p>
				{saved ? null : (
					<p className="error">
						Cleared for this run only: the config file could not be written, so the allowlist returns when
						Simplex restarts.
					</p>
				)}
			</div>
		)
	}

	if (!allowlist) {
		return (
			<div className="allowlist-panel">
				<p className="operator-empty">No allowlist is set. Simplex fills orders from everyone.</p>
			</div>
		)
	}

	const groups = [
		{ key: "", title: "Any network", addresses: allowlist.users },
		...Object.entries(allowlist.bySource).map(([chain, addresses]) => ({
			key: chain,
			title: `Orders from ${CHAIN_LABELS.get(chain) ?? chain}`,
			addresses,
		})),
	].filter((group) => group.addresses.length > 0)

	return (
		<div className="allowlist-panel">
			<p className="hint">
				{groups.length > 0
					? "Simplex only fills orders placed by these addresses. It skips everyone else's."
					: "The allowlist is empty, so Simplex fills no orders at all."}
			</p>

			{groups.map((group) => (
				<section key={group.key} className="allowlist-group">
					<h3>{group.title}</h3>
					<ul>
						{group.addresses.map((address) => (
							<li key={address} className="mono">
								{address}
							</li>
						))}
					</ul>
				</section>
			))}

			{confirming ? (
				<div className="allowlist-confirm">
					<p>Clear the allowlist? Simplex will fill orders from everyone.</p>
					<div>
						<button type="button" disabled={isPending()} onClick={() => setConfirming(false)}>
							Keep it
						</button>
						<button
							type="button"
							className="allowlist-clear"
							disabled={isPending()}
							onClick={() =>
								void act(async () => {
									const { persisted } = await api.del<{ cleared: boolean; persisted?: boolean }>(
										"/api/allowlist",
									)
									setSaved(persisted !== false)
									await onCleared()
								})
							}
						>
							Clear allowlist
						</button>
					</div>
				</div>
			) : (
				<button type="button" className="allowlist-clear" onClick={() => setConfirming(true)}>
					Clear allowlist
				</button>
			)}

			{error && <p className="error">{error}</p>}
		</div>
	)
}
