import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** Must match `src/update-metadata-signature.ts`, which verifies what this signs. */
const SIGNATURE_CONTEXT = "simplex-desktop-update-metadata-v1"
/** Signed by `check-key`. It is not the start of any channel file's signed bytes. */
const KEY_CHECK_MESSAGE = Buffer.from("simplex-desktop-update-signing-key-check\n", "utf8")
const TAG = /^simplex-desktop-v\d+\.\d+\.\d+(?:-beta\.\d+)?$/
const PUBLIC_KEY_FILE = fileURLToPath(new URL("../src/update-metadata-key.json", import.meta.url))

function decodeKey(encoded, name) {
	if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded.trim())) {
		throw new Error(`${name} must be a base64 DER Ed25519 key`)
	}
	return Buffer.from(encoded.trim(), "base64")
}

/** The release keys every installer is built to trust, read from the file the app bundles. */
export function committedUpdatePublicKeys() {
	return JSON.parse(readFileSync(PUBLIC_KEY_FILE, "utf8")).publicKeys
}

function parseUpdatePublicKeys(encoded) {
	if (!Array.isArray(encoded) || encoded.length === 0) {
		throw new Error("The release public keys must be a list of at least one key")
	}
	return encoded.map(parseUpdatePublicKey)
}

function parseUpdatePublicKey(encoded) {
	const name = "A release public key"
	let key
	try {
		key = createPublicKey({ key: decodeKey(encoded, name), format: "der", type: "spki" })
	} catch {
		throw new Error(`${name} must be a base64 DER Ed25519 key`)
	}
	if (key.asymmetricKeyType !== "ed25519") throw new Error(`${name} must be an Ed25519 key`)
	return key
}

function parseUpdateSigningKey(encoded) {
	const name = "SIMPLEX_UPDATE_SIGNING_KEY"
	let key
	try {
		key = createPrivateKey({ key: decodeKey(encoded, name), format: "der", type: "pkcs8" })
	} catch {
		throw new Error(`${name} must be a base64 DER Ed25519 key`)
	}
	if (key.asymmetricKeyType !== "ed25519") throw new Error(`${name} must be an Ed25519 key`)
	return key
}

/** A new release key pair, both halves as base64 DER: PKCS#8 for the secret, SPKI for the repository. */
export function generateUpdateSigningKey() {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519")
	return {
		signingKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
		publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
	}
}

export function signedUpdateMetadataMessage(tag, fileName, metadata) {
	return Buffer.concat([Buffer.from(`${SIGNATURE_CONTEXT}\n${tag}\n${fileName}\n`, "utf8"), metadata])
}

async function metadataFiles(directory) {
	const names = (await readdir(directory)).filter((name) => name.endsWith(".yml")).sort()
	if (names.length === 0) throw new Error(`No updater metadata was found in ${directory}`)
	return names
}

function assertTag(tag) {
	if (!TAG.test(tag ?? "")) throw new Error(`Not a Simplex desktop release tag: ${tag}`)
}

/**
 * The signing key, which must be the pair of one of the trusted public keys. A key that is not would
 * sign a release that no installer accepts.
 *
 * Installers of earlier releases trust the list they were built with, so a release that changes the
 * list is signed with a key that is on both the old list and the new one.
 *
 * The list must also hold a second, different key. Installers built with a single key cannot be
 * moved to another one if that key is lost or stolen, so no release is signed without a spare.
 */
function trustedSigningKey(signingKey, publicKeys) {
	const privateKey = parseUpdateSigningKey(signingKey)
	const own = createPublicKey(privateKey).export({ format: "der", type: "spki" })
	const trusted = parseUpdatePublicKeys(publicKeys).map((key) => key.export({ format: "der", type: "spki" }))
	if (!trusted.some((key) => key.equals(own))) {
		throw new Error("SIMPLEX_UPDATE_SIGNING_KEY is not the pair of a trusted release public key")
	}
	if (!trusted.some((key) => !key.equals(own))) {
		throw new Error("The release public keys must hold a spare key beside the one that signs releases")
	}
	return privateKey
}

/**
 * Fails unless the signing key is the pair of a trusted public key, the list holds a spare beside
 * it, and the key makes a signature its public half accepts.
 */
export function checkUpdateSigningKey({
	signingKey = process.env.SIMPLEX_UPDATE_SIGNING_KEY,
	publicKeys = committedUpdatePublicKeys(),
} = {}) {
	const privateKey = trustedSigningKey(signingKey, publicKeys)
	if (!verify(null, KEY_CHECK_MESSAGE, createPublicKey(privateKey), sign(null, KEY_CHECK_MESSAGE, privateKey))) {
		throw new Error("SIMPLEX_UPDATE_SIGNING_KEY did not make a valid signature")
	}
}

/**
 * Writes `<name>.yml.sig` beside every channel file, signed with a key the installers trust. Fails
 * when the installers trust no spare key beside it.
 */
export async function signUpdateMetadata(
	directory,
	tag,
	{ signingKey = process.env.SIMPLEX_UPDATE_SIGNING_KEY, publicKeys = committedUpdatePublicKeys() } = {},
) {
	assertTag(tag)
	const privateKey = trustedSigningKey(signingKey, publicKeys)
	const signed = []
	for (const name of await metadataFiles(directory)) {
		const message = signedUpdateMetadataMessage(tag, name, await readFile(join(directory, name)))
		await writeFile(join(directory, `${name}.sig`), `${sign(null, message, privateKey).toString("base64")}\n`)
		signed.push(`${name}.sig`)
	}
	return signed
}

/** Fails unless every channel file has a signature that a trusted release key accepts for this tag. */
export async function verifyUpdateMetadataSignatures(
	directory,
	tag,
	{ publicKeys = committedUpdatePublicKeys() } = {},
) {
	assertTag(tag)
	const keys = parseUpdatePublicKeys(publicKeys)
	const names = await metadataFiles(directory)
	for (const name of names) {
		let signature
		try {
			signature = (await readFile(join(directory, `${name}.sig`), "utf8")).trim()
		} catch {
			throw new Error(`${name} has no signature`)
		}
		const message = signedUpdateMetadataMessage(tag, name, await readFile(join(directory, name)))
		const bytes = Buffer.from(signature, "base64")
		if (!/^[A-Za-z0-9+/]{86}==$/.test(signature) || !keys.some((key) => verify(null, message, key, bytes))) {
			throw new Error(`${name} is not signed by the Simplex release key for ${tag}`)
		}
	}
	return names
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [command, first, second] = process.argv.slice(2)
	if (command === "generate" && first) {
		const { signingKey, publicKey } = generateUpdateSigningKey()
		// The signing key goes to a file the caller names, never to the terminal or a log.
		await writeFile(resolve(first), `${signingKey}\n`, { mode: 0o600, flag: "wx" })
		process.stdout.write(
			`Public key, for the "publicKeys" list in src/update-metadata-key.json: ${publicKey}\nSigning key: written to ${resolve(first)}\n`,
		)
	} else if (command === "sign" && first && second) {
		const signed = await signUpdateMetadata(resolve(first), second)
		await verifyUpdateMetadataSignatures(resolve(first), second)
		process.stdout.write(`Signed ${signed.join(", ")} for ${second}\n`)
	} else if (command === "verify" && first && second) {
		const verified = await verifyUpdateMetadataSignatures(resolve(first), second)
		process.stdout.write(`Verified signatures of ${verified.join(", ")} for ${second}\n`)
	} else if (command === "check-key" && !first) {
		checkUpdateSigningKey()
		process.stdout.write("SIMPLEX_UPDATE_SIGNING_KEY is the pair of a trusted release public key\n")
	} else {
		throw new Error(
			"Usage: update-metadata-signature.mjs generate <signing-key-file> | sign <directory> <tag> | verify <directory> <tag> | check-key",
		)
	}
}
