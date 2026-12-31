import QRCode from "qrcode"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { api } from "../api"
import { CopyHash } from "../components/CopyHash"
import { PillTabs } from "../components/PillTabs"
import { useAction, usePolling } from "../lib/hooks"
import type { TunnelConnectionDto, TunnelPairingCodeDto, TunnelStatusDto } from "../types"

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

type PairMode = "device" | "ssh"

/**
 * Runs one of the panel's requests: its failure shows at the foot of the panel, and a second click waits for the first.
 * One made in the `background` is the panel's own, and leaves what the operator's last action came to on show.
 */
type Act = (fn: () => Promise<unknown>, done?: string, key?: string, background?: boolean) => Promise<void>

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
				<dd>
					<CopyHash value={connection.username} chars={32} copyLabel="Copy username" />
				</dd>
			</div>
			<div>
				<dt>Local port forward</dt>
				<dd>
					<CopyHash value={connection.localForward} chars={32} copyLabel="Copy local forward" />
				</dd>
			</div>
			<div className="tunnel-fact-wide">
				<dt>Host key fingerprint</dt>
				<dd>
					<CopyHash value={connection.hostFingerprint} chars={64} copyLabel="Copy host key fingerprint" />
				</dd>
			</div>
		</dl>
	)
}

/** The day a device was paired, as "29 Dec 2026". */
function pairedOn(addedAt: number): string {
	return new Date(addedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
}

/** Enough of a key's fingerprint to tell two devices apart; the row's tooltip carries all of it. */
function shortFingerprint(fingerprint: string): string {
	const hash = fingerprint.replace(/^SHA256:/, "")
	return hash.length > 14 ? `${hash.slice(0, 6)}…${hash.slice(-6)}` : hash
}

const PAIR_MODES: ReadonlyArray<{ value: PairMode; label: string }> = [
	{ value: "device", label: "Pair device" },
	{ value: "ssh", label: "SSH client" },
]

/**
 * Remote access panel: turns the relay tunnel on or off, lists the paired
 * devices, and pairs another. A paired device key opens the whole UI, and a
 * device only ever hands over its public key: its private half is made on the
 * device and stays there.
 */
export function RemoteAccess() {
	const [status, setStatus] = useState<TunnelStatusDto>()
	const [unavailable, setUnavailable] = useState(false)
	// Scanning is the default: the app makes its own key and names itself, so
	// there is nothing to type.
	const [mode, setMode] = useState<PairMode>("device")
	// What the switch shows while a toggle is in flight. The dashboard shares an
	// event loop with the filler, so a status write takes a few hundred
	// milliseconds under load; waiting for it before moving the switch reads as
	// a broken control, and a poll landing mid-flight would flip it back.
	const [pendingEnabled, setPendingEnabled] = useState<boolean>()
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
		settling || status?.pairing ? 1000 : 3000,
	)

	if (unavailable) {
		return <p className="operator-empty">Remote access is not available for this solver.</p>
	}
	if (!status) return <p className="operator-empty">Loading…</p>

	// Read through the tunnel itself: a paired device can use the dashboard but
	// cannot pair another key, revoke one, or point the tunnel at another relay.
	// Otherwise revoking a lost device would not actually take anything away.
	const readOnly = status.readOnly === true
	// The optimistic switch position, and a badge that agrees with it.
	const enabled = pendingEnabled ?? status.enabled
	const state = pendingEnabled === undefined ? status.state : pendingEnabled ? "connecting" : "disabled"
	return (
		<div className="tunnel-panel">
			<section className="card tunnel-card">
				<div className="tunnel-relay">
					<label className="chain-enable-toggle">
						<input
							type="checkbox"
							aria-label="Remote access"
							checked={enabled}
							disabled={readOnly || isPending("toggle")}
							onChange={(e) => {
								const next = e.target.checked
								setPendingEnabled(next)
								void act(
									async () => {
										try {
											const result = await api.put<
												TunnelStatusDto & { persisted?: boolean }
											>("/api/tunnel", { enabled: next })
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
						<span>{enabled ? "On" : "Off"}</span>
					</label>
					{/* Off is what the switch already says. */}
					{state === "disabled" ? null : (
						<span className={`badge ${STATE_BADGE[state]}`}>{STATE_LABEL[state]}</span>
					)}
				</div>
				{readOnly ? <p className="hint">Managed from the machine running Simplex.</p> : null}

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
				<h2>
					Paired devices
					{status.devices.length > 0 ? <span className="tunnel-count">{status.devices.length}</span> : null}
				</h2>
				{status.devices.length === 0 ? (
					<p className="operator-empty">{readOnly ? "No devices yet." : "No devices yet. Pair one below."}</p>
				) : (
					<ul className="tunnel-device-list">
						{status.devices.map((device) => (
							<li key={device.fingerprint} className="tunnel-device">
								<span className="tunnel-device-mark" aria-hidden="true">
									{device.label.trim().charAt(0).toUpperCase() || "?"}
								</span>
								<div className="tunnel-device-text">
									<strong>{device.label}</strong>
									<small>
										{device.connected ? (
											<span className="tunnel-device-live">Connected</span>
										) : null}
										{device.canConnect === false ? (
											<span className="tunnel-device-refused">
												Cannot connect: its key is of a kind no longer accepted. Revoke it and
												pair the device again.
											</span>
										) : null}
										{device.addedAt ? <span>Paired {pairedOn(device.addedAt)}</span> : null}
										<span className="mono" title={device.fingerprint}>
											{shortFingerprint(device.fingerprint)}
										</span>
									</small>
								</div>
								<button
									type="button"
									className="tunnel-revoke"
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

			{readOnly ? null : (
				<section className="card tunnel-card">
					<h2>Pair a device</h2>
					<PillTabs options={PAIR_MODES} value={mode} onChange={setMode} ariaLabel="Pairing method" />
					{status.pairingError ? <p className="error">{status.pairingError}</p> : null}
					{mode === "device" ? (
						<PairingCode status={status} reload={load} act={act} pending={isPending("pair")} />
					) : (
						<SshClient
							connection={status.connection}
							enabled={enabled}
							reload={load}
							act={act}
							pending={isPending("pair")}
						/>
					)}
				</section>
			)}

			{message && <p className="hint">✓ {message}</p>}
			{error && <p className="error">{error}</p>}
		</div>
	)
}

/** Names the code to withdraw: another dashboard may have put one of its own in its place. */
const withdrawalPath = (expiresAt: number) => `/api/tunnel/pairing?expiresAt=${expiresAt}`

/**
 * The withdrawal `api.del` makes, marked to outlive the page that sends it: a
 * hidden page can be discarded, and one being closed is gone before an ordinary
 * request has left it. `api` has no way to mark a request so. The headers are
 * the ones it sends, and the solver refuses a change that comes without
 * `X-Simplex-UI`.
 */
function withdrawAsPageGoes(expiresAt: number): Promise<Response> {
	return fetch(withdrawalPath(expiresAt), {
		method: "DELETE",
		keepalive: true,
		headers: { "Content-Type": "application/json", "X-Simplex-UI": "1" },
	})
}

/**
 * The pairing code as a QR, on screen for as long as this tab is. The app makes
 * its own key, says what it is called and pairs by presenting the code, so
 * there is nothing to fill in, and a device that pairs joins the list above.
 * A code is asked for once, when the tab opens, and once more each time the
 * relay connects again, since the solver cancels a code with the connection it
 * was issued on. Until then one that was used or has lapsed is replaced only on
 * request, and leaving the tab withdraws it.
 *
 * The first device to present the code is paired, so it is out only while the
 * operator can see it. Hiding the page or leaving it withdraws the code as
 * leaving the tab does, and a code taken off the screen that way is replaced by
 * a new one when the page is seen again.
 */
function PairingCode(props: { status: TunnelStatusDto; reload: () => Promise<void>; act: Act; pending: boolean }) {
	const { status, reload, act, pending } = props
	// With when it arrived here: the solver's clock can differ from this one by more than a code lasts.
	const [code, setCode] = useState<TunnelPairingCodeDto & { arrivedAt: number }>()
	const [asked, setAsked] = useState(false)
	// The picture, with the code it is of: a device that scanned one of any other code would be refused.
	const [qr, setQr] = useState<{ of: string; url: string }>()
	const [now, setNow] = useState(() => Date.now())
	// Whether the operator can see the page. A code is asked for only while they can.
	const [inFront, setInFront] = useState(() => document.visibilityState !== "hidden")
	// The code this tab has out to withdraw when it goes, by when it lapses, and whether a request
	// for one is on its way.
	const issued = useRef<number>(undefined)
	const asking = useRef(false)
	// Whether the tab is open on a page the operator can see, for a request that is answered later.
	const present = useRef(false)
	// The withdrawals sent from here, and the answer to the last of them. The solver may take a
	// withdrawal and a request for a code in either order, so a code is asked for only once the
	// last withdrawal has been answered. One still on its way when the operator leaves cannot be
	// named yet: it counts as withdrawn, and is when it comes back, without being shown.
	const withdrawals = useRef(0)
	const withdrawn = useRef<Promise<unknown>>(Promise.resolve())
	// A code names the port the relay leased, so there is none to show before then.
	const connected = status.state === "connected"
	// The connection a code would be for. When it began tells it from the one before, for a drop
	// that no status read here fell in.
	const connection = connected ? (status.connectedAt ?? 0) : undefined
	const lastConnection = useRef(connection)
	// Gone from the status: used, lapsed, replaced by a newer code, or withdrawn
	// because the tunnel dropped.
	const leftMs = code ? code.expiresInMs - Math.max(0, now - code.arrivedAt) : 0
	const shown = code && status.pairing?.expiresAt === code.expiresAt && leftMs > 0 ? code : undefined

	// `leaving` is for a page that is hidden or going, where the request has to outlive it.
	const withdraw = useCallback((leaving: boolean) => {
		const expiresAt = issued.current
		if (expiresAt === undefined && !asking.current) return
		withdrawals.current += 1
		if (expiresAt === undefined) return
		issued.current = undefined
		const sent: Promise<unknown> = leaving
			? withdrawAsPageGoes(expiresAt)
			: api.del(withdrawalPath(expiresAt))
		withdrawn.current = sent.catch(() => undefined)
	}, [])
	// `background` is for a code the tab asks for of its own accord, which leaves what the
	// operator's last action came to on show.
	const show = useCallback(
		(background: boolean) =>
			act(
				async () => {
					asking.current = true
					try {
						// Asked again each time a withdrawal goes out before the code is shown,
						// for as long as the tab is back in front of the operator.
						do {
							const turn = withdrawals.current
							const stands = () => turn === withdrawals.current
							await withdrawn.current
							if (!stands()) continue
							const next = await api.post<TunnelPairingCodeDto>("/api/tunnel/pairing")
							const arrivedAt = Date.now()
							issued.current = next.expiresAt
							// The status has to say the code is out before it is read against
							// it, or the stale one would be taken to mean the code had lapsed.
							if (stands()) await reload()
							if (stands()) {
								setCode({ ...next, arrivedAt })
								return
							}
							// The operator left before the code came back, so it has yet to be withdrawn.
							if (issued.current !== undefined) withdraw(document.visibilityState === "hidden")
						} while (present.current)
					} finally {
						asking.current = false
					}
				},
				undefined,
				"pair",
				background,
			),
		[act, reload, withdraw],
	)
	// The solver cancels a code when the connection it was issued on drops, so the next connection
	// is asked for one of its own. A code still standing was issued on that connection already, to
	// a request made before the status here said the relay had connected again.
	useEffect(() => {
		if (lastConnection.current === connection) return
		lastConnection.current = connection
		if (!shown) setAsked(false)
	}, [connection, shown])
	useEffect(() => {
		if (!connected || asked || !inFront) return
		// `act` drops a request made while another under its key is out. This tab's own is the one
		// that brings the code. Behind the SSH client tab's, or the one this tab made before the
		// operator switched away and back, the code is asked for once that one is answered.
		if (pending && !asking.current) return
		setAsked(true)
		void show(true)
	}, [connected, asked, inFront, pending, show])
	useEffect(() => {
		present.current = document.visibilityState !== "hidden"
		return () => {
			present.current = false
			withdraw(false)
		}
	}, [withdraw])
	useEffect(() => {
		const leave = () => {
			// A page that closes says so twice, as `pagehide` and as hidden: it is left once.
			if (!present.current) return
			present.current = false
			withdraw(true)
			// A code that was on show, or on its way, comes back with the page. One that was
			// used or had lapsed still waits to be asked for.
			if (shown || asking.current) setAsked(false)
			setCode(undefined)
			setQr(undefined)
			setInFront(false)
		}
		const sync = () => {
			if (document.visibilityState === "hidden") return leave()
			present.current = true
			setInFront(true)
		}
		document.addEventListener("visibilitychange", sync)
		// A page being closed or reloaded is not always hidden first, and one kept to be
		// gone back to is shown again without being loaded.
		window.addEventListener("pagehide", leave)
		window.addEventListener("pageshow", sync)
		return () => {
			document.removeEventListener("visibilitychange", sync)
			window.removeEventListener("pagehide", leave)
			window.removeEventListener("pageshow", sync)
		}
	}, [shown, withdraw])
	useEffect(() => {
		if (!shown) return
		const of = shown.code
		let cancelled = false
		QRCode.toDataURL(of, { errorCorrectionLevel: "M", margin: 0, width: 480 })
			.then((url) => {
				if (!cancelled) setQr({ of, url })
			})
			.catch(() => {
				if (!cancelled) setQr(undefined)
			})
		// The picture goes with its code: once that is replaced, used or lapsed, none is kept.
		return () => {
			cancelled = true
			setQr(undefined)
		}
	}, [shown])
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])

	if (!connected) {
		return (
			<PairPanel title="Waiting for the relay">
				<p className="hint">
					{status.enabled ? "" : "Turn remote access on. "}The pairing code shows here once it connects.
				</p>
			</PairPanel>
		)
	}
	if (!shown) {
		return pending ? (
			<PairPanel title="Scan to pair">
				<p className="hint">Getting a code…</p>
			</PairPanel>
		) : (
			<PairPanel title="No code showing">
				<p className="hint">A code pairs one device and lasts five minutes.</p>
				<div className="tunnel-pair-foot">
					<button type="button" className="primary" onClick={() => void show(false)}>
						Show a new code
					</button>
				</div>
			</PairPanel>
		)
	}
	const left = Math.ceil(leftMs / 1000)
	return (
		<PairPanel title="Scan to pair" qr={qr?.of === shown.code ? qr.url : undefined}>
			<p className="hint">
				Scan this with the app. The first device to scan it is paired and can use this whole dashboard.
			</p>
			<div className="tunnel-pair-foot">
				<span className="tunnel-pair-expiry">
					Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
				</span>
				{/* Pairs a simulator, which has no camera to scan with. A released dashboard
				    shows the code only as the QR: it opens the whole dashboard to whoever
				    presents it first, so it is not put on the clipboard. */}
				{import.meta.env.DEV ? <CopyButton value={shown.code}>Copy code</CopyButton> : null}
			</div>
		</PairPanel>
	)
}

/** The code tab's one layout: the QR, or the space it takes, beside what to do with it. */
function PairPanel(props: { title: string; qr?: string; children: ReactNode }) {
	return (
		<div className="tunnel-pair">
			<div className="tunnel-pair-code">
				{props.qr ? <img src={props.qr} alt="Pairing code as a QR code" width={240} height={240} /> : null}
			</div>
			<div className="tunnel-pair-text">
				<h3>{props.title}</h3>
				{props.children}
			</div>
		</div>
	)
}

/** A button that copies `value` and says so for a moment. Drawn in development builds only. */
function CopyButton(props: { value: string; children: string }) {
	const [copied, setCopied] = useState(false)
	const copy = () => {
		void navigator.clipboard
			.writeText(props.value)
			.then(() => {
				setCopied(true)
				window.setTimeout(() => setCopied(false), 1200)
			})
			.catch(() => setCopied(false))
	}
	return (
		<button type="button" className="secondary" onClick={copy}>
			{copied ? "Copied" : props.children}
		</button>
	)
}

/** Pairing for a separate SSH client: its public key goes in here, and what it connects with is listed below. */
function SshClient(props: {
	connection: TunnelConnectionDto
	enabled: boolean
	reload: () => Promise<void>
	act: Act
	pending: boolean
}) {
	const { connection } = props
	const [label, setLabel] = useState("")
	const [publicKey, setPublicKey] = useState("")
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

	const pair = () =>
		props.act(
			async () => {
				await api.post("/api/tunnel/devices", { label: label.trim(), publicKey: publicKey.trim() })
				setLabel("")
				setPublicKey("")
				await props.reload()
			},
			"Device paired",
			"pair",
		)

	return (
		<ol className="tunnel-steps">
			<li>
				<h3>Add the client's public key</h3>
				<p className="hint">
					Create a key in your SSH client and paste its public half. The private key stays on the device.
				</p>
				<label className="field">
					<span className="field-label">Device name</span>
					<input
						type="text"
						placeholder="e.g. Work laptop"
						value={label}
						maxLength={64}
						onChange={(e) => setLabel(e.target.value)}
					/>
				</label>
				<label className="field">
					<span className="field-label">Public key</span>
					<textarea
						className="mono tunnel-key-input"
						rows={3}
						placeholder="ssh-ed25519 AAAA…"
						value={publicKey}
						onChange={(e) => setPublicKey(e.target.value)}
					/>
				</label>
				<div className="tunnel-actions">
					<button
						type="button"
						className="primary"
						disabled={!label.trim() || !publicKey.trim() || props.pending}
						onClick={() => void pair()}
					>
						Pair device
					</button>
				</div>
			</li>
			<li>
				<h3>Connect</h3>
				<p className="hint">
					Save a connection with these details, connect, then open <code>http://localhost:{localPort}</code>{" "}
					on the device.
				</p>
				<div className="tunnel-connection">
					<ConnectionFields connection={connection} enabled={props.enabled} />
					<div className="tunnel-command">
						<span className="tunnel-command-label">Or as a command</span>
						<CopyHash value={command} chars={command.length} copyLabel="Copy command" />
					</div>
				</div>
			</li>
		</ol>
	)
}
