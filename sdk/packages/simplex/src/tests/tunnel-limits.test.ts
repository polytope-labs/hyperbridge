import { describe, it, expect, afterEach } from "vitest"
import { Duplex, PassThrough } from "node:stream"
import ssh2, {
	type Client as SshClientType,
	type ClientChannel,
	type Connection,
	type Server as SshServerType,
} from "ssh2"
import { addLogSink, configureLogger } from "@/services/Logger"
import { deviceOf, isTunnelled } from "@/services/server/http-util"
import { EmbeddedSshServer, type EmbeddedSshServerOptions, type Origin } from "@/services/tunnel/EmbeddedSshServer"
import { fingerprintOfKeyText, generateKeyPair } from "@/services/tunnel/keys"

const { Client: SshClient, utils } = ssh2

/** A public key as it travels in a login: the blob inside an authorized_keys line. */
function keyBlob(publicKey: string): Buffer {
	const parsed = utils.parseKey(publicKey)
	if (parsed instanceof Error) throw parsed
	return parsed.getPublicSSH()
}

/** pino's numbers for the levels the tunnel logs at. */
const LEVELS = { debug: 20, info: 30, warn: 40, error: 50 } as const

type LogLine = { level: number; msg: string } & Record<string, unknown>

/** How the embedded server's first line starts, which it writes once it has decided to read a stream. */
const GREETING = "SSH-2.0-"

async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
	const deadline = Date.now() + ms
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting")
		await new Promise((r) => setTimeout(r, 10))
	}
}

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

/** An in-memory stand-in for a relay-forwarded channel, which is what inject() really receives. */
function pipePair(): { clientSide: Duplex; serverSide: Duplex } {
	const a2b = new PassThrough()
	const b2a = new PassThrough()
	const clientSide = Duplex.from({ readable: b2a, writable: a2b })
	const serverSide = Duplex.from({ readable: a2b, writable: b2a })
	// Destroying a Duplex.from composite aborts the streams underneath it, and an
	// unheard 'error' there fails the run. A real relay channel is one stream.
	for (const stream of [a2b, b2a, clientSide, serverSide]) stream.on("error", () => {})
	return { clientSide, serverSide }
}

/** What a test hands its streams to: the server itself, or the relay in front of one. */
type Door = Pick<EmbeddedSshServer, "inject">

describe("EmbeddedSshServer limits", { timeout: 30_000 }, () => {
	const hostKey = generateKeyPair().private
	const servers: EmbeddedSshServer[] = []
	const streams: Duplex[] = []
	const clients: SshClientType[] = []
	let releaseLog: (() => void) | undefined

	afterEach(() => {
		for (const client of clients.splice(0)) client.end()
		for (const stream of streams.splice(0)) stream.destroy()
		for (const server of servers.splice(0)) server.close()
		releaseLog?.()
		releaseLog = undefined
	})

	/** Collects every line logged from here to the end of the test, debug included. */
	function captureLog() {
		const lines: LogLine[] = []
		const remove = addLogSink({ write: (line) => void lines.push(JSON.parse(line) as LogLine) })
		configureLogger("debug")
		releaseLog = () => {
			remove()
			configureLogger("info")
		}
		const at = (level: keyof typeof LEVELS, msg: string) =>
			lines.filter((line) => line.level === LEVELS[level] && line.msg === msg)
		return {
			at,
			count: (level: keyof typeof LEVELS, msg: string) => at(level, msg).length,
			/** Everything at warn or above, whatever it says. */
			loud: () => lines.filter((line) => line.level >= LEVELS.warn),
		}
	}

	function serve(overrides: Partial<EmbeddedSshServerOptions> = {}): EmbeddedSshServer {
		const server = new EmbeddedSshServer({
			hostKey,
			isAuthorized: () => false,
			target: () => ({ host: "127.0.0.1", port: 1 }),
			deliver: () => true,
			...overrides,
		})
		servers.push(server)
		return server
	}

	/**
	 * Hands the server one stream from `ip` and says what became of it: read,
	 * which shows as the server's greeting, or destroyed without a byte written.
	 */
	function offer(server: Door, ip: string) {
		const { clientSide, serverSide } = pipePair()
		streams.push(clientSide, serverSide)
		let received = ""
		clientSide.on("data", (chunk: Buffer) => {
			received += chunk.toString("latin1")
		})
		server.inject(serverSide, { ip, port: 40000 })
		return {
			clientSide,
			serverSide,
			/** Decided inside inject(), so it can be asked at once. */
			unread: () => serverSide.destroyed,
			greeted: () => waitFor(() => received.startsWith(GREETING)),
			received: () => received,
		}
	}

	/** Logs an ssh2 client in over a stream of its own; resolves true once it is ready, false if it never is. */
	function dial(
		server: Door,
		login: { ip?: string; privateKey: string; username?: string; config?: Record<string, unknown> },
	) {
		const { clientSide, serverSide } = pipePair()
		streams.push(clientSide, serverSide)
		server.inject(serverSide, { ip: login.ip ?? "198.51.100.1", port: 40000 })
		const client = new SshClient()
		clients.push(client)
		const ready = new Promise<boolean>((resolve) => {
			client.on("ready", () => resolve(true))
			client.on("error", () => resolve(false))
			client.on("close", () => resolve(false))
		})
		client.connect({
			sock: clientSide,
			username: login.username ?? "simplex",
			privateKey: login.privateKey,
			hostVerifier: () => true,
			readyTimeout: 5000,
			...login.config,
		} as never)
		return { client, clientSide, serverSide, ready }
	}

	/**
	 * Stands in front of `server` as simplex-tunnel does, with the limits it has
	 * unless told otherwise: 32 connections open on one operator's port and 4 from
	 * one source, logged in or not. It refuses the one past either by itself, so
	 * the server never hears of it, and learns that the server has closed one only
	 * a moment later.
	 */
	function relayTo(server: EmbeddedSshServer) {
		const open = new Map<Duplex, string>()
		const count = (ip?: string) => [...open.values()].filter((from) => ip === undefined || from === ip).length
		const refused: string[] = []
		return {
			/** Connections it is holding, from one source or from every one. */
			count,
			/** The source of each connection it has refused. */
			refused,
			inject(stream: Duplex, origin: Origin): void {
				if (count(origin.ip) >= 4 || count() >= 32) {
					refused.push(origin.ip)
					stream.destroy()
					return
				}
				open.set(stream, origin.ip)
				stream.once("close", () => setTimeout(() => open.delete(stream), 10))
				server.inject(stream, origin)
			},
		}
	}

	/** Has each source open as many connections as it can and say nothing on them, again for every one that is closed. */
	async function crowd(relay: ReturnType<typeof relayTo>, sources: string[]): Promise<void> {
		for (let round = 0; round < 3; round++) {
			for (let i = 0; i < 4; i++) for (const ip of sources) offer(relay, ip)
			await settle()
		}
	}

	/**
	 * The server's end of a connection whose peer has only introduced itself,
	 * for handing the login handler an attempt shaped as ssh2 would shape it.
	 */
	async function connectionFrom(server: EmbeddedSshServer, ip = "198.51.100.1") {
		let conn: Connection | undefined
		;(server as unknown as { server: SshServerType }).server.once("connection", (accepted: Connection) => {
			conn = accepted
		})
		const stream = offer(server, ip)
		stream.clientSide.write("SSH-2.0-test\r\n")
		await waitFor(() => conn !== undefined)
		return {
			...stream,
			attempt(ctx: Record<string, unknown>) {
				const seen = { accepted: false, rejected: false }
				conn?.emit("authentication", {
					method: "publickey",
					username: "simplex",
					accept: () => {
						seen.accepted = true
					},
					reject: () => {
						seen.rejected = true
					},
					...ctx,
				} as never)
				return seen
			},
		}
	}

	it("takes a burst of streams from one source, then one as often as its pace refills", async () => {
		let clock = 1_000_000
		const server = serve({ streamBurstPerSource: 2, streamsPerSecondPerSource: 1, now: () => clock })

		const first = offer(server, "203.0.113.1")
		const second = offer(server, "203.0.113.1")
		expect(first.unread()).toBe(false)
		expect(second.unread()).toBe(false)
		await first.greeted()
		await second.greeted()

		// The burst is spent: the next stream is destroyed before anything is
		// written to it, and before ssh2 has seen it.
		const third = offer(server, "203.0.113.1")
		expect(third.unread()).toBe(true)
		await settle()
		expect(third.received()).toBe("")

		// Another source has a pace of its own.
		expect(offer(server, "203.0.113.2").unread()).toBe(false)

		// Half a second is half a turn; a whole second is one stream and no more.
		clock += 500
		expect(offer(server, "203.0.113.1").unread()).toBe(true)
		clock += 500
		expect(offer(server, "203.0.113.1").unread()).toBe(false)
		expect(offer(server, "203.0.113.1").unread()).toBe(true)
	})

	it("paces every source together, and charges a flooding source only its own turns", async () => {
		const server = serve({
			streamBurst: 3,
			streamsPerSecond: 0,
			streamBurstPerSource: 1,
			streamsPerSecondPerSource: 0,
			now: () => 1_000_000,
		})
		expect(offer(server, "203.0.113.1").unread()).toBe(false)
		// Held back by its own pace, so none of these is taken out of everyone's.
		for (let i = 0; i < 5; i++) expect(offer(server, "203.0.113.1").unread()).toBe(true)
		expect(offer(server, "203.0.113.2").unread()).toBe(false)
		expect(offer(server, "203.0.113.3").unread()).toBe(false)
		// Three streams were taken, which is all there is for anyone.
		expect(offer(server, "203.0.113.4").unread()).toBe(true)
	})

	it("remembers no more sources than it is told to, forgetting the one heard from longest ago", () => {
		const server = serve({
			streamBurstPerSource: 1,
			streamsPerSecondPerSource: 0,
			maxTrackedSources: 2,
			now: () => 1_000_000,
		})
		const table = (server as unknown as { paceBySource: Map<string, unknown> }).paceBySource
		expect(offer(server, "203.0.113.1").unread()).toBe(false)
		expect(offer(server, "203.0.113.2").unread()).toBe(false)
		expect(offer(server, "203.0.113.3").unread()).toBe(false)
		expect([...table.keys()]).toEqual(["203.0.113.2", "203.0.113.3"])
		// A source still in the table is still held to its pace.
		expect(offer(server, "203.0.113.3").unread()).toBe(true)
	})

	it("counts an IPv6 source by its first 64 bits and an IPv4 one by its address, however either is written", async () => {
		const addresses = [
			"2001:db8:0:1::1",
			// The same network written out in full, then compressed somewhere else.
			"2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd",
			"2001:DB8::1:0:0:0:2",
			// The network beside it.
			"2001:db8:0:2::1",
			"203.0.113.7",
			// The same IPv4 address written as IPv6, its tail dotted and then in hex.
			"::ffff:203.0.113.7",
			"::ffff:cb00:7107",
			"203.0.113.8",
			// Not an address at all: counted as the text it is.
			"unknown",
			"unknown",
		]
		const firstFromEachSource = [true, false, false, true, true, false, false, true, true, false]
		/** Offers one stream from each address and says which were read. */
		const read = (server: EmbeddedSshServer) => addresses.map((ip) => !offer(server, ip).unread())

		// The pace, with nothing else in the way of a second stream.
		const paced = serve({ streamBurstPerSource: 1, streamsPerSecondPerSource: 0, now: () => 1_000_000 })
		expect(read(paced)).toEqual(firstFromEachSource)
		expect([...(paced as unknown as { paceBySource: Map<string, unknown> }).paceBySource.keys()]).toEqual([
			"2001:db8:0:1::/64",
			"2001:db8:0:2::/64",
			"203.0.113.7",
			"203.0.113.8",
			"unknown",
		])
		// The connections that are open, likewise: one is left from each source.
		const capped = serve({ maxStreamsPerSource: 1 })
		expect(read(capped)).toEqual(addresses.map(() => true))
		const { streams: held } = capped as unknown as { streams: Map<unknown, string> }
		expect([...held.values()]).toEqual([
			"2001:db8:0:1::/64",
			"2001:db8:0:2::/64",
			"203.0.113.7",
			"203.0.113.8",
			"unknown",
		])

		// Failed logins: one from an address puts its whole network over the
		// limit, and leaves the network beside it alone.
		const server = serve({ maxFailuresPerSource: 1, authTimeoutMs: 60_000, strictAuthTimeoutMs: 100 })
		expect(await dial(server, { ip: "2001:db8:0:1::1", privateKey: generateKeyPair().private }).ready).toBe(false)
		const hurried = offer(server, "2001:db8:0:1:aaaa::2")
		const unhurried = offer(server, "2001:db8:0:2::1")
		await hurried.greeted()
		await unhurried.greeted()
		await waitFor(() => hurried.serverSide.destroyed, 2000)
		expect(unhurried.serverSide.destroyed).toBe(false)
	})

	it("caps the connections that are open, in total and for one source, giving up the oldest that has not logged in", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({
			isAuthorized: (fp) => fp === fingerprint,
			maxStreams: 3,
			maxStreamsPerSource: 2,
		})

		const a1 = offer(server, "203.0.113.1")
		const a2 = offer(server, "203.0.113.1")
		expect(a1.unread()).toBe(false)
		expect(a2.unread()).toBe(false)
		const open = () => (server as unknown as { streams: Map<unknown, string> }).streams.size
		// Two from one source are open, which is that source's share, so its next
		// takes the place of its own oldest.
		const a3 = offer(server, "203.0.113.1")
		expect([a1.unread(), a2.unread(), a3.unread()]).toEqual([true, false, false])
		const b1 = offer(server, "203.0.113.2")
		expect([a2.unread(), b1.unread()]).toEqual([false, false])
		// Three are open in all, so the oldest of them goes for a source with none.
		const c1 = offer(server, "203.0.113.3")
		expect([a2.unread(), a3.unread(), b1.unread(), c1.unread()]).toEqual([true, false, false, false])
		expect(open()).toBe(3)

		// A connection that closes gives its place back.
		b1.clientSide.destroy()
		a3.clientSide.destroy()
		await waitFor(() => open() === 1)

		// One that logs in keeps it, so the next to arrive takes a stranger's.
		const login = (ip: string) => dial(server, { ip, privateKey: device.private })
		const sessions = [login("198.51.100.1"), login("198.51.100.1")]
		for (const session of sessions) expect(await session.ready).toBe(true)
		expect(c1.unread()).toBe(false)
		sessions.push(login("198.51.100.2"))
		expect(await sessions[2].ready).toBe(true)
		expect(c1.unread()).toBe(true)

		// With a session in every place there is nothing to close. The next is
		// taken all the same, and gives way to the one after it.
		const d1 = offer(server, "203.0.113.4")
		expect(d1.unread()).toBe(false)
		const e1 = offer(server, "203.0.113.5")
		expect([d1.unread(), e1.unread()]).toEqual([true, false])
		expect(open()).toBe(4)
		expect(sessions.map((session) => session.serverSide.destroyed)).toEqual([false, false, false])
	})

	it("lets a paired device in while strangers hold every place", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({ isAuthorized: (fp) => fp === fingerprint })
		const log = captureLog()
		for (let i = 0; i < 24; i++) expect(offer(server, `203.0.113.${i % 8}`).unread()).toBe(false)
		expect(await dial(server, { ip: "198.51.100.1", privateKey: device.private }).ready).toBe(true)
		const dropping = "Too many tunnel connections are open; dropping ones that have not logged in for newer ones"
		expect(log.at("warn", dropping)).toMatchObject([{ source: "203.0.113.0", dropped: 1 }])
	})

	it("closes nothing from where a device has logged in to make room for a stranger", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({ isAuthorized: (fp) => fp === fingerprint, maxStreams: 4 })
		const home = "198.51.100.1"
		const session = dial(server, { ip: home, privateKey: device.private })
		expect(await session.ready).toBe(true)

		// The device's address has more waiting to log in than any other, and they
		// are the oldest, but only a stranger goes for a stranger.
		const waiting = [offer(server, home), offer(server, home)]
		const first = offer(server, "203.0.113.1")
		const second = offer(server, "203.0.113.2")
		expect([first.unread(), second.unread()]).toEqual([true, false])
		expect(waiting.map((stream) => stream.unread())).toEqual([false, false])

		// Another address a device has logged in from takes a stranger's place
		// while there is one, and after that the oldest that has not logged in.
		;(server as unknown as { trust(source: string): void }).trust("198.51.100.2")
		const third = offer(server, "198.51.100.2")
		expect([second.unread(), third.unread()]).toEqual([true, false])
		expect(waiting.map((stream) => stream.unread())).toEqual([false, false])
		expect(offer(server, "198.51.100.2").unread()).toBe(false)
		expect(waiting.map((stream) => stream.unread())).toEqual([true, false])
		expect(session.serverSide.destroyed).toBe(false)
	})

	it("leaves the relay a place for a paired device, however many connections strangers hold open", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const relay = relayTo(serve({ isAuthorized: (fp) => fp === fingerprint }))
		const login = (ip: string) => dial(relay, { ip, privateKey: device.private })
		// Seen at this address before, and gone again.
		const known = "198.51.100.1"
		const earlier = login(known)
		expect(await earlier.ready).toBe(true)
		earlier.client.end()
		await waitFor(() => relay.count() === 0)

		// Eight sources are enough to take all 32 of the relay's places.
		const strangers = Array.from({ length: 8 }, (_, i) => `203.0.113.${i}`)
		await crowd(relay, strangers)
		expect(await login(known).ready).toBe(true)
		// From an address it never logged in from, it is a stranger itself until it has.
		await crowd(relay, strangers)
		expect(await login("198.51.100.2").ready).toBe(true)

		await crowd(relay, strangers)
		expect(relay.count()).toBe(24)
		expect(new Set(relay.refused)).toEqual(new Set(strangers))
	})

	it("leaves the relay a place for a device that shares its address with strangers", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const relay = relayTo(serve({ isAuthorized: (fp) => fp === fingerprint }))
		const shared = "198.51.100.1"
		const sessions: ReturnType<typeof dial>[] = []
		// The relay counts each session towards the four it allows the address, so
		// what is left for strangers shrinks as devices log in.
		for (let loggedIn = 0; loggedIn < 3; loggedIn++) {
			await crowd(relay, [shared])
			const session = dial(relay, { ip: shared, privateKey: device.private })
			expect(await session.ready, `with ${loggedIn} logged in`).toBe(true)
			sessions.push(session)
			await settle()
			expect(relay.count(shared)).toBe(3)
		}
		expect(sessions.map((session) => session.serverSide.destroyed)).toEqual([false, false, false])
	})

	it("counts the devices that are logged in, as the relay does, and closes none of them to make room", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const relay = relayTo(serve({ isAuthorized: (fp) => fp === fingerprint }))
		const login = (ip: string) => dial(relay, { ip, privateKey: device.private })
		const sessions = Array.from({ length: 12 }, (_, i) => login(`198.51.100.${i % 6}`))
		for (const session of sessions) expect(await session.ready).toBe(true)

		// Twelve places are taken for good, and strangers could fill the other twenty.
		await crowd(
			relay,
			Array.from({ length: 8 }, (_, i) => `203.0.113.${i}`),
		)
		expect(relay.count()).toBe(24)
		expect(await login("192.0.2.1").ready).toBe(true)
		expect(sessions.some((session) => session.serverSide.destroyed)).toBe(false)
	})

	it("closes the connections of whoever holds the most, so a slow login does not go for being the oldest", () => {
		const server = serve()
		const slow = offer(server, "198.51.100.1")
		// Several times over what is held at once, from eight sources.
		for (let i = 0; i < 80; i++) offer(server, `203.0.113.${i % 8}`)
		expect(slow.unread()).toBe(false)
	})

	it("holds a source a device has logged in from to its own limits only, until it is forgotten", async () => {
		let clock = 1_000_000
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({
			isAuthorized: (fp) => fp === fingerprint,
			maxStreams: 2,
			streamBurst: 2,
			streamsPerSecond: 0,
			streamBurstPerSource: 3,
			streamsPerSecondPerSource: 0,
			maxTrustedSources: 1,
			trustedSourceMs: 60_000,
			now: () => clock,
		})
		const home = "198.51.100.1"
		expect(await dial(server, { ip: home, privateKey: device.private }).ready).toBe(true)
		const stranger = offer(server, "203.0.113.1")
		expect(stranger.unread()).toBe(false)
		// The pace and the places for everyone are used up.
		expect(offer(server, "203.0.113.2").unread()).toBe(true)

		const back = offer(server, home)
		expect(back.unread()).toBe(false)
		// It took the stranger's place, and nobody's turn but its own, of which it has one left.
		expect(stranger.unread()).toBe(true)
		clock += 59_999
		expect(offer(server, home).unread()).toBe(false)
		expect(offer(server, home).unread()).toBe(true)

		clock += 1
		const table = server as unknown as { isTrusted(source: string): boolean; trust(source: string): void }
		expect(table.isTrusted(home)).toBe(false)
		// Only so many are remembered, the latest to log in first.
		table.trust(home)
		table.trust("198.51.100.2")
		expect([table.isTrusted(home), table.isTrusted("198.51.100.2")]).toEqual([false, true])
	})

	it("gives a stream that never says it speaks SSH much less time than one that does", async () => {
		const server = serve({ identTimeoutMs: 100, authTimeoutMs: 60_000 })
		const silent = offer(server, "203.0.113.1")
		const halfway = offer(server, "203.0.113.2")
		halfway.clientSide.write("SSH-2.0-slow")
		const { serverSide: introduced } = await connectionFrom(server, "203.0.113.3")
		await waitFor(() => silent.unread() && halfway.unread(), 2000)
		await settle(150)
		expect(introduced.destroyed).toBe(false)
	})

	it("reads nothing while nobody could log in", async () => {
		let reachable = false
		let asked = 0
		const server = serve({
			reachable: () => {
				asked++
				return reachable
			},
		})
		const early = offer(server, "203.0.113.1")
		expect(early.unread()).toBe(true)
		await settle()
		expect(early.received()).toBe("")
		expect(server.connections).toBe(0)

		reachable = true
		const later = offer(server, "203.0.113.1")
		expect(later.unread()).toBe(false)
		await later.greeted()
		// Asked once for each stream.
		expect(asked).toBe(2)
	})

	it("takes no turn out of the pace for a stream it drops while nobody could log in", async () => {
		let reachable = false
		const server = serve({
			streamBurst: 2,
			streamsPerSecond: 0,
			streamBurstPerSource: 1,
			streamsPerSecondPerSource: 0,
			now: () => 1_000_000,
			reachable: () => reachable,
		})
		const log = captureLog()
		// More than either burst allows, from the address a device will come from
		// and from others: what a port anyone can find hears while nothing is paired.
		for (let i = 0; i < 5; i++) expect(offer(server, "203.0.113.1").unread()).toBe(true)
		for (let i = 2; i < 7; i++) expect(offer(server, `203.0.113.${i}`).unread()).toBe(true)
		// Every one went for there being nobody to let in and none for the pace,
		// which is said at warn, and no source is remembered for them.
		expect(log.count("debug", "Dropped a tunnel stream unread")).toBe(10)
		expect(log.loud()).toEqual([])
		expect((server as unknown as { paceBySource: Map<string, unknown> }).paceBySource.size).toBe(0)

		// A code is shown. The device's first stream is read, from the busiest of
		// those addresses, and the pace for every source together is still whole.
		reachable = true
		const device = offer(server, "203.0.113.1")
		expect(device.unread()).toBe(false)
		await device.greeted()
		expect(offer(server, "203.0.113.2").unread()).toBe(false)
		expect(offer(server, "203.0.113.3").unread()).toBe(true)
	})

	it("hangs up on a peer that exchanges keys a second time before it has logged in", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({ isAuthorized: (fp) => fp === fingerprint, authTimeoutMs: 60_000 })

		// A client that completes the handshake and then, in place of logging in,
		// asks for a fresh exchange. Holding the auth callback is what keeps it
		// from logging in first.
		let exchangeAgain = () => {}
		const stranger = dial(server, {
			privateKey: device.private,
			config: { authHandler: () => exchangeAgain() },
		})
		exchangeAgain = () => (stranger.client as unknown as { _protocol: { rekey(): void } })._protocol.rekey()
		await waitFor(() => stranger.serverSide.destroyed)
		await waitFor(() => server.connections === 0)
		expect(await stranger.ready).toBe(false)

		// Once logged in, a device may exchange keys again: long sessions do.
		const paired = dial(server, { privateKey: device.private })
		expect(await paired.ready).toBe(true)
		const rekeyed = new Promise<void>((resolve) => paired.client.once("handshake", () => resolve()))
		;(paired.client as unknown as { _protocol: { rekey(): void } })._protocol.rekey()
		await rekeyed
		// Longer than the grace a hang-up allows, so a hang-up would have landed.
		await settle(400)
		expect(paired.serverSide.destroyed).toBe(false)
		expect(server.connections).toBe(1)
	})

	it("gives a source over its failed-login limit less time to log in", async () => {
		const server = serve({ maxFailuresPerSource: 1, authTimeoutMs: 60_000, strictAuthTimeoutMs: 100 })
		const stranger = generateKeyPair()
		expect(await dial(server, { ip: "203.0.113.1", privateKey: stranger.private }).ready).toBe(false)

		// Both are read, and neither says anything further.
		const hurried = offer(server, "203.0.113.1")
		const unhurried = offer(server, "203.0.113.2")
		await hurried.greeted()
		await unhurried.greeted()
		await waitFor(() => hurried.serverSide.destroyed, 2000)
		expect(unhurried.serverSide.destroyed).toBe(false)
	})

	it("says at most once a minute that it is dropping streams unread, and how many", async () => {
		let clock = 1_000_000
		const server = serve({ streamBurstPerSource: 1, streamsPerSecondPerSource: 0, now: () => clock })
		const log = captureLog()
		const dropping = "Dropping tunnel streams unread"
		const source = "203.0.113.1"
		expect(offer(server, source).unread()).toBe(false)

		// The first is said at once; the rest of the minute is only counted.
		for (let i = 0; i < 5; i++) expect(offer(server, source).unread()).toBe(true)
		expect(log.at("warn", dropping)).toMatchObject([{ dropped: 1 }])
		clock += 59_000
		expect(offer(server, source).unread()).toBe(true)
		expect(log.count("warn", dropping)).toBe(1)
		clock += 1_000
		expect(offer(server, source).unread()).toBe(true)
		expect(log.at("warn", dropping)).toMatchObject([{ dropped: 1 }, { dropped: 6 }])

		// With nobody to let in there is nobody a dropped stream could have been,
		// so those are not worth a warning at all.
		const unpaired = serve({ reachable: () => false })
		for (let i = 0; i < 3; i++) expect(offer(unpaired, source).unread()).toBe(true)
		expect(log.count("debug", "Dropped a tunnel stream unread")).toBe(3)
		expect(log.loud()).toHaveLength(2)
	})

	it("says once in a window that a source has reached its failed-login limit", async () => {
		let clock = 1_000_000
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({
			isAuthorized: (presented) => presented === fingerprint,
			maxFailuresPerSource: 2,
			sourceWindowMs: 60_000,
			now: () => clock,
		})
		const log = captureLog()
		const refused = "Tunnel login refused"
		const tooMany = "Too many failed tunnel logins from one source; each connection from it now gets one attempt"
		const source = "203.0.113.1"
		/** One connection with a key nobody paired, which is one failed login. */
		const fail = async () => {
			expect(await dial(server, { ip: source, privateKey: generateKeyPair().private }).ready).toBe(false)
		}

		// Within its allowance each refusal is a warning, and the one that uses
		// the allowance up is followed by a line about the source.
		await fail()
		expect(log.count("warn", refused)).toBe(1)
		expect(log.count("warn", tooMany)).toBe(0)
		await fail()
		expect(log.count("warn", refused)).toBe(2)
		expect(log.at("warn", tooMany)).toMatchObject([{ source, failures: 2 }])

		// What the source does after that is in the log at debug only.
		await fail()
		await fail()
		expect(log.count("warn", refused)).toBe(2)
		expect(log.count("debug", refused)).toBe(2)
		expect(log.count("warn", tooMany)).toBe(1)

		// A login from there clears the count. Reaching the limit again inside
		// the same window is not said a second time.
		expect(await dial(server, { ip: source, privateKey: device.private }).ready).toBe(true)
		await fail()
		await fail()
		await fail()
		expect(log.count("warn", refused)).toBe(4)
		expect(log.count("debug", refused)).toBe(3)
		expect(log.count("warn", tooMany)).toBe(1)

		// A window later it is.
		clock += 60_000
		await fail()
		await fail()
		expect(log.at("warn", tooMany)).toMatchObject([{ source }, { source, failures: 2 }])
	})

	it("says at warn no more than twenty refused logins a minute from every source together, and counts the rest", async () => {
		let clock = 1_000_000
		// Every connection here is left open, and none of them has to make room.
		const server = serve({ maxFailuresPerSource: 2, maxStreams: 100, now: () => clock })
		const log = captureLog()
		const refused = "Tunnel login refused"
		const tooMany = "Too many failed tunnel logins from one source; each connection from it now gets one attempt"
		const heldBack = "Too many refused tunnel logins to say each at warn; the rest are at debug"
		const stranger = () => ({ algo: "ssh-ed25519", data: keyBlob(generateKeyPair().public) })
		let sources = 0
		/** A connection from a source that has not been heard from, and one failed login on it. */
		const fail = async () => {
			const peer = await connectionFrom(server, `203.0.113.${++sources}`)
			expect(peer.attempt({ key: stranger() })).toEqual({ accepted: false, rejected: true })
			return peer
		}

		// Every source is within its own allowance, so each refusal is a warning
		// until there have been twenty.
		for (let i = 0; i < 20; i++) await fail()
		expect(log.count("warn", refused)).toBe(20)
		expect(log.count("warn", heldBack)).toBe(0)

		// The rest of the minute goes to debug, and that it does is said at once.
		for (let i = 0; i < 4; i++) await fail()
		expect(log.count("warn", refused)).toBe(20)
		expect(log.count("debug", refused)).toBe(4)
		expect(log.at("warn", heldBack)).toMatchObject([{ heldBack: 1 }])

		// The line about a source reaching its own limit is held back with them.
		const peer = await fail()
		expect(peer.attempt({ key: stranger() })).toEqual({ accepted: false, rejected: true })
		expect(log.count("warn", tooMany)).toBe(0)
		expect(log.count("debug", tooMany)).toBe(1)
		expect(log.count("debug", refused)).toBe(6)

		// A minute later there are twenty more to say at warn, and the line about
		// the rest carries how many were held back since the last one.
		clock += 60_000
		for (let i = 0; i < 21; i++) await fail()
		expect(log.count("warn", refused)).toBe(40)
		expect(log.count("debug", refused)).toBe(7)
		expect(log.at("warn", heldBack)).toMatchObject([{ heldBack: 1 }, { heldBack: 7 }])
		expect(log.loud()).toHaveLength(42)
	})

	it("cuts a key algorithm name the peer chose before it reaches the log", async () => {
		const server = serve()
		const log = captureLog()
		const peer = await connectionFrom(server)
		const key = { algo: "x".repeat(5000), data: keyBlob(generateKeyPair().public) }
		expect(peer.attempt({ key })).toEqual({ accepted: false, rejected: true })
		expect(log.at("warn", "Tunnel login refused")).toMatchObject([
			{ reason: `key type ssh-ed25519 does not match offered algorithm ${"x".repeat(64)}` },
		])
	})

	it("refuses what a connection sends after its last allowed attempt without counting or logging it", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		let consulted = 0
		const server = serve({
			isAuthorized: (presented) => {
				consulted++
				return presented === fingerprint
			},
			maxAuthFailures: 2,
		})
		const log = captureLog()
		const source = "203.0.113.1"
		const peer = await connectionFrom(server, source)
		const recorded = () =>
			(server as unknown as { failuresBySource: Map<string, { hits: number[] }> }).failuresBySource.get(source)?.hits
				.length
		const stranger = () => ({ algo: "ssh-ed25519", data: keyBlob(generateKeyPair().public) })

		expect(peer.attempt({ key: stranger() })).toEqual({ accepted: false, rejected: true })
		expect(peer.attempt({ key: stranger() })).toEqual({ accepted: false, rejected: true })
		expect(recorded()).toBe(2)
		expect(consulted).toBe(2)
		expect(log.loud()).toHaveLength(2)

		// ssh2 goes on reading what arrived with the attempt that was one too
		// many. More of the same is refused and leaves no trace, and so is the
		// paired key: this connection is over.
		for (let i = 0; i < 20; i++) {
			expect(peer.attempt({ key: stranger() })).toEqual({ accepted: false, rejected: true })
		}
		expect(peer.attempt({ key: { algo: "ssh-ed25519", data: keyBlob(device.public) } })).toEqual({
			accepted: false,
			rejected: true,
		})
		expect(recorded()).toBe(2)
		expect(consulted).toBe(2)
		expect(log.loud()).toHaveLength(2)
		expect(log.count("debug", "Tunnel login refused")).toBe(0)
	})

	it("lets in only the kinds of key a device may hold, whoever is on the list", async () => {
		const consulted: string[] = []
		// Everything is on this list, so what is refused is refused for the key it is.
		const server = serve({
			isAuthorized: (presented) => {
				consulted.push(presented)
				return true
			},
		})
		const log = captureLog()
		for (const pair of [
			generateKeyPair(),
			utils.generateKeyPairSync("ecdsa", { bits: 256 }),
			utils.generateKeyPairSync("ecdsa", { bits: 384 }),
			utils.generateKeyPairSync("ecdsa", { bits: 521 }),
		]) {
			expect(await dial(server, { privateKey: pair.private }).ready, pair.public.slice(0, 24)).toBe(true)
		}
		expect(log.loud()).toEqual([])

		const rsa = utils.generateKeyPairSync("rsa", { bits: 3072 })
		consulted.length = 0
		expect(await dial(server, { privateKey: rsa.private }).ready).toBe(false)
		// Refused for what it is, before the list is read.
		expect(consulted).toEqual([])
		expect(log.at("warn", "Tunnel login refused")).toMatchObject([
			{ reason: "an RSA key is not a key a device may use" },
		])
	})

	it("refuses an RSA key whatever digest it signs with, and a DSA key", async () => {
		const server = serve({ isAuthorized: () => true })
		const log = captureLog()
		const peer = await connectionFrom(server)
		const rsa = keyBlob(utils.generateKeyPairSync("rsa", { bits: 2048 }).public)

		// ssh2 names the digest a client declared for an RSA signature, and
		// leaves it out for plain `ssh-rsa`, which is SHA-1. None of them lets
		// the key in.
		for (const hashAlgo of [undefined, "sha256"]) {
			expect(peer.attempt({ key: { algo: "ssh-rsa", data: rsa }, hashAlgo })).toEqual({
				accepted: false,
				rejected: true,
			})
		}
		// ssh2 has no generator for DSA keys. One put together by hand reads as
		// one, which is as far as it gets.
		const number = (bytes: number) =>
			Buffer.concat([Buffer.from([0, 0, 0, bytes + 1, 0, 0x80]), Buffer.alloc(bytes - 1, 7)])
		const dsa = Buffer.concat([
			Buffer.from([0, 0, 0, 7]),
			Buffer.from("ssh-dss"),
			number(128),
			number(20),
			number(128),
			number(128),
		])
		expect(peer.attempt({ key: { algo: "ssh-dss", data: dsa } })).toEqual({ accepted: false, rejected: true })
		expect(log.at("warn", "Tunnel login refused").map((line) => line.reason)).toEqual([
			"an RSA key is not a key a device may use",
			"an RSA key is not a key a device may use",
			"an ssh-dss key is not a key a device may use",
		])
	})

	it("does not spend a pairing code on a key it would refuse", async () => {
		const asked: string[] = []
		const redeemed: string[] = []
		const server = serve({
			pairing: {
				accepts: (token) => {
					asked.push(token)
					return true
				},
				redeem: (token) => {
					redeemed.push(token)
					return true
				},
			},
		})
		const rsa = utils.generateKeyPairSync("rsa", { bits: 2048 })
		expect(await dial(server, { privateKey: rsa.private, username: "pair:code:Old%20tablet" }).ready).toBe(false)
		expect(asked).toEqual([])
		expect(redeemed).toEqual([])

		const good = utils.generateKeyPairSync("ecdsa", { bits: 256 })
		expect(await dial(server, { privateKey: good.private, username: "pair:code:Phone" }).ready).toBe(true)
		expect(redeemed).toEqual(["code"])
	})

	it("says a paired key presented a pairing code only once that key has signed", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const calls: string[] = []
		const server = serve({
			isAuthorized: (presented) => presented === fingerprint,
			pairing: {
				accepts: (token) => {
					calls.push(`accepts ${token}`)
					return true
				},
				redeem: (token) => {
					calls.push(`redeem ${token}`)
					return true
				},
				withdraw: (token) => void calls.push(`withdraw ${token}`),
			},
		})

		// A probe is not signed, so anyone who knows a paired key's public half
		// can send one. It is answered and nothing is withdrawn.
		const peer = await connectionFrom(server)
		const key = { algo: "ssh-ed25519", data: keyBlob(device.public) }
		expect(peer.attempt({ username: "pair:code:Phone", key })).toEqual({ accepted: true, rejected: false })
		expect(calls).toEqual([])

		// The login that follows is the ordinary one of a paired key: the code
		// pairs nothing, and is handed over to be withdrawn.
		expect(await dial(server, { privateKey: device.private, username: "pair:code:Phone" }).ready).toBe(true)
		expect(calls).toEqual(["withdraw code"])
		// Without a code in the username there is nothing to hand over.
		expect(await dial(server, { privateKey: device.private }).ready).toBe(true)
		expect(calls).toEqual(["withdraw code"])
	})

	it("stamps each channel it hands over with the device it belongs to", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const delivered: Array<{ device: ReturnType<typeof deviceOf>; tunnelled: boolean }> = []
		const deliver = (socket: Duplex) => {
			delivered.push({ device: deviceOf(socket), tunnelled: isTunnelled(socket) })
			return true
		}
		/** Opens one channel to the dashboard, as a device does for each connection it makes. */
		const open = (client: SshClientType) =>
			new Promise<ClientChannel>((resolve, reject) =>
				client.forwardOut("127.0.0.1", 0, "127.0.0.1", 8080, (err: Error | undefined, channel: ClientChannel) =>
					err ? reject(err) : resolve(channel),
				),
			)
		const target = () => ({ host: "127.0.0.1", port: 8080 })
		const isAuthorized = (presented: string) => presented === fingerprint

		let label: string | undefined = "Pixel 9"
		const named = serve({ isAuthorized, target, deliver, deviceLabel: (asked) => (asked === fingerprint ? label : "") })
		const session = dial(named, { privateKey: device.private })
		expect(await session.ready).toBe(true)
		await open(session.client)
		expect(delivered).toEqual([{ device: { fingerprint, label: "Pixel 9" }, tunnelled: true }])

		// The name is the one the device is listed under as the channel opens,
		// and empty when there is none to give.
		label = "Pixel 9 Pro"
		await open(session.client)
		label = undefined
		await open(session.client)
		expect(delivered.slice(1).map((channel) => channel.device)).toEqual([
			{ fingerprint, label: "Pixel 9 Pro" },
			{ fingerprint, label: "" },
		])

		// A server nobody gave names to still says whose key it was.
		delivered.length = 0
		const unnamed = dial(serve({ isAuthorized, target, deliver }), { privateKey: device.private })
		expect(await unnamed.ready).toBe(true)
		await open(unnamed.client)
		expect(delivered).toEqual([{ device: { fingerprint, label: "" }, tunnelled: true }])
	})

	it("offers only the cheap key exchanges, and no compression", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const server = serve({ isAuthorized: (fp) => fp === fingerprint })
		const withAlgorithms = (algorithms: Record<string, string[]>) =>
			dial(server, { privateKey: device.private, config: { algorithms } }).ready

		for (const kex of ["curve25519-sha256", "curve25519-sha256@libssh.org", "ecdh-sha2-nistp256"]) {
			expect(await withAlgorithms({ kex: [kex] }), kex).toBe(true)
		}
		for (const kex of [
			"ecdh-sha2-nistp384",
			"ecdh-sha2-nistp521",
			"diffie-hellman-group14-sha256",
			"diffie-hellman-group-exchange-sha256",
			"diffie-hellman-group16-sha512",
		]) {
			expect(await withAlgorithms({ kex: [kex] }), kex).toBe(false)
		}
		// A client that prefers compression still connects, without it; one that
		// insists on it does not.
		expect(await withAlgorithms({ compress: ["zlib@openssh.com", "none"] })).toBe(true)
		expect(await withAlgorithms({ compress: ["zlib@openssh.com"] })).toBe(false)
		expect(await withAlgorithms({ compress: ["zlib"] })).toBe(false)
	})
})
