import QRCode from "qrcode"
import { useCallback, useEffect, useState } from "react"
import { api } from "../api"
import { CopyHash } from "../components/CopyHash"
import { PillTabs } from "../components/PillTabs"
import { useAction, usePolling } from "../lib/hooks"
import type { TunnelConnectionDto, TunnelNewDeviceDto, TunnelPairingCodeDto, TunnelStatusDto } from "../types"

const STATE_LABEL: Record<TunnelStatusDto["state"], string> = {
	disabled: "Off",
	connecting: "Connecting",
	connected: "Connected",
	reconnecting: "Reconnecting",
	disconnected: "Disconnected",
	error: "Error",
}

const STATE_BADGE: Record<TunnelStatusDto["state"], string> = {
	disabled: "",
	connecting: "warn",
	connected: "ok",
	reconnecting: "warn",
	disconnected: "warn",
	error: "err",
}

type PairMode = "paste" | "scan" | "generate"

/** A pairing code on screen, and the devices that were already paired when it was issued. */
interface PairingOffer {
	code: TunnelPairingCodeDto
	before: ReadonlySet<string>
}

/** The fields an operator types into their SSH app, ready to copy one at a time. */
function ConnectionFields(props: { connection: TunnelConnectionDto; enabled: boolean }) {
	const { connection, enabled } = props
	return (
		<dl className="tunnel-facts">
			<div>
				<dt>Host</dt>
				<dd>
					<CopyHash value={connection.host} chars={48} copyLabel="Copy host" />
				</dd>
			</div>
			<div>
				<dt>Port</dt>
				<dd>
					{connection.port ? (
						<CopyHash value={String(connection.port)} chars={8} copyLabel="Copy port" />
					) : (
						<span className="tunnel-facts-pending">
							{enabled ? "Assigned once connected" : "Turn remote access on"}
						</span>
					)}
				</dd>
			</div>
			<div>
				<dt>Username</dt>
				<dd className="mono">{connection.username}</dd>
			</div>
			<div>
				<dt>Host key fingerprint</dt>
				<dd>
					<CopyHash value={connection.hostFingerprint} chars={22} copyLabel="Copy host key fingerprint" />
				</dd>
			</div>
			<div>
				<dt>Local port forward</dt>
				<dd>
					<CopyHash value={connection.localForward} chars={32} copyLabel="Copy local forward" />
				</dd>
			</div>
		</dl>
	)
}

const PAIR_MODES: ReadonlyArray<{ value: PairMode; label: string }> = [
	{ value: "paste", label: "Paste a public key" },
	{ value: "scan", label: "Scan a code" },
	{ value: "generate", label: "Generate a key pair" },
]

const PAIR_HINT: Record<PairMode, string> = {
	paste: "Create a key in the device's SSH app and paste its public key here. The private key never leaves the device.",
	scan: "For an app that pairs by scanning. The app makes its own key and pairs it with a code shown here for five minutes, so no key is typed or copied.",
	generate: "Simplex generates the key pair and shows the private key once, for apps that cannot create their own.",
}

const PAIR_ACTION: Record<PairMode, string> = {
	paste: "Pair device",
	scan: "Show pairing code",
	generate: "Generate and pair",
}

/**
 * Remote access panel: turns the relay tunnel on or off, pairs devices, and
 * shows what a device needs to connect. A paired device key opens the whole
 * UI, so a generated private key is shown exactly once and never stored.
 */
export function RemoteAccess() {
	const [status, setStatus] = useState<TunnelStatusDto>()
	const [unavailable, setUnavailable] = useState(false)
	const [label, setLabel] = useState("")
	const [publicKey, setPublicKey] = useState("")
	// Paste is the default: the device's app makes the key and the private half
	// never leaves it. Generating here is the fallback for apps that cannot.
	const [mode, setMode] = useState<PairMode>("paste")
	// What the switch shows while a toggle is in flight. The dashboard shares an
	// event loop with the filler, so a status write takes a few hundred
	// milliseconds under load; waiting for it before moving the switch reads as
	// a broken control, and a poll landing mid-flight would flip it back.
	const [pendingEnabled, setPendingEnabled] = useState<boolean>()
	const [fresh, setFresh] = useState<TunnelNewDeviceDto>()
	const [offer, setOffer] = useState<PairingOffer>()
	const { run: act, message, error, isPending } = useAction()

	const load = useCallback(async () => {
		try {
			setStatus(await api.get<TunnelStatusDto>("/api/tunnel"))
		} catch (err) {
			if ((err as { status?: number }).status === 404) setUnavailable(true)
			else throw err
		}
	}, [])
	// Faster only while the tunnel is mid-transition or a pairing code is out,
	// when the panel is the thing being watched; idle polling stays cheap.
	const settling = status?.state === "connecting" || status?.state === "reconnecting"
	usePolling(
		useCallback(() => act(load, undefined, "poll"), [act, load]),
		settling || offer ? 1000 : 3000,
	)

	if (unavailable) {
		return <p className="operator-empty">Remote access is not available for this solver.</p>
	}
	if (!status) return <p className="operator-empty">Loading…</p>

	// Read through the tunnel itself: a paired device can use the dashboard but
	// cannot pair another key, revoke one, or point the tunnel at another relay.
	// Otherwise revoking a lost device would not actually take anything away.
	const readOnly = status.readOnly === true
	const connectedDevices = status.devices.filter((device) => device.connected).length
	// The optimistic switch position, and a badge that agrees with it.
	const enabled = pendingEnabled ?? status.enabled
	const state = pendingEnabled === undefined ? status.state : pendingEnabled ? "connecting" : "disabled"
	// A code names the port the relay leased, so there is none to show before then.
	const canScan = status.state === "connected"
	const canPair =
		Boolean(label.trim()) && (mode === "generate" || (mode === "scan" ? canScan : Boolean(publicKey.trim())))

	const pair = () =>
		act(
			async () => {
				if (mode === "scan") {
					const before = new Set(status.devices.map((device) => device.fingerprint))
					const code = await api.post<TunnelPairingCodeDto>("/api/tunnel/pairing", { label: label.trim() })
					// The status has to say the code is out before the card reads it,
					// or the card would take the stale one to mean it had lapsed.
					await load()
					setOffer({ code, before })
				} else {
					const body =
						mode === "paste"
							? { label: label.trim(), publicKey: publicKey.trim() }
							: { label: label.trim() }
					setFresh(await api.post<TunnelNewDeviceDto>("/api/tunnel/devices", body))
				}
				setLabel("")
				setPublicKey("")
			},
			undefined,
			"pair",
		)

	return (
		<div className="tunnel-panel">
			<section className="card tunnel-card">
				<div className="card-heading">
					<div>
						<span className="eyebrow">Tunnel</span>
						<h2>Relay connection</h2>
					</div>
					<span className={`badge ${STATE_BADGE[state]}`}>{STATE_LABEL[state]}</span>
				</div>
				<p className="hint">
					{readOnly
						? "You are viewing this through the tunnel. Remote access is managed from the machine running Simplex."
						: "The relay only carries encrypted bytes; your device's session ends here, in Simplex."}
				</p>

				<label className="chain-enable-toggle tunnel-toggle">
					<input
						type="checkbox"
						checked={enabled}
						disabled={readOnly || isPending("toggle")}
						onChange={(e) => {
							const next = e.target.checked
							setPendingEnabled(next)
							void act(
								async () => {
									try {
										const result = await api.put<TunnelStatusDto & { persisted?: boolean }>(
											"/api/tunnel",
											{ enabled: next },
										)
										setStatus(result)
										// The running tunnel changed either way, but an unwritten
										// config comes back as it was on the next start — and
										// turning remote access off is when that matters most.
										if (result.persisted === false) {
											throw new Error(
												`Remote access is ${next ? "on" : "off"} for this run only: the config file could not be written, so it reverts on restart.`,
											)
										}
									} finally {
										// Whatever the server said, or did not say, the switch
										// goes back to following it.
										setPendingEnabled(undefined)
									}
								},
								next ? "Remote access enabled" : "Remote access disabled",
								"toggle",
							)
						}}
					/>
					<span className="chain-enable-switch" aria-hidden="true" />
					<span>{enabled ? "Remote access is on" : "Remote access is off"}</span>
				</label>

				<ConnectionFields connection={status.connection} enabled={enabled} />
				{status.lastError ? (
					<div className="operator-alert tunnel-alert">
						<div>
							<strong>Tunnel problem</strong>
							<p>{status.lastError}</p>
						</div>
					</div>
				) : null}
			</section>

			<section className="card tunnel-card">
				<div className="card-heading">
					<div>
						<span className="eyebrow">Devices</span>
						<h2>Paired devices</h2>
					</div>
					<small className="tunnel-count">
						{status.devices.length} paired
						{connectedDevices ? ` · ${connectedDevices} connected` : ""}
					</small>
				</div>
				{status.devices.length === 0 ? (
					<p className="operator-empty">{readOnly ? "No devices yet." : "No devices yet. Pair one below."}</p>
				) : (
					<ul className="tunnel-device-list">
						{status.devices.map((device) => (
							<li key={device.fingerprint} className="tunnel-device">
								<div>
									<strong>
										{device.label}
										{device.connected ? <span className="badge ok">Connected</span> : null}
									</strong>
									<small className="mono">{device.fingerprint}</small>
									{device.addedAt ? (
										<small>Paired {new Date(device.addedAt).toLocaleDateString()}</small>
									) : null}
								</div>
								<button
									type="button"
									className="secondary"
									aria-label={`Revoke ${device.label}`}
									disabled={readOnly}
									onClick={() => {
										if (
											!window.confirm(
												`Revoke "${device.label}"? It will no longer be able to open this UI.`,
											)
										)
											return
										void act(async () => {
											await api.post("/api/tunnel/devices/revoke", {
												fingerprint: device.fingerprint,
											})
											await load()
										}, "Device revoked")
									}}
								>
									Revoke
								</button>
							</li>
						))}
					</ul>
				)}
			</section>

			{readOnly ? null : fresh ? (
				<NewDevice
					device={fresh}
					onDone={() => {
						setFresh(undefined)
						void load()
					}}
				/>
			) : offer ? (
				<PairingCode
					offer={offer}
					status={status}
					onClose={(withdraw) => {
						setOffer(undefined)
						if (withdraw) void act(() => api.del("/api/tunnel/pairing"), undefined, "pair")
					}}
				/>
			) : (
				<section className="card tunnel-card">
					<div className="card-heading">
						<div>
							<span className="eyebrow">Pairing</span>
							<h2>Pair a device</h2>
						</div>
					</div>
					<PillTabs options={PAIR_MODES} value={mode} onChange={setMode} ariaLabel="Pairing method" />
					<p className="hint">{PAIR_HINT[mode]}</p>
					<label className="field">
						<span className="field-label">Device name</span>
						<input
							type="text"
							placeholder="e.g. Seun's iPhone"
							value={label}
							maxLength={64}
							onChange={(e) => setLabel(e.target.value)}
						/>
					</label>
					{mode === "paste" ? (
						<label className="field">
							<span className="field-label">Public key</span>
							<textarea
								className="mono tunnel-key-input"
								rows={3}
								placeholder="ssh-ed25519 AAAA… (the .pub line from the device's SSH app)"
								value={publicKey}
								onChange={(e) => setPublicKey(e.target.value)}
							/>
						</label>
					) : null}
					<div className="tunnel-actions">
						<button
							type="button"
							className="primary"
							disabled={!canPair || isPending("pair")}
							onClick={() => void pair()}
						>
							{PAIR_ACTION[mode]}
						</button>
					</div>
					{mode === "scan" && !canScan ? (
						<p className="hint">Turn remote access on and wait for it to connect before pairing by code.</p>
					) : null}
				</section>
			)}

			{message && <p className="hint">✓ {message}</p>}
			{error && <p className="error">{error}</p>}
		</div>
	)
}

/**
 * A pairing code as a QR, for as long as it can be scanned. The device makes
 * its own key and pairs it by presenting the code, so what happened is read
 * off the status: a device that was not there before, or a code that is gone.
 */
function PairingCode(props: { offer: PairingOffer; status: TunnelStatusDto; onClose: (withdraw: boolean) => void }) {
	const { code, before } = props.offer
	const [qr, setQr] = useState<string>()
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		let cancelled = false
		QRCode.toDataURL(code.code, { errorCorrectionLevel: "M", margin: 1, width: 260 })
			.then((url) => {
				if (!cancelled) setQr(url)
			})
			.catch(() => setQr(undefined))
		return () => {
			cancelled = true
		}
	}, [code.code])
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])

	const paired = props.status.devices.find((device) => !before.has(device.fingerprint) && device.label === code.label)
	// Gone from the status without a new device: expired, replaced by a newer
	// code, or withdrawn because the tunnel dropped.
	const live = !paired && props.status.pairing?.expiresAt === code.expiresAt && now < code.expiresAt
	const left = Math.max(0, Math.ceil((code.expiresAt - now) / 1000))

	return (
		<section className="card tunnel-card" role="note">
			<div className="card-heading">
				<div>
					<span className="eyebrow">{paired ? "Paired" : "Pairing"}</span>
					<h2>{code.label}</h2>
				</div>
				{paired ? (
					<span className="badge ok">Ready</span>
				) : live ? (
					<span className="badge warn">
						Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
					</span>
				) : (
					<span className="badge">No longer valid</span>
				)}
			</div>

			{paired ? (
				<p className="hint">
					The device keeps its private key. Anyone holding it can open this dashboard, including Send and the
					treasury tools, so revoke it here if the device is lost.
				</p>
			) : live ? (
				<>
					<div className="operator-alert tunnel-alert">
						<div>
							<strong>This code pairs the first device that scans it.</strong>
							<p>
								That device can then open this dashboard, including Send and the treasury tools. Show
								it only to the device you are pairing.
							</p>
						</div>
					</div>
					<div className="tunnel-secret">
						{qr ? <img src={qr} alt="Pairing code as a QR code" width={260} height={260} /> : null}
						<div className="tunnel-secret-text">
							<p className="hint">
								Scan it with the app. It works once, and this panel shows the device as soon as it
								pairs.
							</p>
							<CopyHash value={code.code} copyLabel="Copy pairing code">
								Copy code
							</CopyHash>
						</div>
					</div>
				</>
			) : (
				<p className="hint">This code can no longer be used, and no device was paired with it.</p>
			)}

			<div className="tunnel-actions">
				<button type="button" className={live ? "secondary" : "primary"} onClick={() => props.onClose(live)}>
					{live ? "Cancel" : "Done"}
				</button>
			</div>
		</section>
	)
}

/** Everything the device needs, shown once. */
function NewDevice(props: { device: TunnelNewDeviceDto; onDone: () => void }) {
	const { device } = props
	const [qr, setQr] = useState<string>()
	const [saved, setSaved] = useState(false)
	useEffect(() => {
		if (!device.privateKey) return
		let cancelled = false
		QRCode.toDataURL(device.privateKey, { errorCorrectionLevel: "M", margin: 1, width: 220 })
			.then((url) => {
				if (!cancelled) setQr(url)
			})
			.catch(() => setQr(undefined))
		return () => {
			cancelled = true
		}
	}, [device.privateKey])

	const { connection } = device
	const command = [
		"ssh",
		"-i",
		"<key file>",
		"-N",
		"-L",
		connection.localForward,
		"-p",
		connection.port ? String(connection.port) : "<port>",
		`${connection.username}@${connection.host}`,
	].join(" ")
	const localPort = connection.localForward.split(":")[0]

	return (
		<section className="card tunnel-card" role="note">
			<div className="card-heading">
				<div>
					<span className="eyebrow">Paired</span>
					<h2>{device.device.label}</h2>
				</div>
				<span className="badge ok">Ready</span>
			</div>

			{device.privateKey ? (
				<>
					<div className="operator-alert tunnel-alert">
						<div>
							<strong>This private key is shown once and not stored.</strong>
							<p>
								Anyone holding it can open this dashboard, including Send and the treasury tools. Keep
								it on the device and avoid key stores that sync to a cloud.
							</p>
						</div>
					</div>
					<div className="tunnel-secret">
						{qr ? <img src={qr} alt="Private key as a QR code" width={220} height={220} /> : null}
						<div className="tunnel-secret-text">
							<textarea readOnly rows={7} className="mono tunnel-key-input" value={device.privateKey} />
							<CopyHash value={device.privateKey} copyLabel="Copy private key">
								Copy private key
							</CopyHash>
						</div>
					</div>
				</>
			) : (
				<p className="hint">
					The device keeps its private key. Anyone holding it can open this dashboard, including Send and the
					treasury tools, so revoke it here if the device is lost.
				</p>
			)}

			<p className="hint">
				In the SSH app: add the key, save a connection using the host, port, username and host key above, add
				the local port forward, connect, then open <code>http://localhost:{localPort}</code> in the device's
				browser. Equivalent command:
			</p>
			<pre className="tunnel-command mono">{command}</pre>
			<div className="tunnel-actions">
				{device.privateKey ? (
					<label className="tunnel-ack">
						<input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
						<span>I have saved the key on the device</span>
					</label>
				) : null}
				<button
					type="button"
					className="primary"
					disabled={Boolean(device.privateKey) && !saved}
					onClick={props.onDone}
				>
					Done
				</button>
			</div>
		</section>
	)
}
