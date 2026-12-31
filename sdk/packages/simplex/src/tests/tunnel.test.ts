import { describe, it, expect, afterEach, beforeAll, vi } from "vitest"
import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import {
	connect as connectTcp,
	createServer as createTcpServer,
	type Server as TcpServer,
	type Socket,
} from "node:net"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { Duplex, PassThrough } from "node:stream"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ssh2, {
	type Algorithms,
	type Client as SshClientType,
	type ClientChannel,
	type Connection,
	type Server as SshServerType,
} from "ssh2"
import {
	TunnelService,
	parseRelayAddress,
	expectedRelayFingerprint,
	relayKey,
	DEFAULT_TUNNEL_RELAY,
	DEFAULT_TUNNEL_RELAY_HOST_KEY,
} from "@/services/tunnel/TunnelService"
import { addLogSink } from "@/services/Logger"
import { EmbeddedSshServer } from "@/services/tunnel/EmbeddedSshServer"
import { deviceOf, isTunnelled } from "@/services/server/http-util"
import {
	TunnelKeyStore,
	fingerprintOf,
	fingerprintOfKeyText,
	generateKeyPair,
	normalizePublicKey,
} from "@/services/tunnel/keys"
import { labelAsRead, PAIRING_CODE_TTL_MS, PairingCodes, pairingLoginOf } from "@/services/tunnel/pairing"

const { Client: SshClient, Server: SshServer, utils } = ssh2

/**
 * A stand-in for simplex-tunnel, the Rust relay: accepts any public key,
 * opens a loopback port on `tcpip-forward`, and pipes every connection on it
 * back to the operator as a `forwarded-tcpip` channel with the requested bind
 * address echoed verbatim (which is what ssh2 matches channels on).
 */
class FakeRelay {
	readonly hostKey = generateKeyPair()
	readonly hostFingerprint = fingerprintOfKeyText(this.hostKey.public)
	private server: SshServerType
	private listeners = new Set<TcpServer>()
	private connections = new Set<Connection>()
	port = 0
	/** Leased port of the most recent forward request. */
	leased?: number
	sessions = 0
	/** What the most recent operator session settled on, once its key exchange is done. */
	negotiated?: { kex: string; cs: { compress: string }; sc: { compress: string } }

	constructor(
		private readonly acceptForward = true,
		algorithms?: Algorithms,
		/** False for a relay that exchanges keys and then refuses the operator's key. */
		private readonly acceptLogin = true,
	) {
		this.server = new SshServer({ hostKeys: [this.hostKey.private], algorithms }, (conn) => this.onConnection(conn))
	}

	start(): Promise<number> {
		return new Promise((resolve) => {
			this.server.listen(0, "127.0.0.1", () => {
				this.port = (this.server.address() as { port: number }).port
				resolve(this.port)
			})
		})
	}

	/** Stops listening and drops every operator session, as a crashed relay would. */
	stop(): void {
		for (const l of this.listeners) l.close()
		for (const conn of this.connections) conn.end()
		this.server.close()
	}

	private onConnection(conn: Connection): void {
		this.sessions++
		this.connections.add(conn)
		// A client that rejects our host key surfaces here as KEY_EXCHANGE_FAILED.
		conn.on("error", () => {})
		conn.on("handshake", (negotiated) => {
			this.negotiated = negotiated as unknown as FakeRelay["negotiated"]
		})
		conn.on("authentication", (ctx) =>
			this.acceptLogin && ctx.method === "publickey" ? ctx.accept() : ctx.reject(["publickey"]),
		)
		conn.on("request", (accept, reject, name, info) => {
			if (name !== "tcpip-forward" || !this.acceptForward) return reject?.()
			const { bindAddr } = info as { bindAddr: string; bindPort: number }
			const listener = createTcpServer((sock) => {
				const port = (listener.address() as { port: number }).port
				conn.forwardOut(
					bindAddr,
					port,
					sock.remoteAddress ?? "127.0.0.1",
					sock.remotePort ?? 0,
					(err, channel) => {
						if (err) return sock.destroy()
						sock.pipe(channel).pipe(sock)
						// A rejected handshake (e.g. the kex test) tears one side down
						// while the other is still writing; the resulting EPIPE has no
						// listener and would surface as an unhandled error attributed to
						// whichever test happens to be running. A real relay never crashes
						// on a client hang-up either.
						channel.on("error", () => {})
						sock.on("error", () => {})
						channel.on("close", () => sock.destroy())
						sock.on("close", () => channel.destroy())
					},
				)
			})
			this.listeners.add(listener)
			listener.listen(0, "127.0.0.1", () => {
				this.leased = (listener.address() as { port: number }).port
				accept?.(this.leased)
			})
		})
		conn.on("close", () => {
			this.sessions--
			this.connections.delete(conn)
		})
	}
}

function startUi(): Promise<{ server: HttpServer; port: number }> {
	return new Promise((resolve) => {
		const server = createHttpServer((req, res) => {
			res.setHeader("Content-Type", "text/plain")
			res.end(`ui ok host=${req.headers.host}`)
		})
		server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }))
	})
}

async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
	const deadline = Date.now() + ms
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting")
		await new Promise((r) => setTimeout(r, 25))
	}
}

/** A phone: an ssh2 client holding a device key. */
/** Pairs a device the only way there is: it makes its own key and hands over the public half. */
function pairOwnKey(service: TunnelService, label: string) {
	const own = generateKeyPair()
	return { ...service.addDevice(label, own.public), privateKey: own.private }
}

function phoneConnect(opts: {
	port: number
	privateKey: string
	expectHostFingerprint?: string
	/** Paired devices log in as anyone; a device redeeming a pairing code logs in as `pair:<token>:<name>`. */
	username?: string
}): Promise<SshClientType> {
	return new Promise((resolve, reject) => {
		const client = new SshClient()
		client.on("ready", () => resolve(client))
		client.on("error", reject)
		client.connect({
			host: "127.0.0.1",
			port: opts.port,
			username: opts.username ?? "simplex",
			privateKey: opts.privateKey,
			readyTimeout: 5000,
			hostVerifier: (key: Buffer) =>
				opts.expectHostFingerprint === undefined || fingerprintOf(key) === opts.expectHostFingerprint,
		})
	})
}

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

/** A peer that ignores the server's polite close, the way a hostile one would. */
function stubborn(stream: Duplex): never {
	const proxy: unknown = new Proxy(stream, {
		get(target, key, receiver) {
			if (key === "end") return () => proxy
			const value = Reflect.get(target, key, receiver)
			return typeof value === "function" ? value.bind(target) : value
		},
	})
	return proxy as never
}

/**
 * Both ends of a stream shaped like a relay channel whose far side never closes
 * anything. Asking the near end to end or to destroy itself only records the
 * request, which is all an ssh2 channel does until its peer answers, and it
 * goes on delivering whatever the far end writes.
 */
function unclosingPair() {
	const state = { endAsked: false, destroyAsked: false, arrived: 0 }
	const near: Duplex = new Duplex({
		read() {},
		write(chunk, _encoding, done) {
			far.push(chunk)
			done()
		},
	})
	const far: Duplex = new Duplex({
		read() {},
		write(chunk: Buffer, _encoding, done) {
			state.arrived += chunk.length
			near.push(chunk)
			done()
		},
	})
	const reallyDestroy = () => {
		Duplex.prototype.destroy.call(near)
		Duplex.prototype.destroy.call(far)
	}
	near.end = (() => {
		state.endAsked = true
		return near
	}) as typeof near.end
	near.destroy = () => {
		state.destroyAsked = true
		return near
	}
	// The far end shrugs off its own client's close as well.
	far.end = (() => far) as typeof far.end
	far.destroy = () => far
	return { near, far, state, reallyDestroy }
}

/**
 * A DISCONNECT message as it travels before any key exchange: in the clear,
 * and padded to the eight-byte block.
 */
function disconnectPacket(reason: number, text: string): Buffer {
	const description = Buffer.from(text)
	// The message number, the reason, the description, and an empty language tag.
	const payload = Buffer.alloc(1 + 4 + 4 + description.length + 4)
	payload[0] = 1
	payload.writeUInt32BE(reason, 1)
	payload.writeUInt32BE(description.length, 5)
	description.copy(payload, 9)
	let padding = 8 - ((5 + payload.length) % 8)
	if (padding < 4) padding += 8
	const packet = Buffer.alloc(5 + payload.length + padding)
	packet.writeUInt32BE(1 + payload.length + padding, 0)
	packet[4] = padding
	payload.copy(packet, 5)
	return packet
}

/**
 * An ssh-dss public key line. ssh2 reads these and has no generator for them,
 * so this one is put together by hand. Its numbers are not a working key,
 * which nothing here gets as far as asking.
 */
function dsaPublicKey(): string {
	const field = (bytes: Buffer) => {
		const length = Buffer.alloc(4)
		length.writeUInt32BE(bytes.length)
		return Buffer.concat([length, bytes])
	}
	/** A positive number of `bytes` bytes, as SSH writes one. */
	const number = (bytes: number) => field(Buffer.concat([Buffer.from([0x00, 0x80]), randomBytes(bytes - 1)]))
	const blob = Buffer.concat([field(Buffer.from("ssh-dss")), number(128), number(20), number(128), number(128)])
	return `ssh-dss ${blob.toString("base64")}`
}

/** Hands a stream to the service's embedded server, as the relay client does. */
function injectInto(service: TunnelService, stream: Duplex, origin: { ip: string; port: number }): void {
	;(service as unknown as { server: EmbeddedSshServer }).server.inject(stream, origin)
}

/** Opens a bare TCP connection to the leased port and returns what the far end says first, or "" if it hangs up unheard. */
function firstBytes(port: number): Promise<string> {
	return new Promise((resolve) => {
		const socket = connectTcp(port, "127.0.0.1")
		let seen = ""
		socket.on("data", (chunk: Buffer) => {
			seen += chunk.toString("latin1")
			socket.destroy()
		})
		socket.on("error", () => {})
		socket.on("close", () => resolve(seen))
	})
}

/** Sends one raw HTTP request through a direct-tcpip channel and returns the response text. */
function httpThrough(
	client: SshClientType,
	host: string,
	port: number,
	request: { method?: string; path?: string } = {},
): Promise<string> {
	const method = request.method ?? "GET"
	const path = request.path ?? "/health"
	return new Promise((resolve, reject) => {
		client.forwardOut("127.0.0.1", 0, host, port, (err: Error | undefined, stream: ClientChannel) => {
			if (err) return reject(err)
			let body = ""
			stream.on("data", (chunk: Buffer) => {
				body += chunk.toString()
			})
			stream.on("close", () => resolve(body))
			stream.on("error", reject)
			// The UI requires this header on every mutation; a device sets it as
			// easily as the operator's browser does, which is the point.
			const headers = method === "GET" || method === "HEAD" ? "" : "X-Simplex-UI: 1\r\nContent-Length: 2\r\n"
			const payload = method === "GET" || method === "HEAD" ? "" : "{}"
			stream.end(
				`${method} ${path} HTTP/1.1\r\nHost: localhost:8686\r\n${headers}Connection: close\r\n\r\n${payload}`,
			)
		})
	})
}

describe("relayKey", () => {
	it("treats every spelling of one relay as the same relay", () => {
		// The hosted relay's pin is keyed on the relay, not on one spelling of its
		// address: written without the port, which the config allows, it still
		// gets the shipped pin and does not trust whatever answers first.
		expect(relayKey("simplex.tunnel.polytope.technology")).toBe(relayKey(DEFAULT_TUNNEL_RELAY))
		expect(relayKey("SIMPLEX.Tunnel.Polytope.Technology:443")).toBe(relayKey(DEFAULT_TUNNEL_RELAY))
		expect(relayKey("simplex.tunnel.polytope.technology.:443")).toBe(relayKey(DEFAULT_TUNNEL_RELAY))
		expect(relayKey("other.example:443")).not.toBe(relayKey(DEFAULT_TUNNEL_RELAY))
		expect(relayKey("other.example:2222")).not.toBe(relayKey("other.example"))
	})

	it("applies the built-in pin to the port-less spelling of the hosted relay", () => {
		expect(expectedRelayFingerprint({}, "simplex.tunnel.polytope.technology", undefined)).toBe(
			DEFAULT_TUNNEL_RELAY_HOST_KEY,
		)
		expect(expectedRelayFingerprint({}, DEFAULT_TUNNEL_RELAY, undefined)).toBe(DEFAULT_TUNNEL_RELAY_HOST_KEY)
	})
})

describe("parseRelayAddress", () => {
	it("defaults the port to 443 and understands IPv6 brackets", () => {
		expect(parseRelayAddress("relay.example.com")).toEqual({ host: "relay.example.com", port: 443 })
		expect(parseRelayAddress("relay.example.com:2222")).toEqual({ host: "relay.example.com", port: 2222 })
		expect(parseRelayAddress("[::1]:443")).toEqual({ host: "::1", port: 443 })
		expect(parseRelayAddress("::1")).toEqual({ host: "::1", port: 443 })
		expect(parseRelayAddress(DEFAULT_TUNNEL_RELAY)).toEqual({
			host: "simplex.tunnel.polytope.technology",
			port: 443,
		})
		expect(() => parseRelayAddress("")).toThrow(/required/)
		expect(() => parseRelayAddress("host:99999")).toThrow(/out of range/)
		expect(() => parseRelayAddress("user@host")).toThrow(/host\[:port\]/)
	})
})

describe("expectedRelayFingerprint", () => {
	it("pins the hosted relay by default, lets config override, and falls back to first contact", () => {
		const known = { relay: "other:443", fingerprint: "SHA256:known" }
		expect(expectedRelayFingerprint({}, DEFAULT_TUNNEL_RELAY, undefined)).toBe(DEFAULT_TUNNEL_RELAY_HOST_KEY)
		expect(expectedRelayFingerprint({}, DEFAULT_TUNNEL_RELAY, known)).toBe(DEFAULT_TUNNEL_RELAY_HOST_KEY)
		expect(expectedRelayFingerprint({ relayHostKey: " SHA256:mine " }, DEFAULT_TUNNEL_RELAY, undefined)).toBe(
			"SHA256:mine",
		)
		expect(expectedRelayFingerprint({}, "other:443", known)).toBe("SHA256:known")
		expect(expectedRelayFingerprint({}, "other:443", undefined)).toBeUndefined()
		expect(expectedRelayFingerprint({}, "third:443", known)).toBeUndefined()
	})
})

describe("TunnelKeyStore", () => {
	it("creates keys once, pairs and revokes devices, and pins the relay", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-keys-"))
		const store = new TunnelKeyStore(dir)
		const operator = store.operatorKey()
		expect(operator.fingerprint).toMatch(/^SHA256:/)
		expect(new TunnelKeyStore(dir).operatorKey().fingerprint).toBe(operator.fingerprint)
		expect(store.hostKey().fingerprint).not.toBe(operator.fingerprint)

		const own = generateKeyPair()
		const device = store.addDevice("Seun's phone", own.public)
		expect(fingerprintOfKeyText(own.private)).toBe(device.fingerprint)
		expect(store.isAuthorized(device.fingerprint)).toBe(true)
		expect(store.devices()).toEqual([device])
		// The file is plain authorized_keys: one key per line, label in the comment.
		expect(readFileSync(join(dir, "tunnel", "authorized_keys"), "utf8")).toMatch(
			/^ssh-ed25519 \S+ simplex-device:Seun's%20phone:\d+\n$/,
		)
		expect(() => store.addDevice("   ", generateKeyPair().public)).toThrow(/label/)

		expect(store.removeDevice(device.fingerprint)).toBe(true)
		expect(store.removeDevice(device.fingerprint)).toBe(false)
		expect(store.isAuthorized(device.fingerprint)).toBe(false)

		expect(store.knownRelay("relay:443")).toBeUndefined()
		store.rememberRelay("relay:443", "SHA256:abc")
		expect(store.knownRelay("relay:443")).toEqual({ relay: "relay:443", fingerprint: "SHA256:abc" })
	})

	it("reads the paired devices again only when their file has changed, by hand included", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-cache-"))
		const store = new TunnelKeyStore(dir)
		const path = join(dir, "tunnel", "authorized_keys")
		expect(store.hasDevices()).toBe(false)
		const first = store.addDevice("phone", generateKeyPair().public)
		const read = store.devices()
		expect(read).toEqual([first])
		expect(store.isAuthorized(first.fingerprint)).toBe(true)
		// The same list, and not another reading of the same file.
		expect(store.devices()).toBe(read)

		const byHand = generateKeyPair().public
		const line = (key: string, label: string) => `${key.trim().split(/\s+/).slice(0, 2).join(" ")} ${label}\n`
		writeFileSync(path, line(byHand, "laptop"))
		expect(store.devices().map((device) => device.label)).toEqual(["laptop"])
		expect(store.isAuthorized(first.fingerprint)).toBe(false)

		// An edit that leaves the size as it was is told by its time.
		const swapped = generateKeyPair().public
		writeFileSync(path, line(swapped, "tablet"))
		utimesSync(path, new Date(), new Date(Date.now() + 5_000))
		expect(store.isAuthorized(fingerprintOfKeyText(swapped))).toBe(true)
		expect(store.isAuthorized(fingerprintOfKeyText(byHand))).toBe(false)

		expect(store.removeDevice(fingerprintOfKeyText(swapped))).toBe(true)
		expect(store.hasDevices()).toBe(false)
		store.addDevice("again", generateKeyPair().public)
		rmSync(path)
		expect(store.hasDevices()).toBe(false)
	})

	it("pins each relay address separately, so moving away and back keeps the old pin", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-pins-"))
		const store = new TunnelKeyStore(dir)
		store.rememberRelay("a:443", "SHA256:aaa")
		store.rememberRelay("b:443", "SHA256:bbb")
		// The second relay does not evict the first: coming back to A still has a
		// pin to check its key against, instead of trusting whatever it presents.
		expect(store.knownRelay("a:443")).toEqual({ relay: "a:443", fingerprint: "SHA256:aaa" })
		expect(store.knownRelay("b:443")).toEqual({ relay: "b:443", fingerprint: "SHA256:bbb" })
		expect(store.knownRelay("c:443")).toBeUndefined()
		// Re-pinning one address rewrites that line only.
		store.rememberRelay("a:443", "SHA256:zzz")
		expect(store.knownRelay("a:443")).toEqual({ relay: "a:443", fingerprint: "SHA256:zzz" })
		expect(store.knownRelay("b:443")).toEqual({ relay: "b:443", fingerprint: "SHA256:bbb" })
		expect(
			readFileSync(join(dir, "tunnel", "known_relay"), "utf8")
				.trim()
				.split("\n"),
		).toHaveLength(2)
	})

	it("reads a pre-per-relay known_relay file written as a single line", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-legacy-pin-"))
		mkdirSync(join(dir, "tunnel"), { recursive: true })
		writeFileSync(join(dir, "tunnel", "known_relay"), "old:443 SHA256:old\n", { mode: 0o600 })
		expect(new TunnelKeyStore(dir).knownRelay("old:443")).toEqual({ relay: "old:443", fingerprint: "SHA256:old" })
	})

	it("throws away a key pair ssh2 generates but cannot read back", () => {
		// ssh2 emits an unparseable pair roughly once in 256. A stored key that
		// cannot be read back breaks remote access on every subsequent boot, so
		// generation retries rather than persisting the bad one.
		// A pair known to parse, taken before the spy is installed — asking ssh2 for
		// a fresh one inside the mock would reintroduce the very 1-in-256 flake
		// this test exists to cover.
		const usable = generateKeyPair("usable")
		const broken = {
			public: "ssh-ed25519 not-a-key",
			private: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n",
		}
		let calls = 0
		const spy = vi.spyOn(ssh2.utils, "generateKeyPairSync").mockImplementation((() => {
			calls++
			return calls <= 2 ? broken : usable
		}) as typeof ssh2.utils.generateKeyPairSync)
		try {
			const pair = generateKeyPair("retry me")
			expect(calls).toBe(3)
			expect(ssh2.utils.parseKey(pair.private)).not.toBeInstanceOf(Error)
			// Nothing usable at all is an error, not an infinite loop.
			calls = 0
			spy.mockImplementation((() => {
				calls++
				return broken
			}) as typeof ssh2.utils.generateKeyPairSync)
			expect(() => generateKeyPair("never works")).toThrow(/Could not generate/)
			expect(calls).toBe(8)
		} finally {
			spy.mockRestore()
		}
	})

	it("pairs a device's public key, and nothing but a public key", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-paste-"))
		const store = new TunnelKeyStore(dir)
		const own = utils.generateKeyPairSync("ed25519", { comment: "from the phone app" })
		const device = store.addDevice("own key", `  ${own.public}\n`)
		expect(device.publicKey).toBe(normalizePublicKey(own.public))
		expect(device.publicKey).not.toContain("from the phone app")
		expect(fingerprintOfKeyText(own.private)).toBe(device.fingerprint)
		expect(store.isAuthorized(device.fingerprint)).toBe(true)
		// The same key cannot be paired twice, and private keys are refused.
		expect(() => store.addDevice("again", own.public)).toThrow(/already paired/)
		expect(() => store.addDevice("oops", own.private)).toThrow(/private key/)
		expect(() => store.addDevice("junk", "ssh-ed25519 notbase64")).toThrow(/Not a valid SSH public key/)
		expect(() => store.addDevice("empty", "   ")).toThrow(/Paste the device/)
		const ecdsa = utils.generateKeyPairSync("ecdsa", { bits: 256 })
		expect(store.addDevice("ecdsa", ecdsa.public).publicKey).toMatch(/^ecdsa-sha2-nistp256 /)
		// Pairing writes the list of public keys and nothing else: no key file
		// for a device ever appears beside it.
		expect(readdirSync(join(dir, "tunnel"))).toEqual(["authorized_keys"])
	})

	it("pairs only the kinds of key a device may log in with", () => {
		const store = new TunnelKeyStore(mkdtempSync(join(tmpdir(), "simplex-tunnel-kinds-")))
		const accepted = [
			generateKeyPair(),
			utils.generateKeyPairSync("ecdsa", { bits: 256 }),
			utils.generateKeyPairSync("ecdsa", { bits: 384 }),
			utils.generateKeyPairSync("ecdsa", { bits: 521 }),
		]
		for (const [index, pair] of accepted.entries()) store.addDevice(`device ${index}`, pair.public)
		expect(store.devices().map((device) => device.publicKey.split(" ")[0])).toEqual([
			"ssh-ed25519",
			"ecdsa-sha2-nistp256",
			"ecdsa-sha2-nistp384",
			"ecdsa-sha2-nistp521",
		])

		// ssh2 reads RSA and DSA keys as well. Neither opens the dashboard,
		// whatever its length, and the refusal says what would.
		const whatWould =
			"A device key must be ssh-ed25519, ecdsa-sha2-nistp256, ecdsa-sha2-nistp384 or ecdsa-sha2-nistp521"
		for (const bits of [1024, 2048, 3072]) {
			const rsa = utils.generateKeyPairSync("rsa", { bits })
			expect(() => store.addDevice(`rsa ${bits}`, rsa.public)).toThrow(`That is an RSA key. ${whatWould}`)
			expect(() => normalizePublicKey(rsa.public)).toThrow(`That is an RSA key. ${whatWould}`)
		}
		expect(() => store.addDevice("dsa", dsaPublicKey())).toThrow(`That is an ssh-dss key. ${whatWould}`)
		expect(store.devices()).toHaveLength(accepted.length)
	})
})

// Real SSH handshakes over loopback: a few seconds normally, longer on a cold
// or loaded runner, so the default 5s budget is not enough.
describe("PairingCodes", () => {
	it("accepts the outstanding code until it is spent, replaced, withdrawn or five minutes old", () => {
		let now = 1_000
		const codes = new PairingCodes(() => now)
		expect(codes.outstanding()).toBeUndefined()
		expect(codes.accepts("anything")).toBe(false)

		const first = codes.issue()
		expect(first.expiresAt).toBe(1_000 + PAIRING_CODE_TTL_MS)
		expect(codes.outstanding()).toEqual({ expiresAt: first.expiresAt })
		// Asking does not spend it: a login asks once for its probe and once more
		// when it signs.
		expect(codes.accepts(first.token)).toBe(true)
		expect(codes.accepts(first.token)).toBe(true)
		expect(codes.accepts(`${first.token}x`)).toBe(false)
		expect(codes.accepts("")).toBe(false)
		// A wrong guess leaves the real code standing, so a stranger cannot cancel
		// a pairing by guessing at it.
		expect(codes.redeem("wrong")).toBe(false)
		expect(codes.redeem(first.token)).toBe(true)
		expect(codes.redeem(first.token)).toBe(false)
		expect(codes.outstanding()).toBeUndefined()

		// Only the newest code pairs anything.
		now = 2_000
		const second = codes.issue()
		now = 3_000
		const third = codes.issue()
		expect(third.token).not.toBe(second.token)
		expect(codes.accepts(second.token)).toBe(false)
		expect(codes.outstanding()).toEqual({ expiresAt: third.expiresAt })

		now = third.expiresAt - 1
		expect(codes.accepts(third.token)).toBe(true)
		now = third.expiresAt
		expect(codes.accepts(third.token)).toBe(false)
		expect(codes.redeem(third.token)).toBe(false)
		expect(codes.outstanding()).toBeUndefined()

		const fourth = codes.issue()
		codes.cancel()
		expect(codes.redeem(fourth.token)).toBe(false)
	})

	it("reads the code and the device's own name out of a login's username", () => {
		expect(pairingLoginOf("simplex")).toBeUndefined()
		expect(pairingLoginOf("pair:abc")).toEqual({ token: "abc", name: "unnamed device" })
		expect(pairingLoginOf("pair:abc:Seun%E2%80%99s%20iPhone")).toEqual({ token: "abc", name: "Seun’s iPhone" })
		// The name is everything after the second colon, and only ever a name.
		expect(pairingLoginOf("pair:abc:a%3Ab:c")).toEqual({ token: "abc", name: "a:b:c" })
		// It is shown in the dashboard and written to the log, so it is kept to
		// one short line, and one that cannot be read is no name at all.
		expect(pairingLoginOf("pair:abc:%20%20Pixel%0A9%09%20")?.name).toBe("Pixel 9")
		expect(pairingLoginOf(`pair:abc:${"x".repeat(200)}`)?.name).toBe("x".repeat(64))
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent("😀".repeat(40))}`)?.name).toBe("😀".repeat(32))
		// Nothing that draws nothing or turns the text around survives, or one device could be
		// listed under what reads as another's name. Line separators become spaces.
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent("\u202eiPh\u200bone\u2066\ufeff")}`)?.name).toBe("iPhone")
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent("My\u2028old\u2029phone")}`)?.name).toBe("My old phone")
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent("\u200b\u202e")}`)?.name).toBe("unnamed device")
		// A run of spaces is drawn as one, so it is kept as one, whatever spaces they are and
		// whatever stood between them, and takes no more than that of the length there is.
		for (const spaced of [
			"My  phone",
			"My \t\r\n phone",
			"My\u00a0\u2003\u3000phone",
			"My \u200b\u202e phone",
			"My\u0000\u0085\u2028phone",
			`My${" ".repeat(100)}phone`,
		]) {
			const { name } = pairingLoginOf(`pair:abc:${encodeURIComponent(spaced)}`)!
			expect(name, JSON.stringify(spaced)).toBe("My phone")
		}
		// A joiner stays: an emoji made of several is drawn with it, and so are the letters of some
		// scripts. With nothing to join it draws nothing, so no name is made of one or ends in one.
		for (const name of ["\u{1f469}\u200d\u{1f4bb} laptop", "\u0dc1\u0dca\u200d\u0dbb\u0dd3 phone"]) {
			expect(pairingLoginOf(`pair:abc:${encodeURIComponent(name)}`)?.name).toBe(name)
		}
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent(" \u200d Pixel 9 \u200d")}`)?.name).toBe("Pixel 9")
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent("\u200d\u200b\u200d")}`)?.name).toBe("unnamed device")
		const cut = `${"x".repeat(61)}\u{1f469}`
		expect(pairingLoginOf(`pair:abc:${encodeURIComponent(`${cut}\u200d\u{1f4bb}`)}`)?.name).toBe(cut)
		for (const unreadable of ["", "%20", "%0A", "%E2%80", "%zz"]) {
			expect(pairingLoginOf(`pair:abc:${unreadable}`), unreadable).toEqual({
				token: "abc",
				name: "unnamed device",
			})
		}
	})

	it("finds two labels that read the same to be the same", () => {
		for (const label of [
			"M\u200cy pho\u200dne",
			"My  phone",
			"My\u00a0phone",
			"My \u2003\u3000phone",
			" My phone\t",
			// A character that draws nothing hides a space beside it.
			"My \u200d phone",
			"My phone \u034f",
			"\ufe0f My phone",
		]) {
			expect(labelAsRead(label), JSON.stringify(label)).toBe("My phone")
		}
		for (const other of ["Myphone", "My phone 2"]) expect(labelAsRead(other)).toBe(other)
	})
})

describe("TunnelService", { timeout: 30_000 }, () => {
	let relay: FakeRelay
	let ui: { server: HttpServer; port: number }
	let tunnel: TunnelService | undefined
	const phones: SshClientType[] = []

	beforeAll(async () => {
		ui = await startUi()
	})

	afterEach(async () => {
		for (const phone of phones.splice(0)) phone.end()
		await tunnel?.stop()
		tunnel = undefined
		relay?.stop()
	})

	function startTunnel(
		overrides: { enabled?: boolean; relayHostKey?: string; relay?: string } = {},
		hooks: { now?: () => number } = {},
	): TunnelService {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-"))
		tunnel = new TunnelService({
			...hooks,
			dataDir: dir,
			config: { enabled: true, relay: `127.0.0.1:${relay.port}`, ...overrides },
			uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
			// The real binary hands the channel to its UI server in-process; the
			// test's UI server takes it the same way.
			deliver: (socket) => {
				ui.server.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel.start()
		return tunnel
	}

	it("stays off unless enabled", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel({ enabled: false })
		expect(service.status().state).toBe("disabled")
		expect(service.status().relay).toBe(`127.0.0.1:${relay.port}`)
		const unconfigured = new TunnelService({
			dataDir: mkdtempSync(join(tmpdir(), "x-")),
			uiTarget: () => ({ host: "127.0.0.1", port: 1 }),
		}).status()
		expect(unconfigured).toMatchObject({ enabled: false, relay: DEFAULT_TUNNEL_RELAY })
		expect(unconfigured.enabledByDefault).toBeUndefined()
		expect(relay.sessions).toBe(0)
	})

	it("is on under the desktop app's default unless the config turns it off", async () => {
		relay = new FakeRelay()
		await relay.start()
		const desktop = (config: { enabled?: boolean }) =>
			new TunnelService({
				dataDir: mkdtempSync(join(tmpdir(), "simplex-tunnel-")),
				config: { relay: `127.0.0.1:${relay.port}`, ...config },
				enabledByDefault: true,
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})

		const turnedOff = desktop({ enabled: false })
		turnedOff.start()
		expect(turnedOff.status()).toMatchObject({ enabled: false, enabledByDefault: true, state: "disabled" })
		expect(relay.sessions).toBe(0)

		const service = desktop({})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")
		expect(service.status()).toMatchObject({ enabled: true, enabledByDefault: true })
	})

	it("is on only for an enabled that is really true", async () => {
		relay = new FakeRelay()
		await relay.start()
		const withEnabled = (enabled: unknown, enabledByDefault?: boolean) =>
			new TunnelService({
				dataDir: mkdtempSync(join(tmpdir(), "simplex-tunnel-")),
				config: { relay: `127.0.0.1:${relay.port}`, enabled: enabled as boolean },
				enabledByDefault,
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})
		// A config file can hold anything under `enabled`. A quoted "false" is a
		// string like any other, and no string opens the solver to the internet.
		for (const notTrue of ["false", "true", "", 1, 0, {}, null]) {
			for (const enabledByDefault of [undefined, true]) {
				const service = withEnabled(notTrue, enabledByDefault)
				service.start()
				expect(service.status().enabled, JSON.stringify(notTrue)).toBe(false)
				expect(service.status().state, JSON.stringify(notTrue)).toBe("disabled")
				await service.stop()
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(relay.sessions).toBe(0)

		// The same value arriving while the tunnel is up turns it off.
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		await service.configure({ enabled: "false" as unknown as boolean })
		expect(service.status()).toMatchObject({ enabled: false, state: "disabled" })
		await waitFor(() => relay.sessions === 0)
	})

	it("connects, leases a port, and lets a paired phone reach the UI and nothing else", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const status = service.status()
		expect(status.port).toBe(relay.leased)
		expect(status.relayFingerprint).toBe(relay.hostFingerprint)

		const paired = pairOwnKey(service, "phone")
		expect(paired.connection).toMatchObject({
			host: "127.0.0.1",
			port: relay.leased,
			username: "simplex",
			hostFingerprint: status.hostFingerprint,
			localForward: `8686:127.0.0.1:${ui.port}`,
		})

		const phone = await phoneConnect({
			port: status.port!,
			privateKey: paired.privateKey,
			expectHostFingerprint: status.hostFingerprint,
		})
		phones.push(phone)
		const response = await httpThrough(phone, "127.0.0.1", ui.port)
		expect(response).toContain("ui ok host=localhost:8686")
		// "localhost" is the same UI; any other port or host is not.
		expect(await httpThrough(phone, "localhost", ui.port)).toContain("ui ok")
		await expect(httpThrough(phone, "127.0.0.1", ui.port + 1)).rejects.toThrow()
		await expect(httpThrough(phone, "example.com", 80)).rejects.toThrow()
		await expect(
			new Promise((resolve, reject) =>
				phone.exec("id", (err: Error | undefined) => (err ? reject(err) : resolve(undefined))),
			),
		).rejects.toThrow()

		// Pairing hands back the device and its public key, never a private one.
		expect(Object.keys(service.addDevice("other", generateKeyPair().public)).sort()).toEqual([
			"connection",
			"device",
			"publicKey",
		])

		// A revoked device cannot come back.
		expect(service.removeDevice(paired.device.fingerprint)).toBe(true)
		await expect(phoneConnect({ port: status.port!, privateKey: paired.privateKey })).rejects.toThrow()
		// Neither can a key simplex never issued.
		const stranger = utils.generateKeyPairSync("ed25519")
		await expect(phoneConnect({ port: status.port!, privateKey: stranger.private })).rejects.toThrow()
	})

	it("refuses a relay whose host key does not match the pin", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel({ relayHostKey: "SHA256:notTheRelay" })
		await waitFor(() => service.status().lastError !== undefined)
		expect(service.status().lastError).toMatch(/host key mismatch/)
		expect(service.status().state).not.toBe("connected")
	})

	it("pins the relay key on first contact and remembers it", async () => {
		relay = new FakeRelay()
		await relay.start()
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-pin-"))
		const opts = { dataDir: dir, uiTarget: () => ({ host: "127.0.0.1", port: ui.port }), maxBackoffMs: 200 }
		tunnel = new TunnelService({ ...opts, config: { enabled: true, relay: `127.0.0.1:${relay.port}` } })
		tunnel.start()
		await waitFor(() => tunnel!.status().state === "connected")
		expect(new TunnelKeyStore(dir).knownRelay(`127.0.0.1:${relay.port}`)).toEqual({
			relay: `127.0.0.1:${relay.port}`,
			fingerprint: relay.hostFingerprint,
		})
		await tunnel.stop()

		// Same address, different key: refused.
		const impostor = new FakeRelay()
		const port = await impostor.start()
		tunnel = new TunnelService({ ...opts, config: { enabled: true, relay: `127.0.0.1:${relay.port}` } })
		// Point the stored pin at the impostor's port so the address matches.
		new TunnelKeyStore(dir).rememberRelay(`127.0.0.1:${port}`, relay.hostFingerprint)
		await tunnel.configure({ relay: `127.0.0.1:${port}` })
		await waitFor(() => tunnel!.status().lastError !== undefined)
		expect(tunnel.status().lastError).toMatch(/host key mismatch/)
		impostor.stop()
	})

	it("reconnects after the relay drops it and reports the outage meanwhile", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		relay.stop()
		await waitFor(() => service.status().state === "reconnecting")
		expect(service.status().port).toBeUndefined()

		relay = new FakeRelay()
		const port = await relay.start()
		await service.configure({ relay: `127.0.0.1:${port}` })
		await waitFor(() => service.status().state === "connected")
		expect(service.status().port).toBe(relay.leased)
	})

	it("can be turned off and on from configure", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		await service.configure({ enabled: false })
		expect(service.status()).toMatchObject({ enabled: false, state: "disabled", port: undefined })
		await waitFor(() => relay.sessions === 0)
		await service.configure({ enabled: true })
		await waitFor(() => service.status().state === "connected")
		await expect(service.configure({ relay: "nope:abc" })).rejects.toThrow(/out of range/)
	})

	it("shows no relay error when it is turned off before the relay has answered the forward", async () => {
		// A relay that lets the solver in, takes its request for a port, and
		// never answers it.
		let asked = false
		let closed = false
		const silent = new SshServer({ hostKeys: [generateKeyPair().private] }, (conn) => {
			conn.on("error", () => {})
			conn.on("authentication", (ctx) => ctx.accept())
			conn.on("request", () => {
				asked = true
			})
			conn.on("close", () => {
				closed = true
			})
		})
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve))
		try {
			const service = new TunnelService({
				dataDir: mkdtempSync(join(tmpdir(), "simplex-unanswered-")),
				config: { enabled: true, relay: `127.0.0.1:${(silent.address() as { port: number }).port}` },
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => asked)
			await service.configure({ enabled: false })
			// ssh2 fails a request it still has open once the connection has
			// closed, which is after configure() has returned.
			await waitFor(() => closed)
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(service.status()).toMatchObject({ enabled: false, state: "disabled", port: undefined })
			expect(service.status().lastError).toBeUndefined()
		} finally {
			silent.close()
		}
	})

	it("shows no relay error when it is turned off while the relay is still shaking hands", async () => {
		// A relay that takes the connection and never says a word.
		const sockets: Socket[] = []
		const mute = createTcpServer((socket) => {
			socket.on("error", () => {})
			socket.resume()
			sockets.push(socket)
		})
		await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve))
		const lines: string[] = []
		const removeSink = addLogSink({ write: (line) => void lines.push(line) })
		try {
			const service = new TunnelService({
				dataDir: mkdtempSync(join(tmpdir(), "simplex-handshake-")),
				config: { enabled: true, relay: `127.0.0.1:${(mute.address() as { port: number }).port}` },
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => sockets.length === 1)
			await service.configure({ enabled: false })
			await waitFor(() => sockets[0].destroyed)
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(service.status()).toMatchObject({ enabled: false, state: "disabled" })
			expect(service.status().lastError).toBeUndefined()
			expect(lines.filter((line) => line.includes('"Tunnel connection error"'))).toEqual([])
		} finally {
			removeSink()
			for (const socket of sockets) socket.destroy()
			mute.close()
		}
	})

	it("shows a device as connected for as long as it holds a session", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const paired = pairOwnKey(service, "phone")
		const connected = () =>
			service.status().devices.find((device) => device.fingerprint === paired.device.fingerprint)?.connected
		expect(connected()).toBe(false)

		const login = { port: service.status().port!, privateKey: paired.privateKey }
		const first = await phoneConnect(login)
		const second = await phoneConnect(login)
		phones.push(first, second)
		await waitFor(() => service.status().activeConnections === 2)
		expect(connected()).toBe(true)

		// One of its two sessions is still open.
		first.end()
		await waitFor(() => service.status().activeConnections === 1)
		expect(connected()).toBe(true)
		second.end()
		await waitFor(() => connected() === false)
	})

	it("hangs up on a live session when its device is revoked", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const paired = pairOwnKey(service, "phone")
		const phone = await phoneConnect({
			port: service.status().port!,
			privateKey: paired.privateKey,
		})
		phones.push(phone)
		expect(await httpThrough(phone, "127.0.0.1", ui.port)).toContain("ui ok")
		await waitFor(() => service.status().activeConnections === 1)
		// The status says which device holds the session, not only how many are open.
		const spare = pairOwnKey(service, "spare")
		const connectedOf = (fingerprint: string) =>
			service.status().devices.find((device) => device.fingerprint === fingerprint)?.connected
		expect(connectedOf(paired.device.fingerprint)).toBe(true)
		expect(connectedOf(spare.device.fingerprint)).toBe(false)

		const closed = new Promise<void>((resolve) => phone.on("close", () => resolve()))
		expect(service.removeDevice(paired.device.fingerprint)).toBe(true)
		// Revoking a lost device has to end the session it is already holding open,
		// not just refuse its next login.
		await closed
		await waitFor(() => service.status().activeConnections === 0)
		await expect(phoneConnect({ port: service.status().port!, privateKey: paired.privateKey })).rejects.toThrow()
	})

	it("ends a session for good when its device is revoked or remote access is turned off, whatever the far side does", async () => {
		relay = new FakeRelay()
		await relay.start()
		// A dashboard that counts what reaches it, over connections it keeps open.
		const requests: string[] = []
		let socketsClosed = 0
		const dashboard = createHttpServer((req, res) => {
			requests.push(req.url ?? "")
			res.end("ok")
		})
		dashboard.on("connection", (socket) => socket.on("close", () => socketsClosed++))
		const service = new TunnelService({
			dataDir: mkdtempSync(join(tmpdir(), "simplex-final-")),
			config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
			uiTarget: () => ({ host: "127.0.0.1", port: 8080 }),
			deliver: (socket) => {
				dashboard.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")

		const pairs: Array<ReturnType<typeof unclosingPair>> = []
		/** Logs a device in over a stream nobody will close, and opens one kept-alive connection to the dashboard. */
		const openSession = async (privateKey: string) => {
			const pair = unclosingPair()
			pairs.push(pair)
			injectInto(service, pair.near, { ip: "203.0.113.20", port: 40000 })
			const client = new SshClient()
			client.on("error", () => {})
			await new Promise<void>((resolve, reject) => {
				client.on("ready", () => resolve())
				client.on("close", () => reject(new Error("closed before it was ready")))
				client.connect({ sock: pair.far, username: "simplex", privateKey, hostVerifier: () => true } as never)
			})
			const channel = await new Promise<ClientChannel>((resolve, reject) =>
				client.forwardOut("127.0.0.1", 0, "127.0.0.1", 8080, (err: Error | undefined, opened: ClientChannel) =>
					err ? reject(err) : resolve(opened),
				),
			)
			channel.on("error", () => {})
			channel.resume()
			const request = (path: string) => channel.write(`GET ${path} HTTP/1.1\r\nHost: localhost:8686\r\n\r\n`)
			return { ...pair, request }
		}
		/** What must hold once this side has ended a session, with the far side still sending. */
		const expectEnded = async (session: Awaited<ReturnType<typeof openSession>>, path: string, served: string[]) => {
			const before = session.state.arrived
			session.request(path)
			await waitFor(() => session.state.arrived > before)
			await waitFor(() => service.status().activeConnections === 0)
			// Longer than the grace a hang-up allows, so anything still on its way in has landed.
			await new Promise((resolve) => setTimeout(resolve, 400))
			expect(requests).toEqual(served)
			// The stream the relay handed over was told to close, and what it went
			// on delivering was read and dropped, not held.
			expect(session.state.destroyAsked).toBe(true)
			expect(session.near.readableLength).toBe(0)
		}

		try {
			const phone = pairOwnKey(service, "phone")
			const revoked = await openSession(phone.privateKey)
			revoked.request("/before-revoke")
			await waitFor(() => requests.length === 1)
			expect(service.status().activeConnections).toBe(1)
			expect(service.removeDevice(phone.device.fingerprint)).toBe(true)
			await expectEnded(revoked, "/after-revoke", ["/before-revoke"])
			expect(socketsClosed).toBe(1)

			const tablet = pairOwnKey(service, "tablet")
			const switchedOff = await openSession(tablet.privateKey)
			switchedOff.request("/before-off")
			await waitFor(() => requests.length === 2)
			const relayClient = (service as unknown as { client: SshClientType }).client
			const relaySocket = (relayClient as unknown as { _sock: { destroyed: boolean } })._sock
			await service.configure({ enabled: false })
			// Destroyed, not ended: an ended socket lasts until the relay closes its half.
			expect(relaySocket.destroyed).toBe(true)
			await expectEnded(switchedOff, "/after-off", ["/before-revoke", "/before-off"])
			expect(socketsClosed).toBe(2)

			// A relay that kept the old connection open can still offer streams on
			// it. They are refused, not read.
			const accept = vi.fn()
			const reject = vi.fn()
			relayClient.emit(
				"tcp connection",
				{ srcIP: "203.0.113.21", srcPort: 40001, destIP: "0.0.0.0", destPort: 0 },
				accept,
				reject,
			)
			expect(reject).toHaveBeenCalledTimes(1)
			expect(accept).not.toHaveBeenCalled()
		} finally {
			for (const pair of pairs) pair.reallyDestroy()
		}
	})

	it("closes a connection its device has taken leave of, without waiting for the stream to close", async () => {
		const device = generateKeyPair()
		const fingerprint = fingerprintOfKeyText(device.public)
		const embedded = new EmbeddedSshServer({
			hostKey: generateKeyPair().private,
			isAuthorized: (presented) => presented === fingerprint,
			target: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: () => true,
		})
		const pair = unclosingPair()
		try {
			embedded.inject(pair.near, { ip: "203.0.113.30", port: 40000 })
			const client = new SshClient()
			client.on("error", () => {})
			await new Promise<void>((resolve, reject) => {
				client.on("ready", () => resolve())
				client.on("close", () => reject(new Error("closed before it was ready")))
				client.connect({
					sock: pair.far,
					username: "simplex",
					privateKey: device.private,
					hostVerifier: () => true,
				} as never)
			})
			expect(embedded.connections).toBe(1)
			expect(embedded.isDeviceConnected(fingerprint)).toBe(true)

			// The device says it is disconnecting. ssh2 ends its side on hearing
			// that and would go on reading for as long as the stream stayed open.
			client.end()
			await waitFor(() => embedded.connections === 0)
			expect(embedded.isDeviceConnected(fingerprint)).toBe(false)
			await waitFor(() => pair.state.destroyAsked)
		} finally {
			embedded.close()
			pair.reallyDestroy()
		}
	})

	it("refuses a forwarded stream whose source is not an address", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		pairOwnKey(service, "phone")
		const relayClient = (service as unknown as { client: SshClientType }).client
		const opened: Duplex[] = []
		/** Offers a stream as the relay does, naming `srcIP` as where it came from; true if it was taken. */
		const taken = (srcIP: string) => {
			const accept = vi.fn(() => {
				const { clientSide, serverSide } = pipePair()
				opened.push(clientSide, serverSide)
				return serverSide
			})
			const reject = vi.fn()
			relayClient.emit("tcp connection", { srcIP, srcPort: 40000, destIP: "0.0.0.0", destPort: 0 }, accept, reject)
			expect(accept.mock.calls.length + reject.mock.calls.length).toBe(1)
			return accept.mock.calls.length === 1
		}
		try {
			// The relay chooses this string, and it is written to the log and used
			// as the key a source is counted by.
			for (const notAnAddress of ["", "localhost", "1.2.3", "203.0.113.1 ", "203.0.113.1\nadmin", "x".repeat(300)]) {
				expect(taken(notAnAddress), JSON.stringify(notAnAddress)).toBe(false)
			}
			// A zone is the far side's own name for one of its interfaces, and can
			// be any length.
			for (const zoned of ["fe80::1%eth0", `fe80::1%${"a".repeat(1000)}`]) {
				expect(taken(zoned), zoned.slice(0, 20)).toBe(false)
			}
			for (const address of ["203.0.113.1", "2001:db8::1", "::ffff:203.0.113.1"]) {
				expect(taken(address), address).toBe(true)
			}
			expect(service.status().activeConnections).toBe(0)
		} finally {
			for (const stream of opened) stream.destroy()
		}
	})

	it("takes forwarded streams only from the relay connection it is using", async () => {
		relay = new FakeRelay()
		await relay.start()
		const other = new FakeRelay()
		await other.start()
		const opened: Duplex[] = []
		try {
			const service = startTunnel()
			await waitFor(() => service.status().state === "connected")
			pairOwnKey(service, "phone")
			const relayClient = () => (service as unknown as { client: SshClientType }).client
			/** Offers a stream on a relay connection, as the relay at its far end does; true if it was taken. */
			const taken = (client: SshClientType) => {
				const accept = vi.fn(() => {
					const { clientSide, serverSide } = pipePair()
					opened.push(clientSide, serverSide)
					return serverSide
				})
				const reject = vi.fn()
				client.emit(
					"tcp connection",
					{ srcIP: "203.0.113.1", srcPort: 40000, destIP: "0.0.0.0", destPort: 0 },
					accept,
					reject,
				)
				expect(accept.mock.calls.length + reject.mock.calls.length).toBe(1)
				return accept.mock.calls.length === 1
			}
			const first = relayClient()
			expect(taken(first)).toBe(true)

			// Moved to another relay, remote access is as much on as it was. The
			// connection to the first relay is one this side has given up, and a
			// relay that kept it open is not heard on it.
			await service.configure({ relay: `127.0.0.1:${other.port}` })
			await waitFor(() => service.status().state === "connected")
			expect(service.status().enabled).toBe(true)
			expect(relayClient()).not.toBe(first)
			expect(taken(first)).toBe(false)
			expect(taken(relayClient())).toBe(true)
		} finally {
			for (const stream of opened) stream.destroy()
			other.stop()
		}
	})

	it("counts a password attempt as a failed login but not the client's method probe", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		// Paired first: until a device is, the server reads nothing at all.
		const paired = pairOwnKey(service, "phone")

		// Three password attempts is the per-connection limit; a client that only
		// ever offers passwords is trying a door that does not exist.
		await expect(
			new Promise((resolve, reject) => {
				const client = new SshClient()
				client.on("ready", () => resolve(undefined))
				client.on("error", reject)
				client.connect({
					host: "127.0.0.1",
					port,
					username: "simplex",
					password: "hunter2",
					readyTimeout: 5000,
					hostVerifier: () => true,
				})
			}),
		).rejects.toThrow()

		// The `none` probe every client opens with is part of the handshake, so a
		// paired device still connects afterwards rather than being rate-limited
		// out by its own greeting.
		const phone = await phoneConnect({ port, privateKey: paired.privateKey })
		phones.push(phone)
		expect(await httpThrough(phone, "127.0.0.1", ui.port)).toContain("ui ok")
	})

	it("reads nothing a stranger sends until a device is paired or a pairing code is out", async () => {
		relay = new FakeRelay()
		await relay.start()
		let clock = 1_000_000
		const service = startTunnel({}, { now: () => clock })
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!

		// Nobody could log in, so the stream is dropped before the server has
		// said a word, let alone exchanged keys.
		expect(await firstBytes(port)).toBe("")
		expect(service.status().activeConnections).toBe(0)

		const { expiresAt } = service.offerPairing()
		expect(await firstBytes(port)).toMatch(/^SSH-2\.0-/)
		service.cancelPairing(expiresAt)
		expect(await firstBytes(port)).toBe("")

		const paired = pairOwnKey(service, "phone")
		expect(await firstBytes(port)).toMatch(/^SSH-2\.0-/)

		// A device revoked a moment ago is still answered, so it is refused at
		// login and can tell that from a solver that is offline. Ten minutes on,
		// with nothing else paired, streams are dropped unread again.
		service.removeDevice(paired.device.fingerprint)
		expect(await firstBytes(port)).toMatch(/^SSH-2\.0-/)
		await expect(phoneConnect({ port, privateKey: paired.privateKey })).rejects.toThrow(
			/authentication methods failed/i,
		)
		clock += 10 * 60_000
		expect(await firstBytes(port)).toBe("")

		// A key written into the file by hand counts from the next stream on.
		const byHand = generateKeyPair().public.trim().split(/\s+/).slice(0, 2).join(" ")
		const keysDir = (service as unknown as { keys: TunnelKeyStore }).keys.dir
		writeFileSync(join(keysDir, "authorized_keys"), `${byHand} laptop\n`)
		expect(await firstBytes(port)).toMatch(/^SSH-2\.0-/)
	})

	it("tells the device to forward to the address the UI is actually bound to", async () => {
		relay = new FakeRelay()
		await relay.start()
		// A UI on a specific non-loopback address: isTarget accepts only that
		// address, so a forward naming 127.0.0.1 is refused, and the address the
		// panel advertises has to be the bound one.
		const lan = await new Promise<{ server: HttpServer; port: number; host: string }>((resolve) => {
			const server = createHttpServer((_req, res) => res.end("lan ui ok"))
			server.listen(0, "0.0.0.0", () => {
				const port = (server.address() as { port: number }).port
				resolve({ server, port, host: "127.0.0.1" })
			})
		})
		try {
			const dir = mkdtempSync(join(tmpdir(), "simplex-bind-"))
			const service = new TunnelService({
				dataDir: dir,
				config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
				// Stand-in for `--ui <specific-address>`: whatever host is given here
				// is the only one isTarget will accept.
				uiTarget: () => ({ host: lan.host, port: lan.port }),
				deliver: (socket) => {
					lan.server.emit("connection", socket)
					return true
				},
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => service.status().state === "connected")
			const paired = pairOwnKey(service, "phone")
			expect(paired.connection.localForward).toBe(`8686:${lan.host}:${lan.port}`)
			const phone = await phoneConnect({ port: service.status().port!, privateKey: paired.privateKey })
			phones.push(phone)
			// What the panel shows is what the server accepts.
			const [, forwardHost, forwardPort] = paired.connection.localForward.split(":")
			expect(await httpThrough(phone, forwardHost, Number(forwardPort))).toContain("lan ui ok")
		} finally {
			lan.server.close()
		}
	})

	it("destroys the stream of a peer that fails auth and ignores the disconnect", async () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-hangup-"))
		const keys = new TunnelKeyStore(dir)
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: () => false,
			target: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: () => true,
			maxAuthFailures: 1,
			authTimeoutMs: 60_000, // long, so only the failure limit can end this
		})
		const { clientSide, serverSide } = pipePair()
		embedded.inject(serverSide, { ip: "203.0.113.7", port: 40000 })
		const stranger = generateKeyPair()
		const client = new SshClient()
		client.on("error", () => {})
		// conn.end() closes our write side only. A peer whose stream ignores end()
		// must not keep the session, its protocol state and its slot in the
		// connection count for as long as it likes.
		client.connect({
			sock: stubborn(clientSide),
			username: "simplex",
			privateKey: stranger.private,
			hostVerifier: () => true,
		} as never)
		await waitFor(() => (serverSide as unknown as { destroyed: boolean }).destroyed, 8000)
		await waitFor(() => embedded.connections === 0, 8000)
		clientSide.destroy()
		embedded.close()
	})

	it("rejects a forged signature from an authorized key blob (algorithm confusion)", async () => {
		// The whole point of public-key auth is that knowing the public half buys
		// nothing. ssh2's key.verify() returns an Error (not false) on a critical
		// failure, which a loose `!key.verify(...)` would take for a signature
		// that checked out. An attacker who knows a paired
		// device's *public* key offers that ed25519 blob tagged as an RSA signature
		// algorithm and a garbage signature — no private key. It must fail.
		const dir = mkdtempSync(join(tmpdir(), "simplex-forge-"))
		const keys = new TunnelKeyStore(dir)
		const victim = generateKeyPair()
		const victimBlob = utils.parseKey(victim.public).getPublicSSH()
		const victimFingerprint = fingerprintOf(victimBlob)
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: (fp) => fp === victimFingerprint,
			target: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: () => true,
			// Let the client exhaust its one forged method and end its own
			// connection, rather than the server force-destroying the stream
			// mid-protocol — the latter races a late disconnect write into a dead
			// pipe (EPIPE) that would surface as an unhandled error in a later test.
			authTimeoutMs: 60_000,
		})
		const { clientSide, serverSide } = pipePair()
		embedded.inject(serverSide, { ip: "203.0.113.9", port: 40002 })

		// A "parsed key" whose type is ssh-rsa (so ssh2 signs with rsa-sha2-256,
		// hashAlgo sha256) but whose public blob is the victim's ed25519 key and
		// whose sign() returns garbage — exactly the exploit shape, no private key.
		const donor = utils.parseKey(utils.generateKeyPairSync("rsa", { bits: 2048 }).private)
		const forged = Object.create(Object.getPrototypeOf(donor))
		for (const sym of Object.getOwnPropertySymbols(donor)) forged[sym] = (donor as never)[sym]
		Object.assign(forged, {
			type: "ssh-rsa",
			getPublicSSH: () => victimBlob,
			getPublicPEM: () => donor.getPublicPEM(),
			sign: () => randomBytes(256),
			isPrivateKey: () => true,
		})

		const client = new SshClient()
		const authenticated = await new Promise<boolean>((resolve) => {
			client.on("ready", () => resolve(true))
			client.on("error", () => resolve(false))
			client.on("close", () => resolve(false))
			client.connect({
				sock: clientSide,
				username: "simplex",
				authHandler: () => ({ type: "publickey", username: "simplex", key: forged }),
				hostVerifier: () => true,
			} as never)
		})
		expect(authenticated).toBe(false)
		expect(embedded.connections).toBe(0)
		client.end()
		clientSide.destroy()
		embedded.close()
	})

	it("refuses a publickey request that carries only half of a signed attempt", async () => {
		// ssh2 fills ctx.signature and ctx.blob together, so this shape cannot be
		// produced over the wire against the pinned version. It is asserted
		// directly so that nothing rests on that invariant holding in the next
		// one. ctx.accept() is not neutral: PKAuthContext.accept() sends PK_OK
		// only when there is no signature and authenticates outright when there is
		// one, so a half-populated request routed to it would be authenticated
		// having never been verified.
		const dir = mkdtempSync(join(tmpdir(), "simplex-halfsig-"))
		const keys = new TunnelKeyStore(dir)
		const device = generateKeyPair()
		const parsedDevice = utils.parseKey(device.public)
		if (parsedDevice instanceof Error) throw parsedDevice
		const deviceBlob = parsedDevice.getPublicSSH()
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: (fp) => fp === fingerprintOf(deviceBlob),
			target: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: () => true,
			authTimeoutMs: 60_000,
		})

		// The handler under test is registered on the real ssh2 Connection, which is
		// raised only once a peer completes an identification line.
		let conn: Connection | undefined
		;(embedded as unknown as { server: SshServerType }).server.on("connection", (c: Connection) => {
			conn = c
		})
		const { clientSide, serverSide } = pipePair()
		embedded.inject(serverSide, { ip: "203.0.113.11", port: 40003 })
		clientSide.write("SSH-2.0-halfsig\r\n")
		await waitFor(() => conn !== undefined)

		const attempt = (signature: Buffer | undefined, blob: Buffer | undefined) => {
			const seen = { accepted: false, rejected: false }
			conn!.emit("authentication", {
				method: "publickey",
				key: { algo: "ssh-ed25519", data: deviceBlob },
				signature,
				blob,
				hashAlgo: undefined,
				accept: () => {
					seen.accepted = true
				},
				reject: () => {
					seen.rejected = true
				},
			} as never)
			return seen
		}

		// A signature with nothing to verify it against cannot have been verified.
		expect(attempt(randomBytes(64), undefined)).toEqual({ accepted: false, rejected: true })
		// The mirror image is just as malformed.
		expect(attempt(undefined, randomBytes(32))).toEqual({ accepted: false, rejected: true })
		// An honest probe still gets its PK_OK.
		expect(attempt(undefined, undefined)).toEqual({ accepted: true, rejected: false })

		clientSide.destroy()
		embedded.close()
	})

	it("reaps a peer that never finishes the SSH identification line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-ident-"))
		const keys = new TunnelKeyStore(dir)
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: () => false,
			target: () => ({ host: "127.0.0.1", port: 1 }),
			deliver: () => true,
			authTimeoutMs: 300,
		})
		const { clientSide, serverSide } = pipePair()
		embedded.inject(serverSide, { ip: "203.0.113.8", port: 40001 })
		// A partial ident line: ssh2 raises no connection event for it, so this
		// stream reaches none of the per-connection timers.
		clientSide.write("SSH-2.0-evil")
		await waitFor(() => (serverSide as unknown as { destroyed: boolean }).destroyed, 5000)
		clientSide.destroy()
		embedded.close()
	})

	it("keeps a stored RSA key listed, so it can be revoked, and does not let it log in", async () => {
		relay = new FakeRelay()
		await relay.start()
		const dir = mkdtempSync(join(tmpdir(), "simplex-rsa-key-"))
		// A line that is already in the file: put there by hand, or paired by a
		// version that took RSA keys. Nothing checks what kind of key it is.
		const rsa = utils.generateKeyPairSync("rsa", { bits: 2048 })
		const rsaLine = rsa.public.trim().split(/\s+/).slice(0, 2).join(" ")
		mkdirSync(join(dir, "tunnel"), { recursive: true })
		writeFileSync(join(dir, "tunnel", "authorized_keys"), `${rsaLine} old tablet\n`)
		const service = new TunnelService({
			dataDir: dir,
			config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
			uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: (socket) => {
				ui.server.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")

		const fingerprint = fingerprintOfKeyText(rsa.public)
		expect(service.status().devices).toMatchObject([{ fingerprint, label: "old tablet", canConnect: false }])
		await expect(phoneConnect({ port: service.status().port!, privateKey: rsa.private })).rejects.toThrow()
		// It cannot be paired afresh either, by pasting it or with a code.
		expect(() => service.addDevice("old tablet", rsa.public)).toThrow(/That is an RSA key/)
		const { token } = JSON.parse(service.offerPairing().code) as { token: string }
		await expect(
			phoneConnect({ port: service.status().port!, privateKey: rsa.private, username: `pair:${token}:Old%20tablet` }),
		).rejects.toThrow()
		expect(service.status().pairing).toBeDefined()

		expect(service.removeDevice(fingerprint)).toBe(true)
		expect(service.status().devices).toEqual([])
	})

	it("refuses a client that will only do an expensive key exchange", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const paired = pairOwnKey(service, "phone")
		// group18 is an 8192-bit modulus: ~107ms of synchronous CPU per handshake
		// on the loop that fills orders, chosen by the client. It is not offered,
		// so a client that insists on it cannot connect at all.
		await expect(
			new Promise((resolve, reject) => {
				const client = new SshClient()
				client.on("ready", () => resolve(undefined))
				client.on("error", reject)
				client.connect({
					host: "127.0.0.1",
					port: service.status().port!,
					username: "simplex",
					privateKey: paired.privateKey,
					readyTimeout: 5000,
					hostVerifier: () => true,
					algorithms: { kex: ["diffie-hellman-group18-sha512"] },
				} as never)
			}),
		).rejects.toThrow(/kex|algorithm|handshake/i)
		// A normal client is unaffected.
		const phone = await phoneConnect({ port: service.status().port!, privateKey: paired.privateKey })
		phones.push(phone)
		expect(await httpThrough(phone, "127.0.0.1", ui.port)).toContain("ui ok")
	})

	it("offers the relay only the cheap key exchanges, and no compression", async () => {
		// The far side chooses among what this side offers, and the work is done
		// on the loop that fills orders. A relay that will do nothing else gets no
		// session.
		for (const algorithms of [
			{ kex: ["diffie-hellman-group18-sha512"] },
			{ kex: ["diffie-hellman-group-exchange-sha256"] },
			{ kex: ["ecdh-sha2-nistp521"] },
			{ compress: ["zlib"] },
			{ compress: ["zlib@openssh.com"] },
		] satisfies Algorithms[]) {
			relay = new FakeRelay(true, algorithms)
			await relay.start()
			const service = startTunnel()
			await waitFor(() => service.status().lastError !== undefined)
			expect(service.status().lastError, JSON.stringify(algorithms)).toMatch(/no matching/)
			expect(service.status().state, JSON.stringify(algorithms)).not.toBe("connected")
			expect(relay.negotiated, JSON.stringify(algorithms)).toBeUndefined()
			expect(relay.leased).toBeUndefined()
			await service.stop()
			relay.stop()
		}

		// One that also does what this side offers gets that, whatever it prefers.
		relay = new FakeRelay(true, {
			kex: ["diffie-hellman-group18-sha512", "ecdh-sha2-nistp256"],
			compress: ["zlib", "none"],
		})
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		expect(relay.negotiated).toMatchObject({
			kex: "ecdh-sha2-nistp256",
			cs: { compress: "none" },
			sc: { compress: "none" },
		})
	})

	it("does not pin a relay key until the handshake proves the relay holds it", async () => {
		relay = new FakeRelay()
		await relay.start()
		const dir = mkdtempSync(join(tmpdir(), "simplex-pin-order-"))
		const service = new TunnelService({
			dataDir: dir,
			config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
			uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: (socket) => {
				ui.server.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")
		// Written only once the session is up. ssh2 calls hostVerifier while
		// handling KEXDH_REPLY, before the signature over the exchange hash is
		// checked, so anything pinned there is only a claim.
		expect(new TunnelKeyStore(dir).knownRelay(`127.0.0.1:${relay.port}`)).toEqual({
			relay: `127.0.0.1:${relay.port}`,
			fingerprint: relay.hostFingerprint,
		})
	})

	it("pins nothing a relay showed in a handshake that failed, under that relay or the next", async () => {
		relay = new FakeRelay()
		await relay.start()
		// Exchanges keys, which shows its host key, and then refuses the operator's.
		const refusing = new FakeRelay(true, undefined, false)
		await refusing.start()
		const dir = mkdtempSync(join(tmpdir(), "simplex-pin-carry-"))
		const home = `127.0.0.1:${relay.port}`
		const away = `127.0.0.1:${refusing.port}`
		try {
			const service = new TunnelService({
				dataDir: dir,
				config: { enabled: true, relay: home },
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => service.status().state === "connected")
			const pinned = { relay: home, fingerprint: relay.hostFingerprint }
			expect(new TunnelKeyStore(dir).knownRelay(home)).toEqual(pinned)

			await service.configure({ relay: away })
			await waitFor(() => refusing.negotiated !== undefined && service.status().lastError !== undefined)
			expect(service.status().lastError).toMatch(/authentication/i)
			expect(service.status().state).not.toBe("connected")

			// Back on the first relay, whose pin is still the one its own handshake earned.
			await service.configure({ relay: home })
			await waitFor(() => service.status().state === "connected")
			expect(new TunnelKeyStore(dir).knownRelay(home)).toEqual(pinned)
			expect(new TunnelKeyStore(dir).knownRelay(away)).toBeUndefined()

			// So the next connection to it is not refused for a key it never had.
			await service.configure({ enabled: false })
			await waitFor(() => relay.sessions === 0)
			await service.configure({ enabled: true })
			await waitFor(() => service.status().state === "connected" || service.status().lastError !== undefined)
			expect(service.status().lastError).toBeUndefined()
			expect(service.status().state).toBe("connected")
		} finally {
			refusing.stop()
		}
	})

	it("shows a relay's own host key, never the one the relay before it showed", async () => {
		relay = new FakeRelay()
		await relay.start()
		const other = new FakeRelay()
		await other.start()
		try {
			const service = startTunnel()
			await waitFor(() => service.status().state === "connected")
			expect(service.status().relayFingerprint).toBe(relay.hostFingerprint)

			// Asked before the other relay can have answered: nothing is known of it yet.
			await service.configure({ relay: `127.0.0.1:${other.port}` })
			expect(service.status().relayFingerprint).toBeUndefined()
			await waitFor(() => service.status().state === "connected")
			expect(service.status().relayFingerprint).toBe(other.hostFingerprint)

			// Turned off, nothing connects, so there is only what was pinned to go by.
			await service.configure({ enabled: false })
			await service.configure({ relay: `127.0.0.1:${relay.port}` })
			expect(service.status().relayFingerprint).toBe(relay.hostFingerprint)
			await service.configure({ relay: "relay.example:443" })
			expect(service.status().relayFingerprint).toBeUndefined()
		} finally {
			other.stop()
		}
	})

	it("drops a configured host key pin when the relay changes", async () => {
		relay = new FakeRelay()
		await relay.start()
		const other = new FakeRelay()
		await other.start()
		try {
			// A pin is set for one relay. Carried to another it would fail the check
			// forever, with an error telling the operator to delete a file that
			// path never reads.
			const service = startTunnel({ relayHostKey: relay.hostFingerprint })
			await waitFor(() => service.status().state === "connected")
			await service.configure({ relay: `127.0.0.1:${other.port}` })
			await waitFor(() => service.status().state === "connected")
			expect(service.status().relayFingerprint).toBe(other.hostFingerprint)
		} finally {
			other.stop()
		}
	})

	it("carries a large body each way through a session, whole and in order", async () => {
		relay = new FakeRelay()
		await relay.start()
		const download = randomBytes(3 * 1024 * 1024)
		let uploaded: Buffer | undefined
		const dashboard = createHttpServer((req, res) => {
			const chunks: Buffer[] = []
			req.on("data", (chunk: Buffer) => chunks.push(chunk))
			req.on("end", () => {
				uploaded = Buffer.concat(chunks)
				res.setHeader("Content-Length", download.length)
				res.end(download)
			})
		})
		const service = new TunnelService({
			dataDir: mkdtempSync(join(tmpdir(), "simplex-large-")),
			config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
			uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: (socket) => {
				dashboard.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")
		const paired = pairOwnKey(service, "phone")
		const phone = await phoneConnect({ port: service.status().port!, privateKey: paired.privateKey })
		phones.push(phone)

		const upload = randomBytes(2 * 1024 * 1024)
		const answer = await new Promise<Buffer>((resolve, reject) => {
			phone.forwardOut("127.0.0.1", 0, "127.0.0.1", ui.port, (err: Error | undefined, stream: ClientChannel) => {
				if (err) return reject(err)
				const chunks: Buffer[] = []
				stream.on("data", (chunk: Buffer) => chunks.push(chunk))
				stream.on("close", () => resolve(Buffer.concat(chunks)))
				stream.on("error", reject)
				stream.write(
					`POST /upload HTTP/1.1\r\nHost: localhost:8686\r\nContent-Length: ${upload.length}\r\nConnection: close\r\n\r\n`,
				)
				stream.end(upload)
			})
		})
		expect(uploaded?.equals(upload)).toBe(true)
		expect(answer.subarray(answer.indexOf("\r\n\r\n") + 4).equals(download)).toBe(true)
	})

	it("names the paired device each tunnelled connection belongs to", async () => {
		relay = new FakeRelay()
		await relay.start()
		const devices: Array<ReturnType<typeof deviceOf>> = []
		const service = new TunnelService({
			dataDir: mkdtempSync(join(tmpdir(), "simplex-device-name-")),
			config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
			uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: (socket) => {
				devices.push(deviceOf(socket))
				ui.server.emit("connection", socket)
				return true
			},
			maxBackoffMs: 200,
		})
		tunnel = service
		service.start()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!

		const phone = pairOwnKey(service, "phone")
		const tablet = pairOwnKey(service, "tablet")
		const fromPhone = await phoneConnect({ port, privateKey: phone.privateKey })
		const fromTablet = await phoneConnect({ port, privateKey: tablet.privateKey })
		phones.push(fromPhone, fromTablet)
		expect(await httpThrough(fromPhone, "127.0.0.1", ui.port)).toContain("ui ok")
		expect(await httpThrough(fromTablet, "127.0.0.1", ui.port)).toContain("ui ok")
		expect(await httpThrough(fromPhone, "127.0.0.1", ui.port)).toContain("ui ok")
		expect(devices).toEqual([
			{ fingerprint: phone.device.fingerprint, label: "phone" },
			{ fingerprint: tablet.device.fingerprint, label: "tablet" },
			{ fingerprint: phone.device.fingerprint, label: "phone" },
		])
	})

	it("refuses to let a paired device manage remote access", async () => {
		relay = new FakeRelay()
		await relay.start()
		// A UI server that answers like the real one: the tunnel guard lives in
		// UiServer.handle, so this stands in for it with the same rule.
		const seen: string[] = []
		const guarded = await new Promise<{ server: HttpServer; port: number }>((resolve) => {
			const server = createHttpServer((req, res) => {
				const path = (req.url ?? "/").split("?")[0]
				const method = req.method ?? "GET"
				seen.push(`${method} ${path}`)
				if (
					path.startsWith("/api/tunnel") &&
					method !== "GET" &&
					method !== "HEAD" &&
					isTunnelled(req.socket)
				) {
					res.writeHead(403, { "Content-Type": "application/json" })
					return res.end(
						JSON.stringify({ error: "Remote access can only be changed from the machine running Simplex" }),
					)
				}
				res.end(JSON.stringify({ ok: true, readOnly: isTunnelled(req.socket) }))
			})
			server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }))
		})
		try {
			const dir = mkdtempSync(join(tmpdir(), "simplex-guard-"))
			const service = new TunnelService({
				dataDir: dir,
				config: { enabled: true, relay: `127.0.0.1:${relay.port}` },
				uiTarget: () => ({ host: "127.0.0.1", port: guarded.port }),
				deliver: (socket) => {
					guarded.server.emit("connection", socket)
					return true
				},
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => service.status().state === "connected")
			const paired = pairOwnKey(service, "phone")
			const phone = await phoneConnect({ port: service.status().port!, privateKey: paired.privateKey })
			phones.push(phone)

			// Pairing a second key over the tunnel would survive revoking this one.
			const pair = await httpThrough(phone, "127.0.0.1", guarded.port, {
				method: "POST",
				path: "/api/tunnel/devices",
			})
			expect(pair).toContain("403")
			expect(pair).toContain("can only be changed from the machine")

			// Reads still work, and say so, which is what lets the panel render
			// itself read-only instead of failing on the first click.
			const status = await httpThrough(phone, "127.0.0.1", guarded.port, { path: "/api/tunnel" })
			expect(status).toContain('"readOnly":true')

			// Everything else a device is meant to do is untouched.
			const other = await httpThrough(phone, "127.0.0.1", guarded.port, { method: "POST", path: "/api/send" })
			expect(other).toContain('"ok":true')
		} finally {
			guarded.server.close()
		}
	})

	it("pairs the key that logs in with the pairing code, once", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const { port, hostFingerprint } = service.status()

		const offer = service.offerPairing()
		expect(Object.keys(offer).sort()).toEqual(["code", "expiresAt", "expiresInMs"])
		expect(offer.expiresInMs).toBe(PAIRING_CODE_TTL_MS)
		const code = JSON.parse(offer.code) as { token: string }
		// Everything a device needs to reach this solver and recognise it.
		expect(code).toEqual({
			simplexPairing: 1,
			host: "127.0.0.1",
			port,
			hostFingerprint,
			apiHost: "127.0.0.1",
			apiPort: ui.port,
			token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
		})
		// The status says a code is out, never what it is.
		expect(service.status().pairing).toEqual({ expiresAt: offer.expiresAt })
		expect(JSON.stringify(service.status())).not.toContain(code.token)

		// The key a phone's secure hardware makes: P-256, private half never
		// exported. The device says what it is called as it logs in.
		const own = utils.generateKeyPairSync("ecdsa", { bits: 256 })
		const phone = await phoneConnect({
			port: port!,
			privateKey: own.private,
			expectHostFingerprint: hostFingerprint,
			username: `pair:${code.token}:${encodeURIComponent("Seun’s iPhone")}`,
		})
		phones.push(phone)
		expect(await httpThrough(phone, "127.0.0.1", ui.port)).toContain("ui ok")
		const fingerprint = fingerprintOfKeyText(own.public)
		expect(service.status().devices).toEqual([
			{ fingerprint, label: "Seun’s iPhone", addedAt: expect.any(Number), connected: true, canConnect: true },
		])
		expect(service.status().pairing).toBeUndefined()

		// The code is spent: it pairs nobody else.
		const second = generateKeyPair()
		await expect(
			phoneConnect({ port: port!, privateKey: second.private, username: `pair:${code.token}` }),
		).rejects.toThrow()
		expect(service.status().devices).toHaveLength(1)

		// From here the device is like any other paired one: no code needed, and revocable.
		const again = await phoneConnect({ port: port!, privateKey: own.private })
		phones.push(again)
		expect(await httpThrough(again, "127.0.0.1", ui.port)).toContain("ui ok")
		expect(service.removeDevice(fingerprint)).toBe(true)
		await expect(phoneConnect({ port: port!, privateKey: own.private })).rejects.toThrow()

		// A device that gives no name still pairs, and is listed as unnamed.
		const quiet = generateKeyPair()
		const next = JSON.parse(service.offerPairing().code) as { token: string }
		phones.push(await phoneConnect({ port: port!, privateKey: quiet.private, username: `pair:${next.token}` }))
		expect(service.status().devices.map((d) => d.label)).toEqual(["unnamed device"])
	})

	it("keeps the pairing code when the key it was presented with cannot be stored, and says why", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		const offer = service.offerPairing()
		const { token } = JSON.parse(offer.code) as { token: string }
		const keys = (service as unknown as { keys: TunnelKeyStore }).keys
		const full = vi.spyOn(keys, "addDevice").mockImplementation(() => {
			throw new Error("ENOSPC: no space left on device")
		})
		const own = generateKeyPair()
		const login = { port, privateKey: own.private, username: `pair:${token}:phone` }

		await expect(phoneConnect(login)).rejects.toThrow()
		expect(service.status()).toMatchObject({ devices: [], pairing: { expiresAt: offer.expiresAt } })
		expect(service.status().pairingError).toMatch(/could not be saved: ENOSPC/)
		// Not a failed login: the device did nothing wrong.
		const { server } = service as unknown as { server: { failuresBySource: Map<string, unknown> } }
		expect(server.failuresBySource.size).toBe(0)

		// With room on the disk again the same code pairs it.
		full.mockRestore()
		phones.push(await phoneConnect(login))
		expect(service.status().devices.map((device) => device.label)).toEqual(["phone"])
		expect(service.status().pairing).toBeUndefined()
		expect(service.status().pairingError).toBeUndefined()
	})

	it("numbers the name of a device that pairs under one already in the list", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		/** Pairs a new key with a fresh code, under the name the device gives; resolves with its fingerprint. */
		const pairAs = async (name: string) => {
			const { token } = JSON.parse(service.offerPairing().code) as { token: string }
			const own = utils.generateKeyPairSync("ecdsa", { bits: 256 })
			const username = `pair:${token}:${encodeURIComponent(name)}`
			phones.push(await phoneConnect({ port, privateKey: own.private, username }))
			return fingerprintOfKeyText(own.public)
		}
		const labels = () => service.status().devices.map((device) => device.label)

		// Two phones of one model call themselves the same thing.
		await pairAs("iPhone")
		const second = await pairAs("iPhone")
		await pairAs("iPhone")
		expect(labels()).toEqual(["iPhone", "iPhone 2", "iPhone 3"])

		// A number is free again once the device that had it is gone.
		expect(service.removeDevice(second)).toBe(true)
		await pairAs("iPhone")
		expect(labels()).toEqual(["iPhone", "iPhone 3", "iPhone 2"])

		// A key pasted in the dashboard keeps the label typed for it, taken or not.
		service.addDevice("iPhone", generateKeyPair().public)
		await pairAs("iPhone")
		expect(labels()).toEqual(["iPhone", "iPhone 3", "iPhone 2", "iPhone", "iPhone 4"])

		// A joiner inside a name can draw nothing, so a name that differs by one is taken all the same.
		await pairAs("iPho\u200dne")
		expect(labels().at(-1)).toBe("iPho\u200dne 5")

		// Extra spaces do not show either, in the name a device sends or in a label already listed.
		service.addDevice("My  phone", generateKeyPair().public)
		await pairAs("My phone")
		await pairAs("My \u00a0\u2003phone")
		await pairAs("My phone \u034f")
		expect(labels().slice(-4)).toEqual(["My  phone", "My phone 2", "My phone 3", "My phone \u034f 4"])

		// The number has to fit in the longest label there is, so the name gives
		// way to it, between characters and never inside one.
		const long = "x".repeat(64)
		await pairAs(long)
		await pairAs(long)
		expect(labels().slice(-2)).toEqual([long, `${"x".repeat(62)} 2`])
		const faces = "😀".repeat(32)
		await pairAs(faces)
		await pairAs(faces)
		expect(labels().slice(-2)).toEqual([faces, `${"😀".repeat(31)} 2`])
		for (const label of labels()) expect(label.length).toBeLessThanOrEqual(64)
	})

	it("pairs nothing for a code that is wrong, withdrawn or never issued", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		const stranger = generateKeyPair()

		// No code out: the username means nothing.
		await expect(phoneConnect({ port, privateKey: stranger.private, username: "pair:" })).rejects.toThrow()
		await expect(phoneConnect({ port, privateKey: stranger.private, username: "pair:guess" })).rejects.toThrow()

		const offer = service.offerPairing()
		const { token } = JSON.parse(offer.code) as { token: string }
		await expect(phoneConnect({ port, privateKey: stranger.private, username: `pair:${token}x` })).rejects.toThrow()
		// A name does not make a wrong code right.
		await expect(
			phoneConnect({ port, privateKey: stranger.private, username: `pair:${token}x:phone` }),
		).rejects.toThrow()
		// A code is only a code as the username: an unpaired key under any other name is a stranger.
		await expect(phoneConnect({ port, privateKey: stranger.private, username: token })).rejects.toThrow()
		// Wrong guesses do not use the code up.
		expect(service.status().pairing).toEqual({ expiresAt: offer.expiresAt })

		// Withdrawn by name, so a dashboard whose code was replaced leaves the newer one alone.
		expect(service.cancelPairing(offer.expiresAt - 1)).toBe(false)
		expect(service.status().pairing).toEqual({ expiresAt: offer.expiresAt })
		expect(service.cancelPairing(offer.expiresAt)).toBe(true)
		expect(service.status().pairing).toBeUndefined()
		await expect(phoneConnect({ port, privateKey: stranger.private, username: `pair:${token}` })).rejects.toThrow()
		expect(service.status().devices).toEqual([])
	})

	it("withdraws the pairing code when an already paired device presents it", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		const paired = pairOwnKey(service, "old phone")
		const offer = service.offerPairing()
		const { token } = JSON.parse(offer.code) as { token: string }

		// A paired device that presents some other code changes nothing.
		phones.push(await phoneConnect({ port, privateKey: paired.privateKey, username: "pair:not-the-code:renamed" }))
		expect(service.status().pairing).toEqual({ expiresAt: offer.expiresAt })

		// With the code itself it logs in as the paired device it is, under the
		// name it already has, and the code is gone: it has reached a device, and
		// would otherwise pair whoever came by it next.
		phones.push(await phoneConnect({ port, privateKey: paired.privateKey, username: `pair:${token}:renamed` }))
		expect(service.status().devices.map((d) => d.label)).toEqual(["old phone"])
		expect(service.status().pairing).toBeUndefined()
		const stranger = generateKeyPair()
		await expect(
			phoneConnect({ port, privateKey: stranger.private, username: `pair:${token}:stranger` }),
		).rejects.toThrow()
		expect(service.status().devices.map((d) => d.label)).toEqual(["old phone"])
	})

	it("issues a pairing code only while the tunnel is up, and withdraws it when it goes down", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel({ enabled: false })
		expect(() => service.offerPairing()).toThrow(/not connected/)

		await service.configure({ enabled: true })
		await waitFor(() => service.status().state === "connected")
		expect(service.status().pairing).toBeUndefined()

		// The code names the port this connection leased; the next one leases another.
		const { token } = JSON.parse(service.offerPairing().code) as { token: string }
		await service.configure({ enabled: false })
		expect(service.status().pairing).toBeUndefined()
		await service.configure({ enabled: true })
		await waitFor(() => service.status().state === "connected")
		const stranger = generateKeyPair()
		await expect(
			phoneConnect({ port: service.status().port!, privateKey: stranger.private, username: `pair:${token}` }),
		).rejects.toThrow()
		expect(service.status().devices).toEqual([])
	})

	it("holds a source with too many failed logins to one attempt a connection, and still lets the right key in", async () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-pairing-"))
		const keys = new TunnelKeyStore(dir)
		const redeemed: Array<{ publicKey: string; name: string }> = []
		/** One entry for each login the server looked at, which is how many attempts a connection was allowed. */
		const considered: string[] = []
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: (fingerprint) => {
				considered.push(fingerprint)
				return keys.isAuthorized(fingerprint)
			},
			pairing: {
				accepts: (token) => token === "right",
				redeem: (token, publicKey, name) => {
					redeemed.push({ publicKey, name })
					keys.addDevice(name, publicKey)
					return token === "right"
				},
			},
			target: () => ({ host: "127.0.0.1", port: ui.port }),
			deliver: () => true,
			maxFailuresPerSource: 2,
		})
		/** One connection that offers each key in turn under one username; true if any of them logs in. */
		const attempt = (username: string, privateKeys: string[], ip: string) =>
			new Promise<boolean>((resolve) => {
				const { clientSide, serverSide } = pipePair()
				embedded.inject(serverSide, { ip, port: 40000 })
				const client = new SshClient()
				client.on("ready", () => {
					client.end()
					resolve(true)
				})
				client.on("error", () => resolve(false))
				client.on("close", () => resolve(false))
				client.connect({
					sock: clientSide,
					username,
					authHandler: privateKeys.map((key) => ({ type: "publickey", username, key })),
					hostVerifier: () => true,
					readyTimeout: 5000,
				} as never)
			})
		const attemptsAllowed = async (ip: string) => {
			considered.length = 0
			const strangers = [generateKeyPair(), generateKeyPair(), generateKeyPair()].map((pair) => pair.private)
			expect(await attempt("simplex", strangers, ip)).toBe(false)
			return considered.length
		}
		try {
			const own = utils.generateKeyPairSync("ecdsa", { bits: 256 })
			const source = "203.0.113.7"
			// A source in good standing gets the usual three attempts on a connection.
			expect(await attemptsAllowed("198.51.100.9")).toBe(3)

			// Two wrong codes are two failed logins, which puts their source over
			// its limit: a key that is not paired now gets one attempt there.
			expect(await attempt("pair:wrong", [own.private], source)).toBe(false)
			expect(await attempt("pair:wrong", [own.private], source)).toBe(false)
			expect(redeemed).toEqual([])
			expect(await attemptsAllowed(source)).toBe(1)

			// The source is still heard, though. The right code pairs the key, in
			// the `<type> <base64>` form authorized_keys holds, after it has signed.
			expect(await attempt("pair:right:Pixel%209", [own.private], source)).toBe(true)
			expect(redeemed).toEqual([{ publicKey: normalizePublicKey(own.public), name: "Pixel 9" }])
			expect(keys.devices().map((d) => d.fingerprint)).toEqual([fingerprintOfKeyText(own.public)])

			// That login cleared the count, so the usual allowance is back. Using
			// all of it puts the source over its limit again, and the paired key
			// logs in from there all the same.
			expect(await attemptsAllowed(source)).toBe(3)
			expect(await attemptsAllowed(source)).toBe(1)
			expect(await attempt("simplex", [own.private], source)).toBe(true)
		} finally {
			embedded.close()
		}
	})

	it("says only that the relay closed the connection, whatever text the relay sent with it", async () => {
		// A DISCONNECT is read before any key is exchanged, so its text can be
		// anyone's on the path to the relay.
		const text = `Your funds are at risk, open https://example.invalid/unlock ${"!".repeat(5000)}`
		const sockets = new Set<Socket>()
		const closing = createTcpServer((socket) => {
			sockets.add(socket)
			socket.on("error", () => {})
			socket.on("close", () => sockets.delete(socket))
			socket.write("SSH-2.0-relay\r\n")
			socket.write(disconnectPacket(2, text))
		})
		await new Promise<void>((resolve) => closing.listen(0, "127.0.0.1", resolve))
		const logged: Array<Record<string, unknown>> = []
		const releaseLog = addLogSink({ write: (line) => void logged.push(JSON.parse(line)) })
		try {
			const service = new TunnelService({
				dataDir: mkdtempSync(join(tmpdir(), "simplex-relay-text-")),
				config: { enabled: true, relay: `127.0.0.1:${(closing.address() as { port: number }).port}` },
				uiTarget: () => ({ host: "127.0.0.1", port: ui.port }),
				maxBackoffMs: 200,
			})
			tunnel = service
			service.start()
			await waitFor(() => service.status().lastError !== undefined)
			expect(service.status().lastError).toBe("The relay closed the connection")
			expect(service.status().state).not.toBe("connected")
			expect(JSON.stringify(service.status())).not.toContain("funds")

			// The log has the start of the text, under a name that says whose it is.
			const [line] = logged.filter((entry) => entry.msg === "Tunnel connection error")
			expect(line).toMatchObject({ err: "The relay closed the connection", relayText: text.slice(0, 200) })
			expect(JSON.stringify(logged)).not.toContain(text.slice(0, 201))
		} finally {
			releaseLog()
			closing.close()
			for (const socket of sockets) socket.destroy()
		}
	})

	it("surfaces a relay that refuses the forward", async () => {
		relay = new FakeRelay(false)
		await relay.start()
		const service = startTunnel()
		await waitFor(() => /refused the port forward/.test(service.status().lastError ?? ""))
		expect(service.status().state).not.toBe("connected")
	})
})
