import { createPublicKey, type KeyObject, verify } from "node:crypto"
import releaseKeys from "./update-metadata-key.json"

/** Must match `scripts/update-metadata-signature.mjs`, which signs what this verifies. */
const SIGNATURE_CONTEXT = "simplex-desktop-update-metadata-v1"
const ED25519_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/

/**
 * The release keys every build trusts, each as base64 DER SubjectPublicKeyInfo. The private half of
 * any one of them can sign the channel files of a release. Installed apps keep the list they were
 * built with, so a release reaches them only when it is signed with a key already on their list.
 */
export const UPDATE_METADATA_PUBLIC_KEYS: readonly string[] = releaseKeys.publicKeys

/** Parses one release key: a base64 DER SubjectPublicKeyInfo holding an Ed25519 public key. */
export function updateMetadataPublicKey(encoded: unknown): KeyObject | undefined {
	if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined
	try {
		const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" })
		return key.asymmetricKeyType === "ed25519" ? key : undefined
	} catch {
		return undefined
	}
}

/** Parses the list of trusted release keys. One unusable entry makes the whole list unusable. */
export function updateMetadataPublicKeys(encoded: unknown): KeyObject[] | undefined {
	if (!Array.isArray(encoded) || encoded.length === 0) return undefined
	const keys: KeyObject[] = []
	for (const entry of encoded) {
		const key = updateMetadataPublicKey(entry)
		if (!key) return undefined
		keys.push(key)
	}
	return keys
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

/** True when any one of the trusted keys made the signature. */
export function verifyUpdateMetadata(options: {
	publicKeys: readonly KeyObject[]
	tag: string
	fileName: string
	metadata: string
	/** The contents of the `.sig` release asset: a base64 Ed25519 signature. */
	signature: string
}): boolean {
	const signature = options.signature.trim()
	if (!ED25519_SIGNATURE.test(signature)) return false
	const message = signedUpdateMetadataMessage(options.tag, options.fileName, options.metadata)
	const bytes = Buffer.from(signature, "base64")
	return options.publicKeys.some((publicKey) => {
		try {
			return verify(null, message, publicKey, bytes)
		} catch {
			return false
		}
	})
}
