import { createHmac, randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

/** The route of a request, without the nonce a health probe adds. */
export function routeOf(url: string | undefined): string {
	return (url ?? "/").split("?")[0]
}

/** The nonce a `/health` request carries, when it is one the solver answers. */
export function nonceOf(url: string | undefined): string | undefined {
	const nonce = new URL(url ?? "/", "http://solver").searchParams.get("nonce")
	return nonce && /^[A-Za-z0-9_-]{16,128}$/.test(nonce) ? nonce : undefined
}

/**
 * The solver's half of the socket proof. Writes a secret to the data directory, as the solver does
 * before it listens, and returns what a `/health` answer adds for the request it is given.
 */
export function socketProver(dataDir: string): (url: string | undefined) => { proof?: string } {
	const key = randomBytes(32)
	writeFileSync(join(dataDir, "ui-socket.key"), `${key.toString("hex")}\n`, { mode: 0o600 })
	return (url) => {
		const nonce = nonceOf(url)
		if (!nonce) return {}
		return { proof: createHmac("sha256", key).update(`simplex-ui-socket-proof:${nonce}`).digest("hex") }
	}
}
