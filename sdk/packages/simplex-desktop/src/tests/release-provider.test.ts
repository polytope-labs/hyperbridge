import { generateKeyPairSync, sign } from "node:crypto"
import type { AppUpdater } from "electron-updater"
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js"
import { describe, expect, it, vi } from "vitest"
import { resolveTrustedReleaseFiles, selectSimplexRelease, SimplexReleaseProvider } from "../release-provider"
import { signedUpdateMetadataMessage } from "../update-metadata-signature"

describe("Simplex desktop release provider", () => {
	const releases = [
		{ tag_name: "tesseract-v9.0.0", draft: false, prerelease: false },
		{ tag_name: "simplex-v8.0.0", draft: false, prerelease: false },
		{ tag_name: "simplex-desktop-v1.4.0", draft: false, prerelease: false },
		{ tag_name: "simplex-desktop-v1.10.0", draft: false, prerelease: false },
		{ tag_name: "simplex-desktop-v1.5.0", draft: true, prerelease: false },
		{ tag_name: "simplex-desktop-v1.6.0-beta.1", draft: false, prerelease: true },
		{ tag_name: "simplex-desktop-v1.6.0-beta.3", draft: false, prerelease: true },
		{ tag_name: "simplex-desktop-v1.6.0-alpha.9", draft: false, prerelease: true },
	]

	it("selects the newest stable desktop tag without considering other monorepo releases", () => {
		expect(selectSimplexRelease(releases, "latest")?.tag_name).toBe("simplex-desktop-v1.10.0")
	})

	it("selects the newest beta desktop tag and excludes other prerelease channels", () => {
		expect(selectSimplexRelease(releases, "beta")?.tag_name).toBe("simplex-desktop-v1.6.0-beta.3")
	})

	describe("channel metadata", () => {
		const tag = "simplex-desktop-v1.10.0"
		const metadata = "version: 1.10.0\nfiles:\n  - url: Simplex-1.10.0-win-x64.exe\n    sha512: test-hash\n"
		const { privateKey, publicKey } = generateKeyPairSync("ed25519")
		const metadataPublicKey = publicKey.export({ format: "der", type: "spki" }).toString("base64")
		const signature = (fileName: string, contents = metadata) =>
			`${sign(null, signedUpdateMetadataMessage(tag, fileName, contents), privateKey).toString("base64")}\n`

		/** `null` leaves the key to the provider, which then uses the one in this build. */
		function provider(assets: Record<string, string>, key: string | null = metadataPublicKey) {
			const request = vi.fn(async (options: { path?: string }) => {
				if (options.path?.startsWith("/repos/")) {
					return JSON.stringify([
						{ tag_name: "tesseract-v9.0.0", draft: false, prerelease: false },
						{ tag_name: tag, draft: false, prerelease: false },
					])
				}
				const name = options.path?.split("/").pop() ?? ""
				if (!(name in assets)) throw new Error(`404: ${name}`)
				return assets[name]
			})
			return new SimplexReleaseProvider(
				{ provider: "custom", metadataPublicKey: key ?? undefined },
				{ channel: "latest" } as AppUpdater,
				{
					platform: "win32",
					isUseMultipleRangeRequest: false,
					executor: { request } as unknown as ProviderRuntimeOptions["executor"],
				},
			)
		}

		it("loads metadata signed for the selected release and resolves its artifacts there", async () => {
			const releases = provider({ "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") })
			const info = await releases.getLatestVersion()
			expect(info).toMatchObject({ version: "1.10.0", tag })
			expect(releases.resolveFiles(info)[0].url.href).toBe(
				"https://github.com/polytope-labs/hyperbridge/releases/download/simplex-desktop-v1.10.0/Simplex-1.10.0-win-x64.exe",
			)
		})

		it.each([
			["has no signature", { "latest.yml": metadata }],
			[
				"was changed after signing",
				{
					"latest.yml": metadata.replace("test-hash", "attacker-hash"),
					"latest.yml.sig": signature("latest.yml"),
				},
			],
			[
				"carries another channel's signature",
				{ "latest.yml": metadata, "latest.yml.sig": signature("beta.yml") },
			],
			["carries a malformed signature", { "latest.yml": metadata, "latest.yml.sig": "unsigned" }],
		])("rejects channel metadata that %s", async (_case, assets) => {
			await expect(provider(assets as Record<string, string>).getLatestVersion()).rejects.toThrow(
				/404: latest\.yml\.sig|not signed by the Simplex release key/,
			)
		})

		it("requires the key this build was made with when no other is given", async () => {
			const assets = { "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") }
			await expect(provider(assets, null).getLatestVersion()).rejects.toThrow(
				/not signed by the Simplex release key/,
			)
		})

		it("fails the update check, not construction, when the release key is unusable", async () => {
			const assets = { "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") }
			await expect(provider(assets, "not a key").getLatestVersion()).rejects.toThrow(
				/not a valid Ed25519 public key/,
			)
		})
	})

	it.each([
		"http://attacker.invalid/Simplex-1.10.0.dmg",
		"https://attacker.invalid/Simplex-1.10.0.dmg",
		"//attacker.invalid/Simplex-1.10.0.dmg",
		"../Simplex-1.10.0.dmg",
		"/polytope-labs/hyperbridge/releases/download/other-tag/Simplex-1.10.0.dmg",
		"Simplex-1.10.0.dmg?download=attacker",
	])("rejects an updater artifact outside the selected GitHub release: %s", (url) => {
		expect(() =>
			resolveTrustedReleaseFiles(
				{
					version: "1.10.0",
					tag: "simplex-desktop-v1.10.0",
					path: url,
					sha512: "hash",
					releaseDate: "2026-09-17T00:00:00.000Z",
					files: [{ url, sha512: "hash" }],
				},
				new URL("https://github.com/polytope-labs/hyperbridge/releases/download/simplex-desktop-v1.10.0/"),
			),
		).toThrow(/untrusted artifact path|escaped its pinned GitHub release/)
	})
})
