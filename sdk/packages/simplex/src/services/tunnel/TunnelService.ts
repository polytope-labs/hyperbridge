import { isIP } from "node:net"
import type { Duplex } from "node:stream"
import ssh2, { type Algorithms, type ClientChannel, type Client as SshClientType } from "ssh2"
import { getLogger } from "../Logger"
import type {
	TunnelConnectionDto,
	TunnelDeviceDto,
	TunnelNewDeviceDto,
	TunnelPairingCodeDto,
	TunnelState,
	TunnelStatusDto,
} from "../server/dto"
import { EmbeddedSshServer } from "./EmbeddedSshServer"
import { DEVICE_LABEL_MAX, deviceKeyRefusal, fingerprintOf, TunnelKeyStore, type StoredKey } from "./keys"
import { encodePairingCode, labelAsRead, PAIRING_CODE_TTL_MS, PairingCodes } from "./pairing"

// ssh2 is CommonJS: named imports resolve under vitest's transform but not in
// the ESM binary, where Node cannot see them statically.
const { Client: SshClient } = ssh2

/** The hosted relay every simplex uses unless `[simplex.tunnel] relay` says otherwise. */
export const DEFAULT_TUNNEL_RELAY = "simplex.tunnel.polytope.technology:443"

/**
 * Host key of the hosted relay, verified against the deployment on 2026-09-07.
 * Pinned whenever the default relay is in use and no `relayHostKey` is set, so
 * first contact is checked rather than trusted. A self-hosted relay is still
 * pinned on first contact unless its fingerprint is configured.
 */
export const DEFAULT_TUNNEL_RELAY_HOST_KEY = "SHA256:L6LT8Zu6Ke+k4cZLiDcUO/3EYWtH5vJXsVMPVnCy3ts"

/**
 * One relay address, in the one spelling everything else keys on.
 *
 * `[simplex.tunnel] relay` documents that the port defaults to 443, so the
 * hosted relay can be written with or without it, and hostnames are
 * case-insensitive. Comparing the raw string meant the port-less spelling of
 * the hosted relay missed the built-in pin and silently fell back to trusting
 * whatever answered first.
 */
export function relayKey(relay: string): string {
	try {
		const { host, port } = parseRelayAddress(relay)
		return `${host.toLowerCase().replace(/\.$/, "")}:${port}`
	} catch {
		return relay.trim().toLowerCase()
	}
}

/**
 * The fingerprint a relay must present: the configured pin, else the built-in
 * one for the hosted relay, else whatever was remembered on first contact.
 */
export function expectedRelayFingerprint(
	config: TunnelConfig,
	relay: string,
	known: { relay: string; fingerprint: string } | undefined,
): string | undefined {
	const configured = config.relayHostKey?.trim()
	if (configured) return configured
	const key = relayKey(relay)
	if (key === relayKey(DEFAULT_TUNNEL_RELAY)) return DEFAULT_TUNNEL_RELAY_HOST_KEY
	return known && relayKey(known.relay) === key ? known.fingerprint : undefined
}

/** Port the phone forwards to locally; matches the CLI's default UI port so the docs read the same everywhere. */
const LOCAL_FORWARD_PORT = 8686

/** The relay ignores it and the embedded server authenticates by key, but SSH apps demand one. */
const TUNNEL_USERNAME = "simplex"

/**
 * What this side offers the relay for key exchange and compression; ssh2's
 * defaults stand for the rest.
 *
 * The far side chooses among what a client offers, so a relay could otherwise
 * pick the most expensive exchange on the list, or turn compression on, and
 * that work runs on the thread that prices and fills orders.
 */
const RELAY_ALGORITHMS: Algorithms = {
	kex: ["curve25519-sha256", "curve25519-sha256@libssh.org", "ecdh-sha2-nistp256"],
	compress: ["none"],
}

/** What status says when the far side ended the connection with a DISCONNECT, whatever text came with it. */
const RELAY_CLOSED = "The relay closed the connection"

/** How much of the text a DISCONNECT carried goes into the log. */
const RELAY_TEXT_MAX = 200

/**
 * How long the embedded server goes on answering after a device is revoked.
 * With nothing else paired a revoked device would be dropped unread, and
 * could not tell that it is no longer paired from a solver that is offline.
 */
const REVOKED_DEVICE_ANSWER_MS = 10 * 60_000

/** `[simplex.tunnel]` in the config file. */
export interface TunnelConfig {
	/**
	 * Makes the embedded SSH server reachable from the internet. Left out, it is
	 * off under the CLI and on under the desktop app.
	 */
	enabled?: boolean
	/** `host[:port]`; port defaults to 443. */
	relay?: string
	/** `SHA256:…` fingerprint of the relay host key. Without it the key seen on first contact is pinned. */
	relayHostKey?: string
}

/** What the UI server needs from a tunnel, whatever runs behind it. */
export interface TunnelControls {
	status(): TunnelStatusDto
	/** Applies a new enabled flag and/or relay address; reconnects as needed. */
	configure(update: { enabled?: boolean; relay?: string }): Promise<void>
	/** Pairs the public key a device made for itself. Simplex never makes or holds a device's private key. */
	addDevice(label: string, publicKey: string): TunnelNewDeviceDto
	removeDevice(fingerprint: string): boolean
	/**
	 * Issues the code a device scans to pair its own key, replacing any code
	 * issued before. Throws until the tunnel is connected.
	 */
	offerPairing(): TunnelPairingCodeDto
	/** Withdraws the pairing code that lapses at `expiresAt`. False, leaving any other standing, when it is not out. */
	cancelPairing(expiresAt: number): boolean
}

export interface TunnelServiceOptions {
	/** The CLI data directory; keys live under `<dataDir>/tunnel/`. */
	dataDir: string
	config?: TunnelConfig
	/**
	 * What `enabled` means when the config leaves it out. The desktop app sets
	 * this, so a phone can be paired without a setting to find first; an
	 * `enabled = false` already in the config still keeps remote access off.
	 */
	enabledByDefault?: boolean
	/** Where the UI server is bound; the only place device sessions may reach. */
	uiTarget: () => { host: string; port: number }
	/**
	 * Hands an accepted device channel to the UI server in this process. Returns
	 * false when there is no UI to serve. Without it the tunnel has nowhere to
	 * deliver, so channels are refused.
	 */
	deliver?: (socket: Duplex, origin: { ip: string; port: number }) => boolean
	/** Test hook: bounds the reconnect delay. */
	maxBackoffMs?: number
	/** Test hook: the clock the answer window after a revocation is measured on. */
	now?: () => number
}

/** The start of a label that fits in `max`, cut between characters and never inside one. */
function cutLabel(label: string, max: number): string {
	let cut = ""
	for (const char of label) {
		if (cut.length + char.length > max) break
		cut += char
	}
	return cut.trimEnd()
}

/** Parses `host[:port]`, IPv6 in brackets, default port 443. */
export function parseRelayAddress(text: string): { host: string; port: number } {
	const trimmed = text.trim()
	if (!trimmed) throw new Error("Relay address is required")
	const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(trimmed)
	let host: string
	let portText: string | undefined
	if (bracketed) {
		;[, host, portText] = bracketed
	} else {
		const colon = trimmed.lastIndexOf(":")
		// A bare IPv6 literal has several colons and no port; anything with one colon is host:port.
		if (colon > 0 && trimmed.indexOf(":") === colon) {
			host = trimmed.slice(0, colon)
			portText = trimmed.slice(colon + 1)
		} else {
			host = trimmed
		}
	}
	if (!host || /[\s/@]/.test(host)) throw new Error(`Relay address '${text}' is not host[:port]`)
	const port = portText === undefined ? 443 : Number(portText)
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Relay port '${portText}' is out of range`)
	return { host, port }
}

/**
 * Keeps one outbound SSH session to the relay and asks it for a remote
 * forward. Every connection the relay hands back is a phone: it goes straight
 * into the embedded SSH server, never onto a local port. Nothing here can
 * affect filling: a tunnel failure is logged, retried with backoff, and
 * otherwise ignored.
 */
export class TunnelService implements TunnelControls {
	private readonly logger = getLogger("tunnel")
	private readonly keys: TunnelKeyStore
	private readonly operatorKey: StoredKey
	private readonly hostKey: StoredKey
	private readonly server: EmbeddedSshServer
	private readonly pairingCodes = new PairingCodes()
	private readonly maxBackoffMs: number
	private config: TunnelConfig
	private client?: SshClientType
	/** Relay connections this side has closed itself, as distinct from ones the relay dropped. */
	private readonly givenUp = new WeakSet<SshClientType>()
	private state: TunnelState = "disabled"
	private port?: number
	private relayFingerprint?: string
	private connectedAt?: number
	private lastError?: string
	/** Why the last device to present the pairing code was not paired, when that was this side's doing. */
	private pairingError?: string
	private attempt = 0
	private reconnectTimer?: NodeJS.Timeout
	private stopped = false
	/** Set by `verifyRelay` so the generic "verification failed" error does not replace the specific message. */
	private pinMismatch = false
	/** A first-contact fingerprint seen during key exchange, written only once the handshake succeeds. */
	private pendingPin?: string
	/** Until when a device revoked a moment ago is still answered, so that it is refused rather than dropped. */
	private answersRevokedUntil = 0

	constructor(private readonly opts: TunnelServiceOptions) {
		this.config = { ...opts.config }
		this.maxBackoffMs = opts.maxBackoffMs ?? 60_000
		this.keys = new TunnelKeyStore(opts.dataDir)
		this.operatorKey = this.keys.operatorKey()
		this.hostKey = this.keys.hostKey()
		this.server = new EmbeddedSshServer({
			hostKey: this.hostKey.privateKey,
			isAuthorized: (fingerprint) => this.keys.isAuthorized(fingerprint),
			pairing: {
				accepts: (token) => this.pairingCodes.accepts(token),
				redeem: (token, publicKey, name) => this.redeemPairingCode(token, publicKey, name),
				withdraw: (token) => this.withdrawPairingCode(token),
			},
			target: opts.uiTarget,
			deliver: (socket, origin) => (opts.deliver ? opts.deliver(socket, origin) : false),
			deviceLabel: (fingerprint) => this.deviceLabel(fingerprint),
			reachable: () => this.reachable(),
		})
	}

	/**
	 * Whether a stream is worth reading: a device is paired, a pairing code is
	 * out, or a device was revoked in the last ten minutes and is owed its
	 * refusal. Otherwise the embedded server reads nothing the relay hands it,
	 * so a solver nobody is paired with does no key exchange for a stranger.
	 */
	private reachable(): boolean {
		if (this.pairingCodes.outstanding() !== undefined) return true
		if (this.now() < this.answersRevokedUntil) return true
		try {
			return this.keys.hasDevices()
		} catch (err) {
			// Asked from inside the relay client's packet handling, where an
			// exception would drop the relay connection. A list that cannot be
			// read authorizes nobody either.
			this.logger.debug({ err }, "Cannot read the paired devices; tunnel streams are dropped unread")
			return false
		}
	}

	/** The name a paired device is listed under, for whoever logs what it does. */
	private deviceLabel(fingerprint: string): string | undefined {
		try {
			return this.keys.devices().find((device) => device.fingerprint === fingerprint)?.label
		} catch (err) {
			// Asked as a device opens a channel, inside the relay client's packet
			// handling. A name that cannot be read is no reason to drop the session.
			this.logger.debug({ err }, "Cannot read the paired devices; the device goes unnamed")
			return undefined
		}
	}

	get relay(): string {
		return this.config.relay?.trim() || DEFAULT_TUNNEL_RELAY
	}

	/**
	 * Whatever the config holds under `enabled`, only a real `true` turns remote
	 * access on. A config file can hold anything there, and a quoted "false" is
	 * a string like any other: it must not open the solver to the internet. Left
	 * out, it is as `enabledByDefault` says.
	 */
	get enabled(): boolean {
		return this.config.enabled === undefined ? this.opts.enabledByDefault === true : this.config.enabled === true
	}

	/** Connects when enabled; a no-op otherwise. Safe to call once at boot. */
	start(): void {
		this.stopped = false
		if (!this.enabled) {
			this.state = "disabled"
			return
		}
		this.connect()
	}

	async stop(): Promise<void> {
		this.stopped = true
		this.clearReconnect()
		this.disconnect()
		this.server.close()
		this.state = this.enabled ? "disconnected" : "disabled"
	}

	status(): TunnelStatusDto {
		return {
			enabled: this.enabled,
			...(this.opts.enabledByDefault ? { enabledByDefault: true } : {}),
			state: this.state,
			relay: this.relay,
			relayFingerprint:
				this.relayFingerprint ??
				expectedRelayFingerprint(this.config, this.relay, this.knownRelayFor(this.relay)),
			port: this.port,
			connectedAt: this.connectedAt,
			lastError: this.lastError,
			hostFingerprint: this.hostKey.fingerprint,
			operatorFingerprint: this.operatorKey.fingerprint,
			devices: this.keys
				.devices()
				.map((device) => toDeviceDto(device, this.server.isDeviceConnected(device.fingerprint))),
			activeConnections: this.server.connections,
			connection: this.connection(),
			pairing: this.pairingCodes.outstanding(),
			pairingError: this.pairingError,
		}
	}

	/** What a phone's SSH app needs; the same shape whether read from status or returned by pairing. */
	private connection(): TunnelConnectionDto {
		let host = this.relay
		try {
			host = parseRelayAddress(this.relay).host
		} catch {
			// A malformed relay in the config still shows something readable;
			// connecting reports the parse error separately.
		}
		// The forward has to name the address the embedded server will accept, which
		// is the address the UI is actually bound to. Naming 127.0.0.1 whatever the
		// bind would tell the operator to open a forward that `isTarget` refuses,
		// on every bind that is not loopback.
		const ui = this.opts.uiTarget()
		return {
			host,
			port: this.port,
			username: TUNNEL_USERNAME,
			hostFingerprint: this.hostKey.fingerprint,
			localForward: `${LOCAL_FORWARD_PORT}:${ui.host}:${ui.port}`,
		}
	}

	async configure(update: { enabled?: boolean; relay?: string }): Promise<void> {
		if (update.relay !== undefined) parseRelayAddress(update.relay)
		const relayChanged = update.relay !== undefined && relayKey(update.relay) !== relayKey(this.relay)
		const next: TunnelConfig = { ...this.config }
		if (update.enabled !== undefined) next.enabled = update.enabled
		if (update.relay !== undefined) next.relay = update.relay.trim()
		// A configured pin belongs to the relay it was written for. Carrying it to
		// a new relay makes every connection fail the check, with an error telling
		// the operator to delete a file that is not even consulted on that path.
		if (relayChanged && next.relayHostKey) {
			this.logger.warn(
				{ relay: next.relay, pin: next.relayHostKey },
				"Relay changed; dropping the host key pin set for the previous relay",
			)
			next.relayHostKey = undefined
		}
		this.config = next
		if (!this.enabled) {
			this.clearReconnect()
			this.disconnect()
			this.state = "disabled"
			this.lastError = undefined
			return
		}
		if (relayChanged || !this.client) {
			this.clearReconnect()
			this.disconnect()
			this.attempt = 0
			this.lastError = undefined
			this.connect()
		}
	}

	addDevice(label: string, publicKey: string): TunnelNewDeviceDto {
		const device = this.keys.addDevice(label, publicKey)
		this.pairingError = undefined
		this.logger.info(
			{ label: device.label, fingerprint: device.fingerprint },
			"Paired a new device for remote access",
		)
		return { device: toDeviceDto(device, false), publicKey: device.publicKey, connection: this.connection() }
	}

	offerPairing(): TunnelPairingCodeDto {
		const { host, port, hostFingerprint } = this.connection()
		// The code names the port the relay leased, so until there is one there is
		// nothing for a device to scan.
		if (this.state !== "connected" || port === undefined) {
			throw new Error("Remote access is not connected yet, so there is nothing for a device to reach")
		}
		const ui = this.opts.uiTarget()
		const { token, expiresAt } = this.pairingCodes.issue()
		this.pairingError = undefined
		this.logger.info({ expiresAt }, "Issued a remote-access pairing code")
		return {
			expiresAt,
			expiresInMs: PAIRING_CODE_TTL_MS,
			code: encodePairingCode({ host, port, hostFingerprint, apiHost: ui.host, apiPort: ui.port }, token),
		}
	}

	cancelPairing(expiresAt: number): boolean {
		return this.pairingCodes.withdraw(expiresAt)
	}

	/**
	 * Spends the pairing code on a key that has just proved itself to the SSH
	 * server, and authorizes it under the name the device gave for itself. The
	 * code is spent only once the key is stored, so a device can present it again
	 * after a write that failed. Never throws: it runs inside a login, where an
	 * exception would be the filler's.
	 */
	private redeemPairingCode(token: string, publicKey: string, name: string): boolean | "unstored" {
		if (!this.pairingCodes.accepts(token)) return false
		try {
			const device = this.keys.addDevice(this.unusedLabel(name), publicKey)
			this.pairingCodes.redeem(token)
			this.pairingError = undefined
			this.logger.info(
				{ label: device.label, fingerprint: device.fingerprint, pairingCode: true },
				"Paired a new device for remote access",
			)
			return true
		} catch (err) {
			this.pairingError = `A device presented the pairing code, but its key could not be saved: ${err instanceof Error ? err.message : String(err)}`
			this.logger.error({ label: name, err }, "Could not store the key of a device that presented the pairing code")
			return "unstored"
		}
	}

	/**
	 * The name a device that pairs with a code is listed under: the one it gave
	 * for itself, or that name with the next free number when a paired device
	 * already has it, or one that reads the same. Two phones of one model call
	 * themselves the same thing, and the list is where their owner picks which
	 * one to revoke. A key pasted in the dashboard is not renamed: its label is
	 * what the operator typed.
	 */
	private unusedLabel(name: string): string {
		const taken = new Set(this.keys.devices().map((device) => labelAsRead(device.label)))
		if (!taken.has(labelAsRead(name))) return name
		for (let number = 2; ; number++) {
			const suffix = ` ${number}`
			const numbered = `${cutLabel(name, DEVICE_LABEL_MAX - suffix.length)}${suffix}`
			if (!taken.has(labelAsRead(numbered))) return numbered
		}
	}

	/**
	 * Withdraws the pairing code a device that is already paired has logged in
	 * with. Only the outstanding code: an old one presented again leaves a
	 * newer code standing.
	 */
	private withdrawPairingCode(token: string): void {
		// Spending the code is how it is withdrawn; nothing is paired with it.
		if (!this.pairingCodes.redeem(token)) return
		this.logger.info("Withdrew the pairing code: a device that is already paired presented it")
	}

	removeDevice(fingerprint: string): boolean {
		const removed = this.keys.removeDevice(fingerprint)
		if (!removed) return false
		this.answersRevokedUntil = this.now() + REVOKED_DEVICE_ANSWER_MS
		// Revoking blocks the next login; this ends the sessions already open on
		// that key, which is the point of revoking a device you no longer hold.
		const closed = this.server.disconnectDevice(fingerprint)
		this.logger.warn({ fingerprint, closedSessions: closed }, "Revoked a remote-access device")
		return true
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now()
	}

	private connect(): void {
		if (this.stopped || this.client) return
		let target: { host: string; port: number }
		try {
			target = parseRelayAddress(this.relay)
		} catch (err) {
			this.state = "error"
			this.lastError = err instanceof Error ? err.message : String(err)
			return
		}
		this.state = this.attempt === 0 ? "connecting" : "reconnecting"
		this.pinMismatch = false
		// What the last handshake saw belongs to that handshake. One that never
		// came up proved nothing, and a key left over from it would be pinned
		// under whichever relay came up next.
		this.pendingPin = undefined
		this.relayFingerprint = undefined
		const client = new SshClient()
		this.client = client
		const relay = this.relay

		client.on("ready", () => {
			this.pinOnReady(relay)
			client.forwardIn("0.0.0.0", 0, (err, port) => {
				// ssh2 fails a request still open when its connection closes, and a
				// relay can answer one late. On a connection this side has given up
				// neither says anything about remote access as it is now: it is off,
				// or on another connection.
				if (this.givenUp.has(client)) return
				if (err) {
					this.lastError = `Relay refused the port forward: ${err.message}`
					this.logger.warn({ relay, err }, "Relay refused the port forward")
					client.end()
					return
				}
				this.attempt = 0
				this.port = port
				this.connectedAt = Date.now()
				this.lastError = undefined
				this.state = "connected"
				this.logger.info({ relay, port }, "Remote access tunnel is up")
			})
		})

		client.on("tcp connection", (details, accept, reject) => {
			// A relay connection that has been given up goes on raising these for as
			// long as the relay keeps it open, so only the current one is heard, and
			// only while remote access is on.
			if (this.stopped || this.client !== client || !this.enabled) return reject()
			// The relay writes this string. It becomes a log field and the key the
			// embedded server counts a source by, so it has to be an address, and
			// one without a zone: that names an interface on the far side's own
			// machine, and may be any text of any length.
			//
			// It also has to be the device's own address. simplex-tunnel sends the
			// peer it accepted, or behind a proxy the source in the PROXY header its
			// `proxy_protocol_from` setting makes it read. A relay that sent a
			// proxy's address would make every device one source, sharing one limit.
			if (isIP(details.srcIP) === 0 || details.srcIP.includes("%")) return reject()
			const channel: ClientChannel = accept()
			this.server.inject(channel, { ip: details.srcIP, port: details.srcPort })
		})

		client.on("error", (err) => {
			// A connection this side gave up fails as its socket goes, a moment after
			// the status was cleared. That is no fault of remote access as it is now.
			if (this.givenUp.has(client) || this.client !== client) {
				this.logger.debug({ relay, err: err.message.slice(0, RELAY_TEXT_MAX) }, "Closed tunnel connection error")
				return
			}
			// ssh2 gives an error a numeric code only when it stands for a
			// DISCONNECT message. The text of one is the far side's to choose, and
			// one can arrive before the host key has been checked, so it is not
			// shown as the reason remote access is down: status gets a sentence of
			// ours, and the log gets the start of the text under a name that says
			// whose it is.
			if (typeof (err as { code?: unknown }).code === "number") {
				if (!this.pinMismatch) this.lastError = RELAY_CLOSED
				this.logger.warn(
					{ relay, err: RELAY_CLOSED, relayText: err.message.slice(0, RELAY_TEXT_MAX) },
					"Tunnel connection error",
				)
				return
			}
			if (!this.pinMismatch) this.lastError = err.message
			this.logger.warn({ relay, err: err.message }, "Tunnel connection error")
		})

		client.on("close", () => {
			if (this.client !== client) return
			this.client = undefined
			this.port = undefined
			this.connectedAt = undefined
			this.pairingCodes.cancel()
			if (this.stopped || !this.enabled) {
				this.state = this.enabled ? "disconnected" : "disabled"
				return
			}
			this.scheduleReconnect()
		})

		client.connect({
			host: target.host,
			port: target.port,
			username: TUNNEL_USERNAME,
			privateKey: this.operatorKey.privateKey,
			keepaliveInterval: 15_000,
			keepaliveCountMax: 3,
			readyTimeout: 30_000,
			algorithms: RELAY_ALGORITHMS,
			hostVerifier: (key: Buffer) => this.verifyRelay(relay, key),
		})
	}

	/**
	 * Pins the relay: a configured fingerprint wins; otherwise the key seen on
	 * first contact with this relay address is remembered and enforced after.
	 * A mismatch is refused loudly rather than retried quietly.
	 */
	private verifyRelay(relay: string, key: Buffer): boolean {
		const seen = fingerprintOf(key)
		const expected = expectedRelayFingerprint(this.config, relay, this.knownRelayFor(relay))
		if (expected && expected !== seen) {
			this.pinMismatch = true
			this.lastError = `Relay host key mismatch: expected ${expected}, got ${seen}. Set [simplex.tunnel] relayHostKey or delete tunnel/known_relay if the relay was rebuilt.`
			this.logger.error({ relay, expected, seen }, "Relay host key mismatch, refusing to connect")
			return false
		}
		// Nothing is written here. ssh2 calls this while handling KEXDH_REPLY,
		// before the host key's signature over the exchange hash is checked, so a
		// key pinned at this point is only a key someone claimed — an injected
		// reply would be trusted for good even though the handshake then fails.
		// The pin is committed once the session is up, in `pinOnReady`.
		if (!expected) this.pendingPin = seen
		this.relayFingerprint = seen
		return true
	}

	/** Commits a first-contact pin, now that the relay has proved it holds the key. */
	private pinOnReady(relay: string): void {
		const seen = this.pendingPin
		this.pendingPin = undefined
		if (!seen) return
		this.keys.rememberRelay(relayKey(relay), seen)
		this.logger.info({ relay, fingerprint: seen }, "Pinned the relay host key on first contact")
	}

	/** A stored pin for this relay, by normalised address, falling back to the raw spelling files written before normalisation used. */
	private knownRelayFor(relay: string): { relay: string; fingerprint: string } | undefined {
		return this.keys.knownRelay(relayKey(relay)) ?? this.keys.knownRelay(relay.trim())
	}

	private scheduleReconnect(): void {
		this.state = "reconnecting"
		const delay = Math.min(1000 * 2 ** Math.min(this.attempt, 10), this.maxBackoffMs)
		this.attempt++
		this.logger.info({ delayMs: delay, attempt: this.attempt }, "Tunnel down, reconnecting")
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined
			this.connect()
		}, delay)
	}

	private clearReconnect(): void {
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
		this.reconnectTimer = undefined
	}

	private disconnect(): void {
		const client = this.client
		this.client = undefined
		this.port = undefined
		this.connectedAt = undefined
		// The key a relay showed is this connection's. Without one, status goes by
		// the pin held for the configured relay, which may now be another relay.
		this.relayFingerprint = undefined
		// A pairing code names the port this connection leased. Once that is gone
		// the code leads nowhere, and the next connection may be to another relay.
		this.pairingCodes.cancel()
		this.pairingError = undefined
		if (client) this.givenUp.add(client)
		// destroy(), not end(): end() sends a DISCONNECT and then waits for the
		// relay to close its half, and until it does every device session on the
		// connection stays up.
		client?.destroy()
		// ssh2 leaves a socket alone once it has been ended, which a relay can
		// bring about by sending a DISCONNECT of its own, so the sessions are
		// closed here as well and do not depend on that socket.
		this.server.disconnectAll()
	}
}

function toDeviceDto(
	device: { fingerprint: string; label: string; publicKey: string; addedAt: number },
	connected: boolean,
): TunnelDeviceDto {
	const canConnect = deviceKeyRefusal({ type: device.publicKey.split(" ")[0] }) === undefined
	return { fingerprint: device.fingerprint, label: device.label, addedAt: device.addedAt, connected, canConnect }
}
