import { describe, it, expect, afterEach, beforeAll, vi } from "vitest"
import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import { createServer as createTcpServer, type Server as TcpServer } from "node:net"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { Duplex, PassThrough } from "node:stream"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ssh2, {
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
import { EmbeddedSshServer } from "@/services/tunnel/EmbeddedSshServer"
import { isTunnelled } from "@/services/server/http-util"
import {
	TunnelKeyStore,
	fingerprintOf,
	fingerprintOfKeyText,
	generateKeyPair,
	normalizePublicKey,
} from "@/services/tunnel/keys"
import { PAIRING_CODE_TTL_MS, PairingCodes, pairingLoginOf } from "@/services/tunnel/pairing"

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

	constructor(private readonly acceptForward = true) {
		this.server = new SshServer({ hostKeys: [this.hostKey.private] }, (conn) => this.onConnection(conn))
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
		conn.on("authentication", (ctx) => (ctx.method === "publickey" ? ctx.accept() : ctx.reject(["publickey"])))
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

/** Hands a stream to the service's embedded server, as the relay client does. */
function injectInto(service: TunnelService, stream: Duplex, origin: { ip: string; port: number }): void {
	;(service as unknown as { server: EmbeddedSshServer }).server.inject(stream, origin)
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
		// The hosted relay's pin used to be keyed on the exact default string, so
		// writing it without the port — which the config explicitly allows —
		// skipped the shipped pin and trusted whatever answered first.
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
		const rsa = utils.generateKeyPairSync("rsa", { bits: 2048 })
		expect(store.addDevice("rsa", rsa.public).publicKey).toMatch(/^ssh-rsa /)
		// Pairing writes the list of public keys and nothing else: no key file
		// for a device ever appears beside it.
		expect(readdirSync(join(dir, "tunnel"))).toEqual(["authorized_keys"])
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
		for (const unreadable of ["", "%20", "%0A", "%E2%80", "%zz"]) {
			expect(pairingLoginOf(`pair:abc:${unreadable}`), unreadable).toEqual({
				token: "abc",
				name: "unnamed device",
			})
		}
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

	function startTunnel(overrides: { enabled?: boolean; relayHostKey?: string; relay?: string } = {}): TunnelService {
		const dir = mkdtempSync(join(tmpdir(), "simplex-tunnel-"))
		tunnel = new TunnelService({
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

	it("counts a password attempt as a failed login but not the client's method probe", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!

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
		const paired = pairOwnKey(service, "phone")
		const phone = await phoneConnect({ port, privateKey: paired.privateKey })
		phones.push(phone)
		expect(await httpThrough(phone, "127.0.0.1", ui.port)).toContain("ui ok")
	})

	it("tells the device to forward to the address the UI is actually bound to", async () => {
		relay = new FakeRelay()
		await relay.start()
		// A UI on a specific non-loopback address: isTarget accepts only that
		// address, so a forward naming 127.0.0.1 is refused. The panel used to
		// advertise 127.0.0.1 regardless, which broke every such bind.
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
		// conn.end() closes our write side only; a peer whose stream ignores end()
		// used to keep the session, its protocol state and its slot in the
		// connection count alive for as long as it liked.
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
		// nothing. This is the regression test for the bypass where it did: ssh2's
		// key.verify() returns an Error (not false) on a critical failure, so a
		// loose `!key.verify(...)` accepted it. An attacker who knows a paired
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
		// produced over the wire against the pinned version — it is asserted
		// directly because that invariant is the only thing that made the old `||`
		// safe. ctx.accept() is not neutral: PKAuthContext.accept() sends PK_OK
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

	it("refuses a client that will only do an expensive key exchange", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const paired = pairOwnKey(service, "phone")
		// group18 is an 8192-bit modulus: ~107ms of synchronous CPU per handshake
		// on the loop that fills orders, chosen by the client. It is no longer
		// offered, so a client that insists on it cannot connect at all.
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

	it("drops a configured host key pin when the relay changes", async () => {
		relay = new FakeRelay()
		await relay.start()
		const other = new FakeRelay()
		await other.start()
		try {
			// A pin set for one relay applied to every relay, so moving to another
			// one failed the check forever — with an error telling the operator to
			// delete a file that path never reads.
			const service = startTunnel({ relayHostKey: relay.hostFingerprint })
			await waitFor(() => service.status().state === "connected")
			await service.configure({ relay: `127.0.0.1:${other.port}` })
			await waitFor(() => service.status().state === "connected")
			expect(service.status().relayFingerprint).toBe(other.hostFingerprint)
		} finally {
			other.stop()
		}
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
		expect(Object.keys(offer).sort()).toEqual(["code", "expiresAt"])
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
			{ fingerprint, label: "Seun’s iPhone", addedAt: expect.any(Number), connected: true },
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

		service.cancelPairing()
		expect(service.status().pairing).toBeUndefined()
		await expect(phoneConnect({ port, privateKey: stranger.private, username: `pair:${token}` })).rejects.toThrow()
		expect(service.status().devices).toEqual([])
	})

	it("leaves the pairing code alone when an already paired device presents it", async () => {
		relay = new FakeRelay()
		await relay.start()
		const service = startTunnel()
		await waitFor(() => service.status().state === "connected")
		const port = service.status().port!
		const paired = pairOwnKey(service, "old phone")
		const offer = service.offerPairing()
		const { token } = JSON.parse(offer.code) as { token: string }

		const phone = await phoneConnect({ port, privateKey: paired.privateKey, username: `pair:${token}:renamed` })
		phones.push(phone)
		expect(service.status().devices.map((d) => d.label)).toEqual(["old phone"])
		expect(service.status().pairing).toEqual({ expiresAt: offer.expiresAt })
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

	it("counts a wrong pairing code as a failed login, and pairs only a key that signs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "simplex-pairing-"))
		const keys = new TunnelKeyStore(dir)
		const redeemed: Array<{ publicKey: string; name: string }> = []
		const embedded = new EmbeddedSshServer({
			hostKey: keys.hostKey().privateKey,
			isAuthorized: (fingerprint) => keys.isAuthorized(fingerprint),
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
		const attempt = (username: string, privateKey: string, ip: string) =>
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
					privateKey,
					hostVerifier: () => true,
					readyTimeout: 5000,
				} as never)
			})
		try {
			const own = utils.generateKeyPairSync("ecdsa", { bits: 256 })
			// Two wrong codes from one address use up its allowance: the third
			// connection from there is refused before it can try the right one.
			expect(await attempt("pair:wrong", own.private, "203.0.113.7")).toBe(false)
			expect(await attempt("pair:wrong", own.private, "203.0.113.7")).toBe(false)
			expect(await attempt("pair:right", own.private, "203.0.113.7")).toBe(false)
			expect(redeemed).toEqual([])

			// From an address in good standing the right code pairs the key, in the
			// `<type> <base64>` form authorized_keys holds, after it has signed.
			expect(await attempt("pair:right:Pixel%209", own.private, "198.51.100.9")).toBe(true)
			expect(redeemed).toEqual([{ publicKey: normalizePublicKey(own.public), name: "Pixel 9" }])
			expect(keys.devices().map((d) => d.fingerprint)).toEqual([fingerprintOfKeyText(own.public)])
		} finally {
			embedded.close()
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
