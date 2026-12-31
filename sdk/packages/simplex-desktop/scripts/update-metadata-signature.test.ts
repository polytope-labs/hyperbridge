import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
	UPDATE_METADATA_PUBLIC_KEYS,
	updateMetadataPublicKey,
	updateMetadataPublicKeys,
	verifyUpdateMetadata,
} from "../src/update-metadata-signature"
import {
	checkUpdateSigningKey,
	committedUpdatePublicKeys,
	generateUpdateSigningKey,
	signUpdateMetadata,
	verifyUpdateMetadataSignatures,
} from "./update-metadata-signature.mjs"

const TAG = "simplex-desktop-v1.2.3"
const METADATA = "version: 1.2.3\nfiles:\n  - url: Simplex-1.2.3-win-x64.exe\n    sha512: hash\n"

async function signedRelease() {
	const directory = await mkdtemp(join(tmpdir(), "simplex-update-signature-"))
	const keys = generateUpdateSigningKey()
	const spare = generateUpdateSigningKey()
	const env = { signingKey: keys.signingKey, publicKeys: [keys.publicKey, spare.publicKey] }
	await writeFile(join(directory, "latest.yml"), METADATA)
	await writeFile(join(directory, "latest-mac.yml"), METADATA)
	await writeFile(join(directory, "Simplex-1.2.3-win-x64.exe"), "installer")
	await signUpdateMetadata(directory, TAG, env)
	return { directory, keys, env }
}

describe("desktop update metadata signature", () => {
	it("signs every channel file with a signature the app accepts", async () => {
		const { directory, keys, env } = await signedRelease()
		expect((await readdir(directory)).sort()).toEqual([
			"Simplex-1.2.3-win-x64.exe",
			"latest-mac.yml",
			"latest-mac.yml.sig",
			"latest.yml",
			"latest.yml.sig",
		])
		await expect(verifyUpdateMetadataSignatures(directory, TAG, env)).resolves.toEqual([
			"latest-mac.yml",
			"latest.yml",
		])
		const publicKeys = updateMetadataPublicKeys([keys.publicKey])!
		const signature = await readFile(join(directory, "latest.yml.sig"), "utf8")
		expect(
			verifyUpdateMetadata({ publicKeys, tag: TAG, fileName: "latest.yml", metadata: METADATA, signature }),
		).toBe(true)
	})

	it("rejects metadata that was changed, moved to another release or channel, or signed by another key", async () => {
		const { directory, keys } = await signedRelease()
		const publicKeys = updateMetadataPublicKeys([keys.publicKey])!
		const signature = await readFile(join(directory, "latest.yml.sig"), "utf8")
		const accepted = { publicKeys, tag: TAG, fileName: "latest.yml", metadata: METADATA, signature }
		expect(verifyUpdateMetadata({ ...accepted, metadata: METADATA.replace("hash", "other") })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, tag: "simplex-desktop-v1.2.4" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, fileName: "beta.yml" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, signature: "" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, signature: "not a signature" })).toBe(false)
		const other = updateMetadataPublicKeys([generateUpdateSigningKey().publicKey])!
		expect(verifyUpdateMetadata({ ...accepted, publicKeys: other })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, publicKeys: [] })).toBe(false)
	})

	it("accepts a signature from any trusted key, so a release can hand over to a new key", async () => {
		const { directory, keys: retiring } = await signedRelease()
		const next = generateUpdateSigningKey()
		const handover = [retiring.publicKey, next.publicKey]
		// Installers built with only the retiring key accept this release, which carries both keys.
		await signUpdateMetadata(directory, TAG, { signingKey: retiring.signingKey, publicKeys: handover })
		const signature = await readFile(join(directory, "latest.yml.sig"), "utf8")
		const signed = { tag: TAG, fileName: "latest.yml", metadata: METADATA, signature }
		expect(verifyUpdateMetadata({ ...signed, publicKeys: updateMetadataPublicKeys([retiring.publicKey])! })).toBe(
			true,
		)
		expect(verifyUpdateMetadata({ ...signed, publicKeys: updateMetadataPublicKeys(handover)! })).toBe(true)
		expect(verifyUpdateMetadata({ ...signed, publicKeys: updateMetadataPublicKeys([next.publicKey])! })).toBe(false)

		// Installers of that release accept the next one, signed with the new key.
		await signUpdateMetadata(directory, TAG, { signingKey: next.signingKey, publicKeys: handover })
		await expect(verifyUpdateMetadataSignatures(directory, TAG, { publicKeys: handover })).resolves.toHaveLength(2)
		await expect(
			verifyUpdateMetadataSignatures(directory, TAG, { publicKeys: [retiring.publicKey] }),
		).rejects.toThrow(/is not signed/)
	})

	it("fails the release when a signature is missing or does not match", async () => {
		const { directory, env } = await signedRelease()
		await writeFile(join(directory, "latest.yml"), METADATA.replace("hash", "other"))
		await expect(verifyUpdateMetadataSignatures(directory, TAG, env)).rejects.toThrow(/latest\.yml is not signed/)
		await writeFile(join(directory, "beta.yml"), METADATA)
		await expect(verifyUpdateMetadataSignatures(directory, TAG, env)).rejects.toThrow(/beta\.yml has no signature/)
	})

	it("refuses to sign with a key the installers do not embed, or for a tag that is not a desktop release", async () => {
		const { directory, env } = await signedRelease()
		const other = generateUpdateSigningKey()
		await expect(signUpdateMetadata(directory, TAG, { ...env, publicKeys: [other.publicKey] })).rejects.toThrow(
			/not the pair/,
		)
		await expect(signUpdateMetadata(directory, TAG, { ...env, publicKeys: [] })).rejects.toThrow(/at least one key/)
	})

	it("refuses to sign a release whose installers would trust no spare key", async () => {
		const { directory, keys, env } = await signedRelease()
		await expect(signUpdateMetadata(directory, TAG, { ...env, publicKeys: [keys.publicKey] })).rejects.toThrow(
			/must hold a spare key/,
		)
		// The same key twice is still one key.
		await expect(
			signUpdateMetadata(directory, TAG, { ...env, publicKeys: [keys.publicKey, keys.publicKey] }),
		).rejects.toThrow(/must hold a spare key/)
		// A test key is never the pair of the key the installers are built with.
		await expect(signUpdateMetadata(directory, TAG, { signingKey: env.signingKey })).rejects.toThrow(/not the pair/)
		await expect(signUpdateMetadata(directory, TAG, { ...env, signingKey: "" })).rejects.toThrow(
			/SIMPLEX_UPDATE_SIGNING_KEY/,
		)
		await expect(signUpdateMetadata(directory, "simplex-v1.2.3", env)).rejects.toThrow(/Not a Simplex desktop/)
	})

	it("checks a signing key against the trusted keys without signing a release", () => {
		const keys = generateUpdateSigningKey()
		const other = generateUpdateSigningKey()
		expect(() =>
			checkUpdateSigningKey({ signingKey: keys.signingKey, publicKeys: [other.publicKey, keys.publicKey] }),
		).not.toThrow()
		expect(() => checkUpdateSigningKey({ signingKey: keys.signingKey, publicKeys: [other.publicKey] })).toThrow(
			/not the pair/,
		)
		expect(() => checkUpdateSigningKey({ signingKey: keys.signingKey, publicKeys: [keys.publicKey] })).toThrow(
			/must hold a spare key/,
		)
		expect(() => checkUpdateSigningKey({ signingKey: keys.signingKey })).toThrow(/not the pair/)
		expect(() => checkUpdateSigningKey({ signingKey: "", publicKeys: [keys.publicKey] })).toThrow(
			/SIMPLEX_UPDATE_SIGNING_KEY/,
		)
	})

	it("builds the app and signs releases with the same valid Ed25519 keys", () => {
		expect(committedUpdatePublicKeys()).toEqual(UPDATE_METADATA_PUBLIC_KEYS)
		expect(new Set(UPDATE_METADATA_PUBLIC_KEYS).size).toBe(UPDATE_METADATA_PUBLIC_KEYS.length)
		expect(updateMetadataPublicKeys(UPDATE_METADATA_PUBLIC_KEYS)?.map((key) => key.asymmetricKeyType)).toEqual(
			UPDATE_METADATA_PUBLIC_KEYS.map(() => "ed25519"),
		)
		expect(updateMetadataPublicKey("not a key")).toBeUndefined()
		expect(updateMetadataPublicKey(undefined)).toBeUndefined()
	})

	it("treats a list with an unusable key, or with none, as unusable", () => {
		const { publicKey } = generateUpdateSigningKey()
		expect(updateMetadataPublicKeys([publicKey])).toHaveLength(1)
		expect(updateMetadataPublicKeys([publicKey, "not a key"])).toBeUndefined()
		expect(updateMetadataPublicKeys([])).toBeUndefined()
		expect(updateMetadataPublicKeys(publicKey)).toBeUndefined()
	})
})
