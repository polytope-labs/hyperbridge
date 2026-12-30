import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** Must match `src/update-metadata-signature.ts`, which verifies what this signs. */
const SIGNATURE_CONTEXT = "simplex-desktop-update-metadata-v1"
const TAG = /^simplex-desktop-v\d+\.\d+\.\d+(?:-beta\.\d+)?$/

function decodeKey(encoded, name) {
	if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded.trim())) {
		throw new Error(`${name} must be a base64 DER Ed25519 key`)
	}
	return Buffer.from(encoded.trim(), "base64")
}

export function parseUpdatePublicKey(encoded) {
	let key
	try {
		key = createPublicKey({ key: decodeKey(encoded, "SIMPLEX_UPDATE_PUBLIC_KEY"), format: "der", type: "spki" })
	} catch {
		throw new Error("SIMPLEX_UPDATE_PUBLIC_KEY must be a base64 DER Ed25519 key")
	}
	if (key.asymmetricKeyType !== "ed25519") throw new Error("SIMPLEX_UPDATE_PUBLIC_KEY must be an Ed25519 key")
	return key
}

function parseUpdateSigningKey(encoded) {
	let key
	try {
		key = createPrivateKey({ key: decodeKey(encoded, "SIMPLEX_UPDATE_SIGNING_KEY"), format: "der", type: "pkcs8" })
	} catch {
		throw new Error("SIMPLEX_UPDATE_SIGNING_KEY must be a base64 DER Ed25519 key")
	}
	if (key.asymmetricKeyType !== "ed25519") throw new Error("SIMPLEX_UPDATE_SIGNING_KEY must be an Ed25519 key")
	return key
}

/** A new release key pair, both halves as base64 DER: PKCS#8 for the secret, SPKI for the variable. */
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
 * Writes `<name>.yml.sig` beside every channel file. The signing key must be the pair of the public
 * key the installers of this release embed, or their updater would reject the release.
 */
export async function signUpdateMetadata(directory, tag, env = process.env) {
	assertTag(tag)
	const signingKey = parseUpdateSigningKey(env.SIMPLEX_UPDATE_SIGNING_KEY)
	const publicKey = parseUpdatePublicKey(env.SIMPLEX_UPDATE_PUBLIC_KEY)
	const derived = createPublicKey(signingKey).export({ format: "der", type: "spki" })
	if (!derived.equals(publicKey.export({ format: "der", type: "spki" }))) {
		throw new Error("SIMPLEX_UPDATE_SIGNING_KEY is not the pair of SIMPLEX_UPDATE_PUBLIC_KEY")
	}
	const signed = []
	for (const name of await metadataFiles(directory)) {
		const message = signedUpdateMetadataMessage(tag, name, await readFile(join(directory, name)))
		await writeFile(join(directory, `${name}.sig`), `${sign(null, message, signingKey).toString("base64")}\n`)
		signed.push(`${name}.sig`)
	}
	return signed
}

/** Fails unless every channel file has a signature the embedded public key accepts for this tag. */
export async function verifyUpdateMetadataSignatures(directory, tag, env = process.env) {
	assertTag(tag)
	const publicKey = parseUpdatePublicKey(env.SIMPLEX_UPDATE_PUBLIC_KEY)
	const names = await metadataFiles(directory)
	for (const name of names) {
		let signature
		try {
			signature = (await readFile(join(directory, `${name}.sig`), "utf8")).trim()
		} catch {
			throw new Error(`${name} has no signature`)
		}
		const message = signedUpdateMetadataMessage(tag, name, await readFile(join(directory, name)))
		if (
			!/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
			!verify(null, message, publicKey, Buffer.from(signature, "base64"))
		) {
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
			`SIMPLEX_UPDATE_PUBLIC_KEY=${publicKey}\nSIMPLEX_UPDATE_SIGNING_KEY written to ${resolve(first)}\n`,
		)
	} else if (command === "sign" && first && second) {
		const signed = await signUpdateMetadata(resolve(first), second)
		await verifyUpdateMetadataSignatures(resolve(first), second)
		process.stdout.write(`Signed ${signed.join(", ")} for ${second}\n`)
	} else if (command === "verify" && first && second) {
		const verified = await verifyUpdateMetadataSignatures(resolve(first), second)
		process.stdout.write(`Verified signatures of ${verified.join(", ")} for ${second}\n`)
	} else {
		throw new Error(
			"Usage: update-metadata-signature.mjs generate <signing-key-file> | sign <directory> <tag> | verify <directory> <tag>",
		)
	}
}
