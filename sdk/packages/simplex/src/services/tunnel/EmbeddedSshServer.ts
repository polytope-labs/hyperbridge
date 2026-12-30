import { isIP, type Socket } from "node:net"
import { Duplex } from "node:stream"
import ssh2, { type Connection, type Server as SshServerType } from "ssh2"
import { getLogger } from "../Logger"
import { isLoopbackHost, markDevice, markProvenance } from "../server/http-util"
import { deviceKeyRefusal, fingerprintOf } from "./keys"
import { pairingLoginOf } from "./pairing"

// ssh2 is CommonJS: named imports resolve under vitest's transform but not in
// the ESM binary, where Node cannot see them statically.
const { Server: SshServer, utils } = ssh2

export interface EmbeddedSshServerOptions {
	/** OpenSSH-format private key; its fingerprint is what the phone pins. */
	hostKey: string
	/** Whether a device key (by SHA256 fingerprint) may open the UI. Consulted on every attempt, so revocation is immediate. */
	isAuthorized: (fingerprint: string) => boolean
	/**
	 * Pairs a key nobody has authorized, when its login presents the outstanding
	 * pairing code. Without it only authorized keys get in.
	 */
	pairing?: {
		/** Whether `token` is the outstanding code. Asked for a key's probe, so it must not spend the code. */
		accepts: (token: string) => boolean
		/**
		 * Spends the code on a key that has just proved itself with a signature,
		 * and authorizes that key under `name`, what the device calls itself.
		 * `publicKey` is its `<type> <base64>` line. False when the code is no
		 * longer outstanding; "unstored" when the key could not be saved, which is
		 * no fault of the device and leaves the code standing.
		 */
		redeem: (token: string, publicKey: string, name: string) => boolean | "unstored"
		/**
		 * Told the code a key that is already authorized has logged in with, once
		 * its signature has been checked, so the code can be withdrawn if it is
		 * the outstanding one: it has reached a device, and left standing it
		 * would pair whoever came by it next. Left out, the code stays as it is.
		 */
		withdraw?: (token: string) => void
	}
	/** Where `direct-tcpip` channels may go: the UI server, and nothing else. Resolved per channel so a late bind still works. */
	target: () => { host: string; port: number }
	/**
	 * Hands an accepted channel to the UI server inside this process. Delivering
	 * it directly rather than dialling loopback means the UI can tell a tunnelled
	 * request from one the operator made at the keyboard, which is what keeps a
	 * paired device from managing remote access itself.
	 */
	deliver: (socket: Duplex, origin: Origin) => boolean
	/**
	 * The name a paired device is listed under, by the fingerprint of its key.
	 * Asked as each channel is accepted, and stamped on the channel beside the
	 * fingerprint so the UI server can say which device a request came from.
	 * Left out, or for a key it has no name for, the name is empty.
	 */
	deviceLabel?: (fingerprint: string) => string | undefined
	/**
	 * Whether any key could log in right now. Asked once for each inbound
	 * stream, ahead of the pace, so it has to be cheap. While it is false a
	 * stream is destroyed unread, which keeps a server nobody has paired with
	 * from doing a key exchange for whoever finds its port. Left out, every
	 * stream is read.
	 */
	reachable?: () => boolean
	/** Milliseconds a connection may spend unauthenticated. */
	authTimeoutMs?: number
	/** Milliseconds a stream may take to send its SSH identification line, which a client does at once. */
	identTimeoutMs?: number
	/** Failed attempts before the connection is dropped. */
	maxAuthFailures?: number
	/**
	 * Failed attempts from one source inside `sourceWindowMs` before a new
	 * connection from it gets a single attempt and `strictAuthTimeoutMs`. A
	 * login that succeeds clears the count. A source is an IPv4 address, or the
	 * first 64 bits of an IPv6 one: see `sourceOf`.
	 */
	maxFailuresPerSource?: number
	sourceWindowMs?: number
	/** Milliseconds a connection from a source over `maxFailuresPerSource` may spend unauthenticated. */
	strictAuthTimeoutMs?: number
	/**
	 * Streams that may be open at once, logged in or not, from every source
	 * together. One that arrives past it takes the place of one that has not
	 * logged in. The relay has to allow more than this: see `MAX_STREAMS`.
	 */
	maxStreams?: number
	/** The same, for one source. */
	maxStreamsPerSource?: number
	/**
	 * Sources remembered for `trustedSourceMs` after a login that succeeded. No
	 * stream from one is closed to make room for a stranger's, and the pace of
	 * every source together does not apply to them, so strangers cannot use up
	 * what a paired device needs to get back in. The limits on one source still
	 * do: an address can be shared.
	 */
	maxTrustedSources?: number
	trustedSourceMs?: number
	/**
	 * New streams taken in one burst from every source together; past it they
	 * are taken at `streamsPerSecond` and the rest are destroyed unread.
	 */
	streamBurst?: number
	streamsPerSecond?: number
	/** The same pacing for one source. */
	streamBurstPerSource?: number
	streamsPerSecondPerSource?: number
	/**
	 * Sources remembered for pacing, and as many again for failed logins. Past
	 * it the source heard from longest ago is forgotten.
	 */
	maxTrackedSources?: number
	/** Test hook: the clock the pacing, the failed-login window and the limits on log lines read. */
	now?: () => number
}

/**
 * Default ceiling on each per-source table. Each entry is one source, so peers
 * arriving from one network after another could otherwise add one forever.
 * Eviction is oldest-touched-first, which drops the sources that stopped
 * trying.
 */
const MAX_TRACKED_SOURCES = 10_000

/**
 * Streams held open at once, logged in or not: in all, and from one source.
 *
 * The relay limits one operator's port too, and its limits come first. Unless
 * it is told otherwise simplex-tunnel holds 32 connections, 4 of them from one
 * source, and refuses the newest one past either, so that one never gets here.
 * With limits as high as the relay's own, strangers who take all its places
 * would keep every device out and nothing here would notice. These are lower:
 * a connection is closed here while the relay still has a place for the next.
 * It counts a session like any other connection, so they do as well.
 */
const MAX_STREAMS = 24
const MAX_STREAMS_PER_SOURCE = 3

/** How often the per-source tables are swept for entries that aged out. */
const SWEEP_INTERVAL_MS = 60_000

/** How often, at most, a line is written about streams destroyed unread. */
const REFUSAL_REPORT_INTERVAL_MS = 60_000

/** Lines about refused logins written at warn in one `LOGIN_WARNING_WINDOW_MS`, from every source together. */
const LOGIN_WARNINGS_PER_WINDOW = 20
const LOGIN_WARNING_WINDOW_MS = 60_000

/**
 * Key exchange this server will accept.
 *
 * ssh2 negotiates by the *client's* preference order, so an unauthenticated
 * peer picks the algorithm, and the exchange runs synchronously on the event
 * loop that also prices and fills orders. The list is therefore the cheap
 * exchanges only: Curve25519 under both of its names, and ECDH over P-256 for
 * a client that lacks it. Every current SSH app offers one of the three. The
 * larger curves and the finite-field groups cost more for each handshake, so a
 * client that offers nothing else cannot connect.
 */
const KEX_ALGORITHMS = ["curve25519-sha256", "curve25519-sha256@libssh.org", "ecdh-sha2-nistp256"] as const

/**
 * No compression. `none` is the one method every SSH client must offer, so
 * nothing needs another to connect, and ssh2 inflates on the event loop,
 * letting one packet expand to as much as a buffer can hold.
 */
const COMPRESSION_ALGORITHMS = ["none"] as const

/**
 * How long a DISCONNECT is given to reach a well-behaved peer before the
 * stream it travels on is destroyed. Long enough for the reason to arrive,
 * short enough that a peer ignoring it holds nothing for long.
 */
const HANGUP_GRACE_MS = 250

/**
 * The stream ssh2 runs one connection over, standing between it and the
 * stream the relay handed over.
 *
 * Destroying a relay channel only asks the far side to close it, and the
 * channel goes on delivering until that side answers. A peer that never
 * answers would keep its session, and the dashboard connections inside it,
 * for as long as it liked. This stream is closed by this side alone:
 * destroying it tells ssh2 the connection is gone, which frees the session
 * and closes every channel in it, and whatever the far side sends afterwards
 * is read and thrown away.
 */
class TunnelStream extends Duplex {
	/** What ssh2 reads off a socket to say where a connection came from. */
	readonly remoteAddress: string
	readonly remotePort: number
	readonly remoteFamily: "IPv4" | "IPv6"
	private readonly detach: () => void
	/** How long the stream underneath is left to carry what was already written to it. */
	private graceMs = 0

	constructor(
		private readonly source: Duplex,
		origin: Origin,
		private readonly onStuck: (err: unknown) => void,
	) {
		// Not half-open: once the far side has ended the stream there is no
		// session left to write to, so this side ends with it.
		super({ allowHalfOpen: false })
		this.remoteAddress = origin.ip
		this.remotePort = origin.port
		this.remoteFamily = origin.ip.includes(":") ? "IPv6" : "IPv4"
		const forward = (chunk: Buffer) => {
			if (!this.push(chunk)) source.pause()
		}
		const finish = () => {
			this.push(null)
		}
		const gone = () => {
			this.destroy()
		}
		source.on("data", forward)
		source.once("end", finish)
		source.once("close", gone)
		// Stays on for as long as the stream underneath lives, which can be longer
		// than this one: an 'error' nobody hears is an uncaught exception in the
		// filler process.
		source.on("error", (err: Error) => {
			this.destroy(err)
		})
		this.detach = () => {
			source.off("data", forward)
			source.off("end", finish)
			source.off("close", gone)
		}
		// ssh2 ends its socket whenever it gives a connection up (a DISCONNECT
		// either way, a protocol error, a peer that stopped answering) and then
		// goes on reading whatever still arrives. Once this side has nothing more
		// to say on the stream it hears nothing more on it either.
		this.once("finish", () => this.hangUp(HANGUP_GRACE_MS))
	}

	/**
	 * Closes this stream now, and leaves the one underneath `graceMs` to carry
	 * what was already written to it before it is destroyed as well.
	 */
	hangUp(graceMs: number): void {
		this.graceMs = graceMs
		this.destroy()
	}

	_read(): void {
		this.source.resume()
	}

	_write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		// Handed straight on, never queued here: whatever ssh2 wrote last, a
		// DISCONNECT included, is already with the stream underneath when this
		// one is destroyed.
		try {
			this.source.write(chunk)
		} catch (err) {
			callback(err instanceof Error ? err : new Error(String(err)))
			return
		}
		callback()
	}

	_final(callback: (error?: Error | null) => void): void {
		this.endSource()
		callback()
	}

	_destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		this.detach()
		// Nothing listens for data now, so a stream that goes on delivering is
		// drained as it arrives and holds none of it.
		this.source.resume()
		if (this.graceMs > 0 && error === null) {
			this.endSource()
			const timer = setTimeout(() => this.destroySource(), this.graceMs)
			timer.unref?.()
		} else {
			this.destroySource()
		}
		callback(error)
	}

	private endSource(): void {
		try {
			this.source.end()
		} catch (err) {
			this.onStuck(err)
		}
	}

	/**
	 * Often called from a timer, outside any request, where a stream whose
	 * `destroy()` throws would take the filler process with it: the one thing
	 * remote access must never do.
	 */
	private destroySource(): void {
		try {
			this.source.destroy()
		} catch (err) {
			this.onStuck(err)
		}
	}
}

/**
 * One stream that has not logged in yet, and the deadline armed over it. ssh2
 * only tells us about a connection once the peer has sent a complete SSH
 * identification line, so a peer that sends a partial line (or nothing) would
 * otherwise never be seen, never be timed out, and never be counted.
 */
interface StreamGuard {
	stream: TunnelStream
	/** What the per-source tables count the stream's address under. */
	source: string
	/** Whether the source was over its failed-login limit when the stream arrived. */
	strict: boolean
	timer?: NodeJS.Timeout
	/** Runs until the peer has sent its identification line. */
	identTimer?: NodeJS.Timeout
	authenticated: boolean
}

/** One source's failed logins. */
interface SourceFailures {
	/**
	 * When the recent ones were, newest last. Never more than the limit: that
	 * many inside the window is all the limit asks about, so a source that goes
	 * on failing costs no more to remember or to count.
	 */
	hits: number[]
	/** When the line about this source reaching its limit was last written. */
	warnedAt?: number
}

/**
 * The most of a name a peer chose that goes into the log or a refusal's
 * reason. The names it stands in for are a few dozen characters at most.
 */
const PEER_NAME_MAX = 64

/** A token bucket: what was left in it as of `at`. */
interface Bucket {
	tokens: number
	at: number
}

/** Brings a bucket up to date and says whether it holds a whole token. */
function refill(bucket: Bucket, now: number, burst: number, perSecond: number): boolean {
	// A clock that steps backwards adds nothing; it never takes tokens away.
	const elapsed = Math.max(0, now - bucket.at)
	bucket.tokens = Math.min(burst, bucket.tokens + (elapsed * perSecond) / 1000)
	bucket.at = now
	return bucket.tokens >= 1
}

/**
 * What the per-source tables count an address under. An IPv4 address is its
 * own source, also when it arrives written as IPv6 (`::ffff:203.0.113.7`). Any
 * other IPv6 address counts as its first 64 bits: a network is handed those
 * whole, so whoever has one address there can use any other. Text that is not
 * an address is counted as it stands.
 */
function sourceOf(ip: string): string {
	if (isIP(ip) !== 6) return ip
	// A zone names an interface, not a network. A dotted quad at the end is the
	// last two groups written as IPv4.
	let text = ip.split("%")[0]
	const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
	if (quad !== null) {
		const [a, b, c, d] = quad.slice(1).map(Number)
		text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
	}
	const [head, tail] = text.split("::")
	const left = head === "" ? [] : head.split(":")
	const right = tail === undefined || tail === "" ? [] : tail.split(":")
	const gap = tail === undefined ? 0 : 8 - left.length - right.length
	const groups = [...left, ...new Array<string>(gap).fill("0"), ...right].map((group) => Number.parseInt(group, 16))
	if (groups[5] === 0xffff && groups.slice(0, 5).every((group) => group === 0)) {
		return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
	}
	return `${groups
		.slice(0, 4)
		.map((group) => group.toString(16))
		.join(":")}::/64`
}

/** Why a stream is destroyed without being read. */
type Refusal = "pace" | "unreachable"

const REFUSAL_REASONS: Record<Refusal, string> = {
	pace: "streams are arriving faster than they are taken",
	unreachable: "no device is paired and no pairing code is outstanding",
}

function ignoreError(): void {}

/** Where a forwarded connection originally came from, as the relay reports it. */
export interface Origin {
	ip: string
	port: number
}

/**
 * The SSH server the phone's session terminates in. It never listens on a
 * port: every connection arrives through the relay as a forwarded channel and
 * is injected here.
 *
 * Its whole job is to be a locked door with one keyhole. Public-key auth
 * against the paired device keys, no shells, exec, PTYs, subsystems, agent or
 * X11, and `direct-tcpip` only to the UI bind. Anyone who scans the relay can
 * reach this code, so it has to be that narrow.
 */
export class EmbeddedSshServer {
	private readonly server: SshServerType
	private readonly logger = getLogger("tunnel")
	private readonly now: () => number
	private readonly authTimeoutMs: number
	private readonly strictAuthTimeoutMs: number
	private readonly identTimeoutMs: number
	private readonly maxAuthFailures: number
	private readonly maxFailuresPerSource: number
	private readonly sourceWindowMs: number
	private readonly maxStreams: number
	private readonly maxStreamsPerSource: number
	private readonly maxTrustedSources: number
	private readonly trustedSourceMs: number
	private readonly streamBurst: number
	private readonly streamsPerSecond: number
	private readonly streamBurstPerSource: number
	private readonly streamsPerSecondPerSource: number
	private readonly maxTrackedSources: number
	private readonly failuresBySource = new Map<string, SourceFailures>()
	/** What is left of the pace for every source together, and for each one. */
	private readonly pace: Bucket
	private readonly paceBySource = new Map<string, Bucket>()
	/** When each source last logged in, the longest ago first. */
	private readonly trustedSources = new Map<string, number>()
	/** Live authenticated connections per device fingerprint, so revoking one can hang up on it. */
	private readonly connectionsByDevice = new Map<string, Set<Connection>>()
	/** Streams that have not logged in: what may be closed to make room, and whose deadlines can be disarmed together. */
	private readonly pending = new Set<StreamGuard>()
	/**
	 * Every stream ssh2 is running a connection over, logged in or not, and the
	 * source it came from: what the limits count, and what can all be closed at once.
	 */
	private readonly streams = new Map<TunnelStream, string>()
	/** The stream ssh2 was given → its guard, and ssh2 connection → the same guard. */
	private readonly guardByStream = new WeakMap<Duplex, StreamGuard>()
	private readonly guardByConnection = new WeakMap<Connection, StreamGuard>()
	/** Set if ssh2 ever stops handing back the stream we injected; deadlines are then disarmed rather than risk reaping a live session. */
	private correlationBroken = false
	private lastFailureSweep = 0
	private lastPaceSweep = 0
	/** Streams destroyed unread since the last line written about them. */
	private refused = 0
	private lastRefusalReport = Number.NEGATIVE_INFINITY
	/** The same for connections that gave their place to a newer one. */
	private displaced = 0
	private lastDisplacedReport = Number.NEGATIVE_INFINITY
	/** Lines about refused logins written at warn in the window that began at `loginWarningsSince`. */
	private loginWarnings = 0
	private loginWarningsSince = Number.NEGATIVE_INFINITY
	/** Lines about refused logins kept to debug since the last line written about them. */
	private loginLinesHeldBack = 0
	private lastHeldBackReport = Number.NEGATIVE_INFINITY
	private live = 0

	constructor(private readonly opts: EmbeddedSshServerOptions) {
		this.now = opts.now ?? Date.now
		this.authTimeoutMs = opts.authTimeoutMs ?? 30_000
		this.strictAuthTimeoutMs = Math.min(opts.strictAuthTimeoutMs ?? 10_000, this.authTimeoutMs)
		this.identTimeoutMs = opts.identTimeoutMs ?? 5_000
		this.maxAuthFailures = opts.maxAuthFailures ?? 3
		this.maxFailuresPerSource = opts.maxFailuresPerSource ?? 10
		this.sourceWindowMs = opts.sourceWindowMs ?? 10 * 60 * 1000
		this.maxStreams = opts.maxStreams ?? MAX_STREAMS
		this.maxStreamsPerSource = opts.maxStreamsPerSource ?? MAX_STREAMS_PER_SOURCE
		this.maxTrustedSources = opts.maxTrustedSources ?? 32
		this.trustedSourceMs = opts.trustedSourceMs ?? 24 * 60 * 60 * 1000
		// Each stream taken costs a key exchange on the event loop that fills
		// orders, so their rate is what bounds that work. One address can be
		// several phones behind a router, or one phone reconnecting as it moves
		// between networks: the burst is wide, and only what is sustained is slow.
		this.streamBurst = opts.streamBurst ?? 120
		this.streamsPerSecond = opts.streamsPerSecond ?? 10
		this.streamBurstPerSource = opts.streamBurstPerSource ?? 60
		this.streamsPerSecondPerSource = opts.streamsPerSecondPerSource ?? 1
		this.maxTrackedSources = opts.maxTrackedSources ?? MAX_TRACKED_SOURCES
		this.pace = { tokens: this.streamBurst, at: this.now() }
		this.server = new SshServer(
			{
				hostKeys: [opts.hostKey],
				ident: "SSH-2.0-simplex",
				keepaliveInterval: 15_000,
				keepaliveCountMax: 3,
				algorithms: { kex: [...KEX_ALGORITHMS], compress: [...COMPRESSION_ALGORITHMS] },
			},
			(conn, info) => this.onConnection(conn, info.ip, info.port),
		)
	}

	/** Connections currently open, authenticated or not. */
	get connections(): number {
		return this.live
	}

	/**
	 * Hands a forwarded stream to the SSH server as if it were an accepted TCP
	 * socket.
	 *
	 * A stream this server will not read is destroyed here, before ssh2 or
	 * anything else is built for it: reading one means a key exchange, and
	 * anyone who finds the relay's port can ask for that.
	 */
	inject(stream: Duplex, origin: Origin): void {
		const source = sourceOf(origin.ip)
		const refusal = this.refusalFor(source)
		if (refusal !== undefined) return this.turnAway(stream, origin, refusal)
		this.makeRoom(source)
		// ssh2 is given a stream of this class's own, which carries the origin and
		// can be closed without the far side's help. inject() takes any Duplex and
		// does not care which: the relay hands over an ssh2 channel.
		const socket = new TunnelStream(stream, origin, (err) =>
			this.logger.debug({ origin, err }, "Tunnel stream refused to close"),
		)
		this.arm(socket, origin, source, this.overFailureLimit(source))
		this.server.injectSocket(socket as unknown as Socket)
	}

	/**
	 * Why the next stream from `source` will not be read, if it will not. Asking
	 * spends that stream's place in the pace, unless nobody could log in over
	 * it. The pace bounds the key exchanges done, and none is done for a stream
	 * dropped unread, so whether anyone could log in is asked first. Asked
	 * second, the strangers who find the port while nothing is paired would use
	 * the turns up, and the first device to scan a code would be dropped for the
	 * pace.
	 */
	private refusalFor(source: string): Refusal | undefined {
		if (this.opts.reachable !== undefined && !this.opts.reachable()) return "unreachable"
		if (!this.takeTurn(source)) return "pace"
		return undefined
	}

	/**
	 * Closes connections that have not logged in when the next one from `source`
	 * would be one too many, for that source or in all. Turning the newcomer away
	 * would let a few peers that open connections and say nothing keep every
	 * device out. A session is never closed for another connection, so with
	 * nothing else to close the newcomer is taken all the same.
	 */
	private makeRoom(source: string): void {
		const fromSource = [...this.streams.values()].filter((from) => from === source).length
		if (fromSource >= this.maxStreamsPerSource) this.displace((guard) => guard.source === source)
		const trusted = this.isTrusted(source)
		while (this.streams.size >= this.maxStreams) {
			// Strangers go first, and nobody from where a device has logged in goes for one.
			const closed =
				this.displace((guard) => !this.isTrusted(guard.source)) || (trusted && this.displace(() => true))
			if (!closed) return
		}
	}

	/**
	 * Closes one of the connections `eligible` allows that have not logged in,
	 * and says whether there was one. It is the oldest from the source that has
	 * the most of them: a device logs in over one, so peers that hold several
	 * lose theirs first, and a login over a slow network has time to finish.
	 */
	private displace(eligible: (guard: StreamGuard) => boolean): boolean {
		// Both keep the order things were added in: each source's oldest comes
		// first, and of two sources with as many, the one whose oldest is older.
		const waiting = new Map<string, StreamGuard[]>()
		for (const guard of this.pending) {
			if (!eligible(guard)) continue
			waiting.set(guard.source, [...(waiting.get(guard.source) ?? []), guard])
		}
		let most: StreamGuard[] = []
		for (const held of waiting.values()) if (held.length > most.length) most = held
		const guard = most.at(0)
		if (guard === undefined) return false
		// Before the stream says it has closed, so that its place is free now.
		this.disarm(guard)
		this.streams.delete(guard.stream)
		guard.stream.destroy()
		this.displaced++
		const now = this.now()
		if (now - this.lastDisplacedReport >= REFUSAL_REPORT_INTERVAL_MS) {
			this.lastDisplacedReport = now
			this.logger.warn(
				{ source: guard.source, dropped: this.displaced },
				"Too many tunnel connections are open; dropping ones that have not logged in for newer ones",
			)
			this.displaced = 0
		}
		return true
	}

	/** Whether a device has logged in from `source` recently. */
	private isTrusted(source: string): boolean {
		const loggedInAt = this.trustedSources.get(source)
		return loggedInAt !== undefined && this.now() - loggedInAt < this.trustedSourceMs
	}

	private trust(source: string): void {
		// Delete before set so Map order stays longest ago first.
		this.trustedSources.delete(source)
		this.trustedSources.set(source, this.now())
		if (this.trustedSources.size <= this.maxTrustedSources) return
		const oldest = this.trustedSources.keys().next().value
		if (oldest !== undefined) this.trustedSources.delete(oldest)
	}

	/**
	 * Takes one stream's turn out of the pace, for its source and for every
	 * source together. False when either has none left, and then neither is
	 * charged: a source that floods uses up its own turns, not everyone's. A
	 * source a device has logged in from has only its own to keep to.
	 */
	private takeTurn(source: string): boolean {
		const now = this.now()
		// Asked first, and without touching the per-source table: when streams
		// arrive from more sources than the pace allows, most are turned away
		// here and leave nothing behind.
		const trusted = this.isTrusted(source)
		if (!refill(this.pace, now, this.streamBurst, this.streamsPerSecond) && !trusted) return false
		if (now - this.lastPaceSweep >= SWEEP_INTERVAL_MS) {
			this.prunePace(now)
			this.lastPaceSweep = now
		}
		const mine = this.paceBySource.get(source) ?? { tokens: this.streamBurstPerSource, at: now }
		// Delete before set so Map order stays oldest-touched first, as for the
		// failed-login table.
		this.paceBySource.delete(source)
		this.paceBySource.set(source, mine)
		if (this.paceBySource.size > this.maxTrackedSources) {
			const oldest = this.paceBySource.keys().next().value
			if (oldest !== undefined && oldest !== source) this.paceBySource.delete(oldest)
		}
		if (!refill(mine, now, this.streamBurstPerSource, this.streamsPerSecondPerSource)) return false
		mine.tokens -= 1
		if (!trusted) this.pace.tokens -= 1
		return true
	}

	/** Drops sources that have been quiet long enough to have their whole burst back. */
	private prunePace(now: number): void {
		for (const [source, bucket] of this.paceBySource) {
			refill(bucket, now, this.streamBurstPerSource, this.streamsPerSecondPerSource)
			if (bucket.tokens >= this.streamBurstPerSource) this.paceBySource.delete(source)
		}
	}

	/**
	 * Destroys a stream that will not be read. A relay channel stays open until
	 * the far side agrees to close it, so whatever still arrives on it is thrown
	 * away as it comes and never held.
	 */
	private turnAway(stream: Duplex, origin: Origin, refusal: Refusal): void {
		this.reportRefusal(origin, refusal)
		// Destroying a stream can raise 'error' on it, and nothing else listens.
		stream.on("error", ignoreError)
		try {
			stream.destroy()
		} catch (err) {
			this.logger.debug({ origin, err }, "Tunnel stream refused to close")
		}
		stream.resume()
	}

	/**
	 * Says that streams are being destroyed unread, once a minute at most
	 * however many there are: the first one at once, then a count.
	 */
	private reportRefusal(origin: Origin, refusal: Refusal): void {
		const reason = REFUSAL_REASONS[refusal]
		// With nobody paired there is nobody a dropped stream could have been.
		if (refusal === "unreachable") {
			this.logger.debug({ origin, reason }, "Dropped a tunnel stream unread")
			return
		}
		this.refused++
		const now = this.now()
		if (now - this.lastRefusalReport < REFUSAL_REPORT_INTERVAL_MS) return
		this.lastRefusalReport = now
		this.logger.warn({ origin, reason, dropped: this.refused }, "Dropping tunnel streams unread")
		this.refused = 0
	}

	/**
	 * Writes a line about a refused login at warn, unless as many as a window
	 * allows have been written already from every source together. Then it goes
	 * to debug, and a line at warn says how many have, once a window at most:
	 * the first one at once, then a count. Each source is held to a few lines of
	 * its own, but nothing limits how many sources there are.
	 */
	private warnOfLogin(fields: Record<string, unknown>, message: string): void {
		const now = this.now()
		if (now - this.loginWarningsSince >= LOGIN_WARNING_WINDOW_MS) {
			this.loginWarningsSince = now
			this.loginWarnings = 0
		}
		if (this.loginWarnings < LOGIN_WARNINGS_PER_WINDOW) {
			this.loginWarnings++
			this.logger.warn(fields, message)
			return
		}
		this.logger.debug(fields, message)
		this.loginLinesHeldBack++
		if (now - this.lastHeldBackReport < LOGIN_WARNING_WINDOW_MS) return
		this.lastHeldBackReport = now
		this.logger.warn(
			{ heldBack: this.loginLinesHeldBack },
			"Too many refused tunnel logins to say each at warn; the rest are at debug",
		)
		this.loginLinesHeldBack = 0
	}

	/**
	 * Counts a stream as not yet logged in and puts a deadline on it. ssh2
	 * raises its connection event only after a complete identification line, so
	 * a peer that never sends one reaches no other timer in this class: it would
	 * sit there holding a stream, invisible to `connections`, for as long as it
	 * liked.
	 */
	private arm(stream: TunnelStream, origin: Origin, source: string, strict: boolean): void {
		// Destroying a stream can raise 'error' on it; without a listener that is
		// an uncaught exception in the filler process.
		stream.on("error", (err) => this.logger.debug({ origin, err: err.message }, "Tunnel stream error"))
		this.streams.set(stream, source)
		stream.once("close", () => this.streams.delete(stream))
		if (this.correlationBroken) return
		const guard: StreamGuard = { stream, source, strict, authenticated: false }
		guard.timer = setTimeout(
			() => {
				if (guard.authenticated) return
				this.logger.debug({ origin }, "Dropping tunnel connection: not authenticated in time")
				stream.destroy()
			},
			strict ? this.strictAuthTimeoutMs : this.authTimeoutMs,
		)
		guard.timer.unref?.()
		guard.identTimer = setTimeout(() => {
			this.logger.debug({ origin }, "Dropping tunnel connection: no SSH identification line in time")
			stream.destroy()
		}, this.identTimeoutMs)
		guard.identTimer.unref?.()
		this.pending.add(guard)
		this.guardByStream.set(stream, guard)
		stream.once("close", () => this.disarm(guard))
	}

	/** Stops counting a stream as not yet logged in, because it has logged in or has closed, and drops its deadline. */
	private disarm(guard: StreamGuard): void {
		if (guard.timer) clearTimeout(guard.timer)
		if (guard.identTimer) clearTimeout(guard.identTimer)
		this.pending.delete(guard)
	}

	/**
	 * The stream ssh2 is running this connection over. ssh2 keeps the socket we
	 * injected on the connection; a miss means that internal changed, in which
	 * case every armed deadline is dropped — reaping nothing is a leak, reaping
	 * the wrong stream would cut a live operator session.
	 */
	private guardFor(conn: Connection): StreamGuard | undefined {
		const sock = (conn as unknown as { _sock?: Duplex })._sock
		const guard = sock ? this.guardByStream.get(sock) : undefined
		if (guard) {
			// ssh2 raises a connection once it has read the identification line.
			if (guard.identTimer) clearTimeout(guard.identTimer)
			this.guardByConnection.set(conn, guard)
			return guard
		}
		if (!this.correlationBroken) {
			this.correlationBroken = true
			for (const pending of [...this.pending]) this.disarm(pending)
			this.logger.error(
				"Cannot match a tunnel connection to the stream it arrived on; unauthenticated connections will not be reaped",
			)
		}
		return undefined
	}

	/**
	 * Ends a connection and means it.
	 *
	 * `conn.end()` sends DISCONNECT and closes our write side only, so a peer
	 * that ignores it keeps the session, the protocol state and the connection
	 * count alive indefinitely. Destroying the stream ssh2 runs on is what
	 * reclaims them, at once: nothing the peer sends after this is read. The
	 * grace is for the stream underneath, so a well-behaved peer still gets the
	 * reason.
	 */
	private hangUp(conn: Connection): void {
		try {
			conn.end()
		} catch (err) {
			// Called from timers too, where an exception would be the filler's.
			this.logger.debug({ err }, "Could not send a tunnel connection its disconnect")
		}
		this.guardByConnection.get(conn)?.stream.hangUp(HANGUP_GRACE_MS)
	}

	/** Whether a session that logged in with this device key is open right now. */
	isDeviceConnected(fingerprint: string): boolean {
		return (this.connectionsByDevice.get(fingerprint)?.size ?? 0) > 0
	}

	/**
	 * Hangs up on every live session holding this device key. Revoking a device
	 * blocks its next login, but a session opened a minute earlier would
	 * otherwise keep the dashboard open for as long as it stayed connected —
	 * and a lost phone is exactly when that matters.
	 */
	disconnectDevice(fingerprint: string): number {
		const open = this.connectionsByDevice.get(fingerprint)
		if (!open) return 0
		const count = open.size
		for (const conn of open) this.hangUp(conn)
		this.connectionsByDevice.delete(fingerprint)
		if (count > 0) this.logger.warn({ fingerprint, count }, "Closed live tunnel sessions for a revoked device")
		return count
	}

	/**
	 * Closes every connection, logged in or not, without waiting on any peer.
	 * For when the relay connection they arrived on is being given up: a relay
	 * that goes on holding it open would otherwise keep their sessions with it.
	 */
	disconnectAll(): number {
		const open = [...this.streams.keys()]
		for (const stream of open) stream.destroy()
		return open.length
	}

	close(): void {
		this.server.close()
	}

	private onConnection(conn: Connection, ip: string, port: number): void {
		this.live++
		const origin = `${ip}:${port}`
		const originIp = ip
		const originPort = port
		let failures = 0
		let authenticated = false
		/** The device key this connection authenticated with, once it has. */
		let deviceFingerprint: string | undefined
		// The deadline armed in inject() covers this connection too; resolving the
		// guard here is also what lets a hang-up destroy the stream.
		const guard = this.guardFor(conn)
		const source = guard?.source ?? sourceOf(ip)
		// A source with too many failed logins behind it is still heard: turning
		// it away would lock out a paired device at the same address, and the
		// owner trying to pair one. Its connections get a single attempt and less
		// time instead, which a device with the right key never notices.
		const strict = guard?.strict ?? this.overFailureLimit(source)
		const allowedFailures = strict ? 1 : this.maxAuthFailures
		if (strict) {
			this.logger.debug({ origin }, "Tunnel connection from a source over its failed-login limit: one attempt")
		}
		/** Set once this side has hung up, after which nothing more is done for the peer. */
		let hungUp = false
		const drop = () => {
			hungUp = true
			this.hangUp(conn)
		}
		const authTimer = setTimeout(
			() => {
				if (!authenticated) {
					this.logger.debug({ origin }, "Dropping tunnel connection: not authenticated in time")
					drop()
				}
			},
			strict ? this.strictAuthTimeoutMs : this.authTimeoutMs,
		)

		// A key exchange is the most this server does for a peer it does not
		// know, and a peer may ask for another whenever it likes. ssh2 says
		// nothing when one starts and raises this when one after the first has
		// completed, so the second is the last a peer gets before it logs in.
		conn.on("rekey", () => {
			if (authenticated || hungUp) return
			this.logger.debug({ origin }, "Dropping tunnel connection: a second key exchange before login")
			drop()
		})

		conn.on("authentication", (ctx) => {
			// ssh2 goes on reading what arrived together with whatever made this
			// side hang up, so more attempts can land here afterwards. They are
			// refused and nothing else: not considered, not counted against the
			// source, and not written to the log.
			if (hungUp) return ctx.reject(["publickey"])
			const fail = (reason: string) => {
				failures++
				// A refusal is worth a line at warn while its source is within its
				// allowance, which is what bounds the lines one source can add. Past
				// that the source has had the one line recordFailure writes. What
				// every source can add together is bounded by warnOfLogin.
				const refusal = { origin, reason, failures }
				if (this.overFailureLimit(source)) this.logger.debug(refusal, "Tunnel login refused")
				else this.warnOfLogin(refusal, "Tunnel login refused")
				this.recordFailure(source)
				ctx.reject(["publickey"])
				if (failures >= allowedFailures) drop()
			}
			// Every client opens with `none` to ask which methods the server wants;
			// refusing that is the handshake, not a failed login. Anything else —
			// password, keyboard-interactive, hostbased — is someone trying a door
			// that does not exist, and counts like any other refusal.
			if (ctx.method === "none") return ctx.reject(["publickey"])
			if (ctx.method !== "publickey") return fail(`unsupported authentication method ${ctx.method}`)
			const key = utils.parseKey(ctx.key.data)
			if (key instanceof Error) return fail("unreadable key")
			// The signature algorithm the client declared (`ctx.key.algo`, ssh2's
			// already-normalised form: both rsa-sha2-256 and rsa-sha2-512 arrive as
			// `ssh-rsa`) must match the key it actually presented. A mismatch is
			// key-algorithm confusion: offering an ed25519 key blob tagged as an RSA
			// signature algorithm parses as ed25519 here — so its fingerprint can
			// match an authorized device — while ssh2 drives verify() with a SHA-2
			// digest that key cannot compute. verify() then *throws*, which the
			// strict `!== true` below already rejects; this check refuses it earlier
			// and with a clear reason, and never rejects an honest client, whose
			// declared algorithm always matches its own key type.
			if (key.type !== ctx.key.algo) {
				// The peer wrote that name, at whatever length it liked.
				const offered = ctx.key.algo.slice(0, PEER_NAME_MAX)
				return fail(`key type ${key.type} does not match offered algorithm ${offered}`)
			}
			// The rule a pasted key is held to, applied before anything is looked
			// up or spent: a key that could not be paired by hand is not let in, and
			// a pairing code is never used up on one.
			const unacceptable = deviceKeyRefusal(key)
			if (unacceptable !== undefined) return fail(`${unacceptable} is not a key a device may use`)
			const fingerprint = fingerprintOf(ctx.key.data)
			// A key nobody has authorized gets one other way in: the outstanding
			// pairing code, presented as the username. An authorized key logs in
			// whatever username it sends, and a code it presents pairs nothing. The
			// token itself is never logged.
			const authorized = this.opts.isAuthorized(fingerprint)
			const pairingLogin = authorized ? undefined : pairingLoginOf(ctx.username)
			if (!authorized && (pairingLogin === undefined || !this.opts.pairing?.accepts(pairingLogin.token))) {
				const withCode = pairingLogin === undefined ? "" : ", with a pairing code that is not outstanding"
				return fail(`unknown device key ${fingerprint}${withCode}`)
			}
			// A probe carries neither half: the client is asking whether this key
			// would be accepted, and saying yes only tells it to sign.
			if (ctx.signature === undefined && ctx.blob === undefined) return ctx.accept()
			// Anything else must reach the verification below. `ctx.accept()` is not
			// neutral: ssh2's PKAuthContext.accept() sends PK_OK only when there is no
			// signature and authenticates outright when there is one, so treating a
			// half-populated request as a probe would authenticate it unverified. ssh2
			// populates both fields together; a request holding only one is refused
			// here, so nothing rests on that.
			if (ctx.signature === undefined || ctx.blob === undefined) {
				return fail("malformed publickey request: a signature without the blob it signs, or the reverse")
			}
			// ssh2's key.verify() returns `true` on success and `false` on a normal
			// bad signature, but an *Error object* on a "more critical failure"
			// (e.g. an unsupported digest for the key). A loose `!key.verify(...)`
			// treats that Error as falsy and so lets it through — an auth bypass.
			// Require a strict boolean `true`.
			if (key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return fail("bad signature")
			// A code in the hands of a device that is already paired has nothing
			// left to do. Read only now that the signature has shown who presents
			// it: a probe is not signed, and anyone can send one.
			const spare = authorized ? pairingLoginOf(ctx.username) : undefined
			if (spare !== undefined) this.opts.pairing?.withdraw?.(spare.token)
			// Only now is the code spent: the signature covers the username, so it
			// proves this key's holder is the one presenting the token and the
			// name, on this connection. Spending it authorizes the key, which is
			// what the per-channel check below reads from here on.
			if (pairingLogin !== undefined) {
				const publicKey = `${key.type} ${ctx.key.data.toString("base64")}`
				const redeemed = this.opts.pairing?.redeem(pairingLogin.token, publicKey, pairingLogin.name)
				if (redeemed === "unstored") {
					// Said by whoever could not store it. The device did nothing wrong, so
					// it is not counted against its source.
					ctx.reject(["publickey"])
					return drop()
				}
				if (!redeemed) {
					return fail(`pairing code was spent before ${fingerprint} could redeem it`)
				}
			}
			authenticated = true
			if (guard) {
				guard.authenticated = true
				this.disarm(guard)
			}
			// Whoever failed from this source before, someone there holds a paired
			// key: the next connection from it is given the usual allowance again.
			this.clearFailures(source)
			this.trust(source)
			deviceFingerprint = fingerprint
			const open = this.connectionsByDevice.get(fingerprint) ?? new Set<Connection>()
			open.add(conn)
			this.connectionsByDevice.set(fingerprint, open)
			this.logger.info({ origin, fingerprint }, "Device connected through the tunnel")
			ctx.accept()
		})

		conn.on("ready", () => {
			clearTimeout(authTimer)
			conn.on("session", (_accept, reject) => {
				this.logger.warn({ origin }, "Refused a session channel (no shell through the tunnel)")
				reject()
			})
			conn.on("openssh.streamlocal", (_accept, reject) => reject())
			conn.on("request", (_accept, reject) => reject?.())
			conn.on("tcpip", (accept, reject, info) => {
				// Authorization is re-read per channel, not just per login: a device
				// revoked mid-session opens nothing further, even before the hang-up
				// below lands.
				if (!deviceFingerprint || !this.opts.isAuthorized(deviceFingerprint)) {
					this.logger.warn({ origin, fingerprint: deviceFingerprint }, "Refused a forward for a revoked device")
					return reject()
				}
				const target = this.opts.target()
				if (!this.isTarget(info.destIP, info.destPort, target)) {
					this.logger.warn(
						{ origin, dest: `${info.destIP}:${info.destPort}` },
						"Refused a forward to a non-UI destination",
					)
					return reject()
				}
				const channel = accept()
				// The HTTP server reads a socket, not a bare stream: give it the
				// handful of methods it calls, the device's real origin for logs, and
				// the marker that says this request came in over the tunnel.
				Object.defineProperties(channel, {
					remoteAddress: { value: originIp, configurable: true },
					remotePort: { value: originPort, configurable: true },
					remoteFamily: { value: originIp.includes(":") ? "IPv6" : "IPv4", configurable: true },
				})
				// Stamped on a channel this process built, so a device cannot forge its
				// way out of the tunnel's reduced privileges.
				markProvenance(channel, "tunnel")
				// And with the device the session logged in as, under the name it is
				// listed by as this channel opens.
				markDevice(channel, {
					fingerprint: deviceFingerprint,
					label: this.opts.deviceLabel?.(deviceFingerprint) ?? "",
				})
				Object.assign(channel, {
					setTimeout: () => channel,
					setNoDelay: () => channel,
					setKeepAlive: () => channel,
					ref: () => channel,
					unref: () => channel,
					destroySoon: () => channel.end(),
				})
				channel.on("error", (err: Error) => this.logger.debug({ origin, err: err.message }, "Tunnel channel error"))
				if (!this.opts.deliver(channel, { ip: originIp, port: originPort })) {
					// Not necessarily "no UI": the server also refuses a channel while it is
					// not listening, which says nothing about whether the dashboard exists.
					this.logger.warn({ origin }, "UI server would not accept the tunnelled connection")
					channel.destroy()
				}
			})
		})

		conn.on("error", (err) => this.logger.debug({ origin, err: err.message }, "Tunnel connection error"))
		conn.on("close", () => {
			clearTimeout(authTimer)
			this.live--
			if (deviceFingerprint) {
				const open = this.connectionsByDevice.get(deviceFingerprint)
				open?.delete(conn)
				if (open?.size === 0) this.connectionsByDevice.delete(deviceFingerprint)
			}
		})
	}

	/** The UI and only the UI: its port, on the address it is bound to or any loopback name for it. */
	private isTarget(host: string, port: number, target: { host: string; port: number }): boolean {
		if (port !== target.port) return false
		if (host === target.host) return true
		return isLoopbackHost(target.host) && isLoopbackHost(host)
	}

	/**
	 * Counts a failed login against its source. The one that takes the source
	 * to its limit is said at warn, once a window however often the source gets
	 * there: after it, what the source does is in the log at debug only. That
	 * line counts toward what warnOfLogin allows like any other.
	 */
	private recordFailure(source: string): void {
		const now = this.now()
		if (now - this.lastFailureSweep >= SWEEP_INTERVAL_MS) {
			this.pruneFailures(now)
			this.lastFailureSweep = now
		}
		const entry = this.failuresBySource.get(source) ?? { hits: [] }
		const cutoff = now - this.sourceWindowMs
		entry.hits = entry.hits.filter((t) => t > cutoff)
		const wasOver = entry.hits.length >= this.maxFailuresPerSource
		entry.hits.push(now)
		if (entry.hits.length > this.maxFailuresPerSource) entry.hits.shift()
		// Delete before set so Map order stays oldest-touched first — that is what
		// makes the eviction below drop a stale source rather than an active one.
		this.failuresBySource.delete(source)
		this.failuresBySource.set(source, entry)
		if (this.failuresBySource.size > this.maxTrackedSources) {
			const oldest = this.failuresBySource.keys().next().value
			if (oldest !== undefined && oldest !== source) this.failuresBySource.delete(oldest)
		}
		const reached = !wasOver && entry.hits.length >= this.maxFailuresPerSource
		if (reached && !this.warnedRecently(entry, now)) {
			entry.warnedAt = now
			this.warnOfLogin(
				{ source, failures: entry.hits.length, windowMs: this.sourceWindowMs },
				"Too many failed tunnel logins from one source; each connection from it now gets one attempt",
			)
		}
	}

	private warnedRecently(entry: SourceFailures, now: number): boolean {
		return entry.warnedAt !== undefined && now - entry.warnedAt < this.sourceWindowMs
	}

	/**
	 * Forgets a source's failed logins, but not that a line was written about
	 * them: one a window is still the most the source gets.
	 */
	private clearFailures(source: string): void {
		const entry = this.failuresBySource.get(source)
		if (entry === undefined) return
		entry.hits = []
		if (!this.warnedRecently(entry, this.now())) this.failuresBySource.delete(source)
	}

	/** Drops sources that have nothing left inside the window. */
	private pruneFailures(now: number): void {
		const cutoff = now - this.sourceWindowMs
		for (const [source, entry] of this.failuresBySource) {
			entry.hits = entry.hits.filter((t) => t > cutoff)
			if (entry.hits.length === 0 && !this.warnedRecently(entry, now)) this.failuresBySource.delete(source)
		}
	}

	/** Whether a source has failed to log in often enough, recently enough, for its connections to be held to one attempt. */
	private overFailureLimit(source: string): boolean {
		return this.recentFailures(source) >= this.maxFailuresPerSource
	}

	private recentFailures(source: string): number {
		const entry = this.failuresBySource.get(source)
		if (entry === undefined) return 0
		const now = this.now()
		const cutoff = now - this.sourceWindowMs
		entry.hits = entry.hits.filter((t) => t > cutoff)
		if (entry.hits.length === 0 && !this.warnedRecently(entry, now)) this.failuresBySource.delete(source)
		return entry.hits.length
	}
}
