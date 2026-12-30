import { createPublicKey, type KeyObject, verify } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/** Must match `scripts/update-metadata-signature.mjs`, which signs what this verifies. */
const SIGNATURE_CONTEXT = "simplex-desktop-update-metadata-v1"
const ED25519_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/

/** Parses the release key: a base64 DER SubjectPublicKeyInfo holding an Ed25519 public key. */
export function updateMetadataPublicKey(encoded: unknown): KeyObject | undefined {
	if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined
	try {
		const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" })
		return key.asymmetricKeyType === "ed25519" ? key : undefined
	} catch {
		return undefined
	}
}

/** The release key the build wrote into the app's `package.json`, if it is a valid one. */
export function updateMetadataPublicKeyFromAppPackage(appPath: string): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(join(appPath, "package.json"), "utf8")) as {
			simplexUpdatePublicKey?: unknown
		}
		const encoded = manifest.simplexUpdatePublicKey
		return typeof encoded === "string" && updateMetadataPublicKey(encoded) ? encoded : undefined
	} catch {
		return undefined
	}
}

/**
 * The signed bytes name the release tag and the channel file, so a signature cannot be moved to
 * another release or another channel.
 */
export function signedUpdateMetadataMessage(tag: string, fileName: string, metadata: string): Buffer {
	return Buffer.concat([
		Buffer.from(`${SIGNATURE_CONTEXT}\n${tag}\n${fileName}\n`, "utf8"),
		Buffer.from(metadata, "utf8"),
	])
}

export function verifyUpdateMetadata(options: {
	publicKey: KeyObject
	tag: string
	fileName: string
	metadata: string
	/** The contents of the `.sig` release asset: a base64 Ed25519 signature. */
	signature: string
}): boolean {
	const signature = options.signature.trim()
	if (!ED25519_SIGNATURE.test(signature)) return false
	try {
		return verify(
			null,
			signedUpdateMetadataMessage(options.tag, options.fileName, options.metadata),
			options.publicKey,
			Buffer.from(signature, "base64"),
		)
	} catch {
		return false
	}
}
