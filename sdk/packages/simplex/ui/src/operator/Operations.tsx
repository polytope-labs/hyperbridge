import { useCallback, useEffect, useState } from "react"
import { api } from "../api"
import { OperationLink } from "../components/OperationLink"
import { OperatorSheet } from "../components/OperatorSheet"
import { Allowlist, allowlistSize } from "./Allowlist"
import { Chains } from "./Chains"
import { RemoteAccess } from "./RemoteAccess"
import { useAction, usePolling } from "../lib/hooks"
import type { BalanceSnapshot, ConfigDto } from "../types"

export type OperationsPanel = "allowlist" | "chains" | "remote"

/** What the Operations list says about an allowlist in force. */
function allowlistMeta(allowlist: NonNullable<ConfigDto["allowlist"]>): string {
	const size = allowlistSize(allowlist)
	if (size === 0) return "Fills no orders"
	return `${size} address${size === 1 ? "" : "es"}`
}

/**
 * Live configuration tools. Moving funds (Send, Vault treasury) lives on the
 * Wallet page next to the ledger; this page keeps the chain set and remote
 * access. The order allowlist is listed only while the config sets one.
 */
export function Operations(props: {
	chains: number[]
	balances: BalanceSnapshot | undefined
	/** Reloads the balances, after fills are enabled on a chain. */
	onBalancesChanged: () => void
	/** A sheet to open on arrival (the Wallet's vault editor sends operators here to enable a chain). */
	initialPanel?: OperationsPanel
	/** Called once `initialPanel` has been opened, so it is not re-applied on the next visit. */
	onInitialPanelShown?: () => void
}) {
	const [config, setConfig] = useState<ConfigDto>()
	const [panel, setPanel] = useState<OperationsPanel | undefined>(props.initialPanel)
	const { run: act, error } = useAction()
	const { initialPanel, onInitialPanelShown } = props
	useEffect(() => {
		if (initialPanel) {
			setPanel(initialPanel)
			onInitialPanelShown?.()
		}
	}, [initialPanel, onInitialPanelShown])

	const load = useCallback(async () => setConfig(await api.get<ConfigDto>("/api/config")), [])
	usePolling(useCallback(() => act(load, undefined, "poll"), [act, load]))

	return (
		<div className="operator-page-content">
			<section className="operator-section operator-tools">
				<div className="operator-section-heading">
					<div>
						<span className="eyebrow">Workflows</span>
						<h2>Choose an operation</h2>
					</div>
				</div>
				<div className="operator-tool-list">
					<OperationLink
						title="Chains & endpoints"
						description="Maintain RPC providers and watch-only behaviour."
						meta={`${props.chains.length} enabled`}
						onClick={() => setPanel("chains")}
					/>
					<OperationLink
						title="Remote access"
						description="Reach this dashboard from another device through an SSH tunnel."
						meta={
							config?.tunnel
								? config.tunnel.enabled
									? `On · ${config.tunnel.devices} device${config.tunnel.devices === 1 ? "" : "s"}`
									: "Off"
								: "Unavailable"
						}
						onClick={() => setPanel("remote")}
					/>
					{config?.allowlist ? (
						<OperationLink
							title="Order allowlist"
							description="Simplex only fills orders placed by the addresses on it."
							meta={allowlistMeta(config.allowlist)}
							onClick={() => setPanel("allowlist")}
						/>
					) : null}
				</div>
			</section>

			{config?.configPath ? (
				<section className="operator-section operator-config-summary">
					<div>
						<span className="eyebrow">Local configuration</span>
						<h2>Runtime source</h2>
						<p>Operator changes are persisted to this file.</p>
					</div>
					<code>{config.configPath}</code>
				</section>
			) : null}

			<OperatorSheet
				open={panel === "remote"}
				onClose={() => setPanel(undefined)}
				wide
				title="Remote access"
				description="Pair a device and open this dashboard from anywhere."
			>
				<RemoteAccess />
			</OperatorSheet>

			<OperatorSheet
				open={panel === "chains"}
				onClose={() => setPanel(undefined)}
				wide
				title="Chains & endpoints"
				description="Manage the networks and providers used by this running solver."
			>
				<Chains balances={props.balances} onBalancesChanged={props.onBalancesChanged} />
			</OperatorSheet>

			<OperatorSheet
				open={panel === "allowlist"}
				onClose={() => setPanel(undefined)}
				title="Order allowlist"
				description="Who Simplex is permitted to fill for."
			>
				<Allowlist allowlist={config?.allowlist} onCleared={load} />
			</OperatorSheet>

			{error && <p className="error">{error}</p>}
		</div>
	)
}
