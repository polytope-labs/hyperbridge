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
		const signature = (fileName: string, contents = metadata, key = privateKey) =>
			`${sign(null, signedUpdateMetadataMessage(tag, fileName, contents), key).toString("base64")}\n`

		/** `keys: null` leaves the keys to the provider, which then uses the ones in this build. */
		function provider(
			assets: Record<string, string>,
			options: { keys?: string[] | null; running?: string; allowDowngrade?: boolean } = {},
		) {
			const request = vi.fn(async (request: { path?: string }) => {
				if (request.path?.startsWith("/repos/")) {
					return JSON.stringify([
						{ tag_name: "tesseract-v9.0.0", draft: false, prerelease: false },
						{ tag_name: tag, draft: false, prerelease: false },
					])
				}
				const name = request.path?.split("/").pop() ?? ""
				if (!(name in assets)) throw Object.assign(new Error(`404: ${name}`), { statusCode: 404 })
				return assets[name]
			})
			const keys = options.keys === undefined ? [metadataPublicKey] : (options.keys ?? undefined)
			const releases = new SimplexReleaseProvider(
				{ provider: "custom", metadataPublicKeys: keys },
				{
					channel: "latest",
					allowDowngrade: options.allowDowngrade ?? false,
					currentVersion: { version: options.running ?? "1.9.0" },
				} as unknown as AppUpdater,
				{
					platform: "win32",
					isUseMultipleRangeRequest: false,
					executor: { request } as unknown as ProviderRuntimeOptions["executor"],
				},
			)
			const requested = () => request.mock.calls.map(([call]) => call.path?.split("/").pop())
			return { releases, requested }
		}

		it("loads metadata signed for the selected release and resolves its artifacts there", async () => {
			const { releases } = provider({ "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") })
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
			await expect(provider(assets as Record<string, string>).releases.getLatestVersion()).rejects.toThrow(
				"latest.yml of simplex-desktop-v1.10.0 is not signed by the Simplex release key",
			)
		})

		it("says so when the release has no channel file", async () => {
			await expect(provider({}).releases.getLatestVersion()).rejects.toThrow(
				"simplex-desktop-v1.10.0 has no latest.yml",
			)
		})

		it("reports a failure to fetch the signature as it is, unless the release has none", async () => {
			const { releases } = provider({
				"latest.yml": metadata,
				get "latest.yml.sig"(): string {
					throw new Error("socket hang up")
				},
			})
			await expect(releases.getLatestVersion()).rejects.toThrow("socket hang up")
		})

		it("accepts a signature from any of the trusted keys", async () => {
			const spare = generateKeyPairSync("ed25519")
			const spareKey = spare.publicKey.export({ format: "der", type: "spki" }).toString("base64")
			const assets = {
				"latest.yml": metadata,
				"latest.yml.sig": signature("latest.yml", metadata, spare.privateKey),
			}
			await expect(
				provider(assets, { keys: [metadataPublicKey, spareKey] }).releases.getLatestVersion(),
			).resolves.toMatchObject({ version: "1.10.0" })
			await expect(provider(assets).releases.getLatestVersion()).rejects.toThrow(
				/not signed by the Simplex release key/,
			)
		})

		it("requires the keys this build was made with when no others are given", async () => {
			const assets = { "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") }
			await expect(provider(assets, { keys: null }).releases.getLatestVersion()).rejects.toThrow(
				/not signed by the Simplex release key/,
			)
		})

		it.each([[["not a key"]], [[metadataPublicKey, "not a key"]], [[]]])(
			"fails the update check, not construction, when the release keys are unusable: %j",
			async (keys) => {
				const assets = { "latest.yml": metadata, "latest.yml.sig": signature("latest.yml") }
				await expect(provider(assets, { keys }).releases.getLatestVersion()).rejects.toThrow(
					/not valid Ed25519 public keys/,
				)
			},
		)

		it.each(["1.10.0", "1.10.1", "1.11.0-beta.1"])(
			"reports no update, and asks the release for nothing, when the app already runs %s",
			async (running) => {
				// No signature: a release from before the release key must not fail the check.
				const { releases, requested } = provider({ "latest.yml": metadata }, { running })
				await expect(releases.getLatestVersion()).resolves.toEqual({
					tag,
					version: "1.10.0",
					files: [],
					path: "",
					sha512: "",
					releaseDate: "",
				})
				expect(requested()).not.toContain("latest.yml")
				expect(requested()).not.toContain("latest.yml.sig")
			},
		)

		it.each([
			["is older", { running: "1.9.9" }],
			["is a beta of that release", { running: "1.10.0-beta.4" }],
			["could be downgraded to it", { running: "1.11.0", allowDowngrade: true }],
			["has a version outside the release scheme", { running: "1.11.0-dev" }],
		])("requires the signature when the running app %s", async (_case, options) => {
			await expect(provider({ "latest.yml": metadata }, options).releases.getLatestVersion()).rejects.toThrow(
				/not signed by the Simplex release key/,
			)
		})

		it("rejects signed metadata that describes another version than its release", async () => {
			const other = metadata.replace("version: 1.10.0", "version: 1.12.0")
			const { releases } = provider({ "latest.yml": other, "latest.yml.sig": signature("latest.yml", other) })
			await expect(releases.getLatestVersion()).rejects.toThrow(
				"latest.yml of simplex-desktop-v1.10.0 describes version 1.12.0",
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
