import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
	UPDATE_METADATA_PUBLIC_KEY,
	updateMetadataPublicKey,
	verifyUpdateMetadata,
} from "../src/update-metadata-signature"
import {
	committedUpdatePublicKey,
	generateUpdateSigningKey,
	signUpdateMetadata,
	verifyUpdateMetadataSignatures,
} from "./update-metadata-signature.mjs"

const TAG = "simplex-desktop-v1.2.3"
const METADATA = "version: 1.2.3\nfiles:\n  - url: Simplex-1.2.3-win-x64.exe\n    sha512: hash\n"

async function signedRelease() {
	const directory = await mkdtemp(join(tmpdir(), "simplex-update-signature-"))
	const keys = generateUpdateSigningKey()
	const env = { signingKey: keys.signingKey, publicKey: keys.publicKey }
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
		const publicKey = updateMetadataPublicKey(keys.publicKey)!
		const signature = await readFile(join(directory, "latest.yml.sig"), "utf8")
		expect(
			verifyUpdateMetadata({ publicKey, tag: TAG, fileName: "latest.yml", metadata: METADATA, signature }),
		).toBe(true)
	})

	it("rejects metadata that was changed, moved to another release or channel, or signed by another key", async () => {
		const { directory, keys } = await signedRelease()
		const publicKey = updateMetadataPublicKey(keys.publicKey)!
		const signature = await readFile(join(directory, "latest.yml.sig"), "utf8")
		const accepted = { publicKey, tag: TAG, fileName: "latest.yml", metadata: METADATA, signature }
		expect(verifyUpdateMetadata({ ...accepted, metadata: METADATA.replace("hash", "other") })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, tag: "simplex-desktop-v1.2.4" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, fileName: "beta.yml" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, signature: "" })).toBe(false)
		expect(verifyUpdateMetadata({ ...accepted, signature: "not a signature" })).toBe(false)
		const other = updateMetadataPublicKey(generateUpdateSigningKey().publicKey)!
		expect(verifyUpdateMetadata({ ...accepted, publicKey: other })).toBe(false)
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
		await expect(signUpdateMetadata(directory, TAG, { ...env, publicKey: other.publicKey })).rejects.toThrow(
			/not the pair/,
		)
		// A test key is never the pair of the key the installers are built with.
		await expect(signUpdateMetadata(directory, TAG, { signingKey: env.signingKey })).rejects.toThrow(/not the pair/)
		await expect(signUpdateMetadata(directory, TAG, { ...env, signingKey: "" })).rejects.toThrow(
			/SIMPLEX_UPDATE_SIGNING_KEY/,
		)
		await expect(signUpdateMetadata(directory, "simplex-v1.2.3", env)).rejects.toThrow(/Not a Simplex desktop/)
	})

	it("builds the app and signs releases with the same valid Ed25519 key", () => {
		expect(committedUpdatePublicKey()).toBe(UPDATE_METADATA_PUBLIC_KEY)
		expect(updateMetadataPublicKey(UPDATE_METADATA_PUBLIC_KEY)?.asymmetricKeyType).toBe("ed25519")
		expect(updateMetadataPublicKey("not a key")).toBeUndefined()
		expect(updateMetadataPublicKey(undefined)).toBeUndefined()
	})
})
