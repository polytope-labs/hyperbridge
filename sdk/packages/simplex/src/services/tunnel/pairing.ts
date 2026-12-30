import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { DEVICE_LABEL_MAX, UNNAMED_DEVICE } from "./keys"

/** How long a pairing code can be redeemed. Long enough to open an app and point it at the screen. */
export const PAIRING_CODE_TTL_MS = 5 * 60_000

/**
 * The SSH username a device redeems a pairing code under: `pair:<token>`, or
 * `pair:<token>:<name>` when it says what it is called, the name
 * percent-encoded.
 *
 * The username is part of what a public-key login signs, together with the
 * session it is signed for, so the token and the name are bound to the key
 * that presents them and to that one connection. It travels after key
 * exchange, encrypted to a host key the device has already checked against the
 * code.
 */
const PAIRING_USERNAME_PREFIX = "pair:"

/** The pairing code a login is presenting as its username, if it is presenting one, and the device's name. */
export function pairingLoginOf(username: string): { token: string; name: string } | undefined {
	if (!username.startsWith(PAIRING_USERNAME_PREFIX)) return undefined
	const rest = username.slice(PAIRING_USERNAME_PREFIX.length)
	const split = rest.indexOf(":")
	if (split < 0) return { token: rest, name: UNNAMED_DEVICE }
	return { token: rest.slice(0, split), name: deviceNameFrom(rest.slice(split + 1)) }
}

/**
 * The name a device gave for itself, as it is listed. Whatever it sent is shown
 * in the dashboard and written to the log, so characters that draw nothing or
 * reorder the text go, and a run of whitespace or control characters becomes one
 * space, as a browser draws it: otherwise one device could be listed under what
 * reads as another's name. The zero width joiner stays, because an emoji made of
 * several and the letters of some scripts are drawn with it: `labelAsRead` is how
 * a name that differs from another's only by joiners is still found to be taken.
 * The name is cut to the length a label typed in the dashboard may be. A name
 * that cannot be read is no name, never a refusal: the code decides who pairs.
 */
function deviceNameFrom(encoded: string): string {
	let decoded: string
	try {
		decoded = decodeURIComponent(encoded)
	} catch {
		return UNNAMED_DEVICE
	}
	let name = ""
	const visible = decoded.replace(/(?!\u200d)\p{Cf}/gu, "").replace(/[\s\p{Cc}]+/gu, " ")
	for (const char of visible) {
		// Neither end is a space, or a joiner with nothing to join.
		if (name === "" && /[\s\u200d]/u.test(char)) continue
		if (name.length + char.length > DEVICE_LABEL_MAX) break
		name += char
	}
	return name.replace(/[\s\u200d]+$/u, "") || UNNAMED_DEVICE
}

/**
 * A device's label without what does not show in it: the characters that draw
 * nothing, and all but one space of a run. Two labels that read the same come
 * out equal.
 */
export function labelAsRead(label: string): string {
	// Spaces second: taking out what stood between two of them leaves a run.
	return label
		.replace(/\p{Default_Ignorable_Code_Point}/gu, "")
		.replace(/\s+/gu, " ")
		.trim()
}

/** Where a device reaches this solver and how it recognises it. */
export interface PairingTarget {
	/** The relay's host name. */
	host: string
	/** The public port the relay leased. */
	port: number
	/** `SHA256:…` of the embedded SSH server's host key, which the device pins before it sends the token. */
	hostFingerprint: string
	/** Where the device forwards to: the UI bind, the only destination it may open. */
	apiHost: string
	apiPort: number
}

/**
 * The text a pairing code's QR carries: everything a device needs to reach
 * this solver, check that it has, and pair its own key. `simplexPairing` is
 * the format's version, and what tells this code from any other QR.
 */
export function encodePairingCode(target: PairingTarget, token: string): string {
	return JSON.stringify({ simplexPairing: 1, ...target, token })
}

function digest(token: string): Buffer {
	return createHash("sha256").update(token).digest()
}

/**
 * The one pairing code that may be outstanding.
 *
 * A code pairs whichever key redeems it first, so it is kept as narrow as it
 * can be: one at a time, spent on first use, gone after five minutes, and held
 * only in memory, as a hash. Nothing on disk pairs a device, and a restart
 * withdraws the code.
 */
export class PairingCodes {
	private pending?: { digest: Buffer; expiresAt: number }

	constructor(private readonly now: () => number = Date.now) {}

	/** Issues a code, replacing any issued before it. */
	issue(): { token: string; expiresAt: number } {
		// 256 bits: guessing is not a way in, whatever the login rate limit is.
		const token = randomBytes(32).toString("base64url")
		const expiresAt = this.now() + PAIRING_CODE_TTL_MS
		this.pending = { digest: digest(token), expiresAt }
		return { token, expiresAt }
	}

	/** When the outstanding code lapses, without the code itself. */
	outstanding(): { expiresAt: number } | undefined {
		const live = this.live()
		return live && { expiresAt: live.expiresAt }
	}

	/** Whether `token` is the outstanding code. Does not spend it. */
	accepts(token: string): boolean {
		const live = this.live()
		return live !== undefined && timingSafeEqual(digest(token), live.digest)
	}

	/** Spends the outstanding code. False when `token` is not it. */
	redeem(token: string): boolean {
		if (!this.accepts(token)) return false
		this.pending = undefined
		return true
	}

	/** The code as issued, dropped once it has lapsed. */
	private live(): { digest: Buffer; expiresAt: number } | undefined {
		if (this.pending && this.now() >= this.pending.expiresAt) this.pending = undefined
		return this.pending
	}

	/** Withdraws the outstanding code, if there is one. */
	cancel(): void {
		this.pending = undefined
	}

	/** Withdraws the code that lapses at `expiresAt`. False, leaving any other standing, when it is not out. */
	withdraw(expiresAt: number): boolean {
		if (this.live()?.expiresAt !== expiresAt) return false
		this.pending = undefined
		return true
	}
}
