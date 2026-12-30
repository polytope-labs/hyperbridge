import { createHash, generateKeyPairSync } from "node:crypto"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import { notarytoolArguments, refreshUpdaterMetadata, stapleDmg } from "./notarize-macos-dmg.mjs"
import { entitlementKeys, teamIdentifier } from "./verify-macos-signatures.mjs"
import { assertWindowsUpdatePublisher, verifyWindowsUpdateConfig } from "./verify-windows-update-config.mjs"

const require = createRequire(import.meta.url)
const {
	assertReleaseSigningEnvironment,
	loadBuilderConfig,
	releaseSigningEnabled,
	signPackagedWindowsRuntime,
	validateAzureEndpoint,
} = require("./release-signing.cjs")

const temporaryDirectories: string[] = []
afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function macEnvironment() {
	const directory = await mkdtemp(join(tmpdir(), "simplex-signing-"))
	temporaryDirectories.push(directory)
	const apiKey = join(directory, "AuthKey_TEST.p8")
	const keychain = join(directory, "signing.keychain-db")
	await writeFile(apiKey, "fixture")
	await writeFile(keychain, "fixture")
	return {
		SIMPLEX_DESKTOP_SIGN_RELEASE: "true",
		CSC_KEYCHAIN: keychain,
		APPLE_API_KEY: apiKey,
		APPLE_API_KEY_ID: "KEYID",
		APPLE_API_ISSUER: "issuer",
		APPLE_TEAM_ID: "TEAMID",
		SIMPLEX_MACOS_PROVISIONING_PROFILE_PATH: join(directory, "distribution.provisionprofile"),
	}
}

function windowsEnvironment() {
	return {
		SIMPLEX_DESKTOP_SIGN_RELEASE: "true",
		AZURE_TENANT_ID: "tenant",
		AZURE_CLIENT_ID: "client",
		AZURE_CLIENT_SECRET: "secret",
		SIMPLEX_WINDOWS_PUBLISHER_NAME: "Polytope Labs",
		SIMPLEX_AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
		SIMPLEX_AZURE_SIGNING_ACCOUNT_NAME: "simplex",
		SIMPLEX_AZURE_CERTIFICATE_PROFILE_NAME: "desktop",
	}
}

describe("desktop release signing", () => {
	it("requires an explicit boolean signing mode", () => {
		expect(releaseSigningEnabled({})).toBe(false)
		expect(releaseSigningEnabled({ SIMPLEX_DESKTOP_SIGN_RELEASE: "true" })).toBe(true)
		expect(() => releaseSigningEnabled({ SIMPLEX_DESKTOP_SIGN_RELEASE: "yes" })).toThrow(/exactly/)
	})

	it("keeps ordinary and pull-request packages explicitly unsigned", () => {
		const mac = loadBuilderConfig({}, "darwin")
		expect(mac.mac).toMatchObject({ identity: null, notarize: false })
		const windows = loadBuilderConfig({}, "win32")
		expect(windows.win).toMatchObject({ signExecutable: false })
	})

	it("embeds the update metadata key in signed and unsigned packages alike", () => {
		const { publicKey } = generateKeyPairSync("ed25519")
		const key = publicKey.export({ format: "der", type: "spki" }).toString("base64")
		const unsigned = loadBuilderConfig({ SIMPLEX_UPDATE_PUBLIC_KEY: key }, "win32")
		expect(unsigned.win).toMatchObject({ signExecutable: false })
		expect(unsigned.extraMetadata).toEqual({ simplexUpdatePublicKey: key })
		const signed = loadBuilderConfig({ ...windowsEnvironment(), SIMPLEX_UPDATE_PUBLIC_KEY: key }, "win32")
		expect(signed.extraMetadata).toEqual({ simplexUpdatePublicKey: key })
		expect(loadBuilderConfig({}, "win32").extraMetadata).toBeUndefined()
	})

	it("refuses an update metadata key that is not an Ed25519 public key", () => {
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
		for (const key of ["not a key", rsa.export({ format: "der", type: "spki" }).toString("base64")]) {
			expect(() => loadBuilderConfig({ SIMPLEX_UPDATE_PUBLIC_KEY: key }, "win32")).toThrow(
				/SIMPLEX_UPDATE_PUBLIC_KEY/,
			)
		}
	})

	it("fails closed when signed macOS credentials are incomplete", async () => {
		const { APPLE_API_ISSUER: _missing, ...env } = await macEnvironment()
		expect(() => assertReleaseSigningEnvironment("darwin", env)).toThrow(/APPLE_API_ISSUER/)
	})

	it("signs macOS releases from the CI keychain rather than CSC_LINK", async () => {
		const env = await macEnvironment()
		expect(() => assertReleaseSigningEnvironment("darwin", { ...env, CSC_LINK: "base64-p12" })).toThrow(
			/unset CSC_LINK/,
		)
		expect(() =>
			assertReleaseSigningEnvironment("darwin", { ...env, CSC_KEYCHAIN: "/missing.keychain-db" }),
		).toThrow(/CSC_KEYCHAIN does not exist/)
	})

	it("configures restricted passkey entitlements only on the main application", async () => {
		const env = await macEnvironment()
		const outputDirectory = join(env.CSC_KEYCHAIN, "..", "passkeys")
		const config = loadBuilderConfig(env, "darwin", {
			outputDirectory,
			readProfile: () => ({
				teams: ["TEAMID"],
				platforms: ["OSX"],
				provisionsAllDevices: true,
				expiresAt: "2099-01-01T00:00:00Z",
				entitlements: {
					"com.apple.application-identifier": "PREFIX.network.hyperbridge.simplex",
					"com.apple.developer.team-identifier": "TEAMID",
					"com.apple.developer.associated-domains": ["*"],
				},
			}),
		})
		expect(config.forceCodeSigning).toBe(true)
		expect(config.dmg).toMatchObject({ sign: true })
		expect(config.extraMetadata).toMatchObject({ simplexMacTeamId: "TEAMID" })
		expect(config.mac).toMatchObject({
			identity: "TEAMID",
			hardenedRuntime: true,
			entitlementsInherit: "resources/entitlements.mac.plist",
			preAutoEntitlements: false,
			strictVerify: true,
			binaries: ["Contents/Resources/runtime/node", "Contents/Resources/desktop/native/mac-passkeys.node"],
			notarize: true,
		})
		expect(config.extraMetadata).toMatchObject({
			simplexPasskeyRpId: "passkeys.hyperfx.finance",
			simplexApplicationIdentifier: "PREFIX.network.hyperbridge.simplex",
		})
		expect(await readFile(config.mac.entitlements, "utf8")).toContain("webcredentials:passkeys.hyperfx.finance")
		expect(JSON.parse(await readFile(join(outputDirectory, "apple-app-site-association"), "utf8"))).toEqual({
			webcredentials: { apps: ["PREFIX.network.hyperbridge.simplex"] },
		})
		const entitlements = entitlementKeys(
			await readFile(new URL("../resources/entitlements.mac.plist", import.meta.url), "utf8"),
		)
		expect(entitlements).toEqual([
			"com.apple.security.cs.allow-jit",
			"com.apple.security.cs.allow-unsigned-executable-memory",
		])
	})

	it("parses the exact macOS team and entitlement identity used by release verification", () => {
		expect(teamIdentifier("Authority=Developer ID Application\nTeamIdentifier=ABC123\n")).toBe("ABC123")
		expect(
			entitlementKeys(`
				<dict>
					<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
					<key>com.apple.security.cs.allow-jit</key><true/>
				</dict>
			`),
		).toEqual(["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory"])
	})

	it("submits the distributable DMG with the configured App Store Connect key", () => {
		expect(
			notarytoolArguments("/release/Simplex.dmg", {
				APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
				APPLE_API_KEY_ID: "KEYID",
				APPLE_API_ISSUER: "issuer",
			}),
		).toEqual([
			"notarytool",
			"submit",
			"/release/Simplex.dmg",
			"--key",
			"/tmp/AuthKey_TEST.p8",
			"--key-id",
			"KEYID",
			"--issuer",
			"issuer",
			"--wait",
			"--output-format",
			"json",
		])
	})

	it("retries stapling when Apple's ticket server drops the connection", async () => {
		const runCommand = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error("The network connection was lost.")
			})
			.mockReturnValueOnce("The staple and validate action worked!")
		const sleep = vi.fn().mockResolvedValue(undefined)
		await expect(stapleDmg("/release/Simplex.dmg", { runCommand, sleep, delayMs: 1 })).resolves.toBe(
			"The staple and validate action worked!",
		)
		expect(runCommand).toHaveBeenCalledTimes(2)
		expect(runCommand).toHaveBeenCalledWith("xcrun", ["stapler", "staple", "-v", "/release/Simplex.dmg"])
		expect(sleep).toHaveBeenCalledTimes(1)
	})

	it("gives up after the last stapling attempt", async () => {
		const runCommand = vi.fn(() => {
			throw new Error("The network connection was lost.")
		})
		const sleep = vi.fn().mockResolvedValue(undefined)
		await expect(stapleDmg("/release/Simplex.dmg", { attempts: 3, runCommand, sleep })).rejects.toThrow(
			"The network connection was lost.",
		)
		expect(runCommand).toHaveBeenCalledTimes(3)
		expect(sleep).toHaveBeenCalledTimes(2)
	})

	it("rewrites the stapled DMG's hash and size in the updater metadata, leaving the zip alone", async () => {
		const directory = await mkdtemp(join(tmpdir(), "simplex-staple-"))
		temporaryDirectories.push(directory)
		const dmg = join(directory, "Simplex-1.0.0-mac-arm64.dmg")
		await writeFile(dmg, "stapled dmg")
		const zip = { url: "Simplex-1.0.0-mac-arm64.zip", sha512: "zip-hash", size: 7 }
		await writeFile(
			join(directory, "latest-mac.yml"),
			stringifyYaml({
				version: "1.0.0",
				files: [zip, { url: "Simplex-1.0.0-mac-arm64.dmg", sha512: "unstapled", size: 1 }],
				path: zip.url,
				sha512: zip.sha512,
			}),
		)
		await writeFile(join(directory, "latest-linux.yml"), stringifyYaml({ version: "1.0.0", files: [] }))

		expect(await refreshUpdaterMetadata(directory, dmg)).toEqual(["latest-mac.yml"])

		const metadata = parseYaml(await readFile(join(directory, "latest-mac.yml"), "utf8"))
		expect(metadata.files).toEqual([
			zip,
			{
				url: "Simplex-1.0.0-mac-arm64.dmg",
				sha512: createHash("sha512").update("stapled dmg").digest("base64"),
				size: "stapled dmg".length,
			},
		])
		expect(metadata.sha512).toBe("zip-hash")
	})

	it("accepts only Azure Trusted Signing service endpoints", () => {
		expect(validateAzureEndpoint("https://eus.codesigning.azure.net")).toBe("https://eus.codesigning.azure.net/")
		for (const endpoint of [
			"http://eus.codesigning.azure.net",
			"https://codesigning.azure.net.attacker.example",
			"https://user@eus.codesigning.azure.net",
			"https://eus.codesigning.azure.net/?profile=other",
		]) {
			expect(() => validateAzureEndpoint(endpoint)).toThrow()
		}
	})

	it("configures Azure Trusted Signing and updater publisher verification", () => {
		const config = loadBuilderConfig(windowsEnvironment(), "win32")
		expect(config.forceCodeSigning).toBe(true)
		expect(config.win).toMatchObject({
			signExecutable: true,
			signExts: [".exe"],
			verifyUpdateCodeSignature: true,
			azureSignOptions: {
				publisherName: "Polytope Labs",
				endpoint: "https://eus.codesigning.azure.net/",
				certificateProfileName: "desktop",
				codeSigningAccountName: "simplex",
				fileDigest: "SHA256",
				timestampDigest: "SHA256",
			},
		})
	})

	it("requires the packaged Windows updater configuration to retain the trusted publisher", async () => {
		expect(assertWindowsUpdatePublisher('publisherName: "Polytope Labs"\n', "Polytope Labs")).toEqual([
			"Polytope Labs",
		])
		expect(() => assertWindowsUpdatePublisher("provider: github\n", "Polytope Labs")).toThrow(/publisher/)
		expect(() => assertWindowsUpdatePublisher('publisherName: "Someone Else"\n', "Polytope Labs")).toThrow(
			/Polytope Labs/,
		)

		const root = await mkdtemp(join(tmpdir(), "simplex-windows-update-config-"))
		const resources = join(root, "win-unpacked", "resources")
		await mkdir(resources, { recursive: true })
		const config = join(resources, "app-update.yml")
		await writeFile(config, 'publisherName: "Polytope Labs"\n')
		await expect(verifyWindowsUpdateConfig(root, "Polytope Labs")).resolves.toBe(config)
	})

	it("signs the Windows Node runtime after staging and rejects a skipped signature", async () => {
		const signIf = vi.fn().mockResolvedValue(true)
		const context = { electronPlatformName: "win32", packager: { signIf } }
		await expect(
			signPackagedWindowsRuntime("C:\\Simplex\\runtime\\node.exe", context, windowsEnvironment()),
		).resolves.toBe(true)
		expect(signIf).toHaveBeenCalledWith("C:\\Simplex\\runtime\\node.exe")

		signIf.mockResolvedValue(false)
		await expect(
			signPackagedWindowsRuntime("C:\\Simplex\\runtime\\node.exe", context, windowsEnvironment()),
		).rejects.toThrow(/did not sign/)
	})

	it("does not invoke native signing for unsigned or Linux packages", async () => {
		const signIf = vi.fn()
		await expect(
			signPackagedWindowsRuntime("node.exe", { electronPlatformName: "win32", packager: { signIf } }, {}),
		).resolves.toBe(false)
		await expect(
			signPackagedWindowsRuntime(
				"node",
				{ electronPlatformName: "linux", packager: { signIf } },
				{ SIMPLEX_DESKTOP_SIGN_RELEASE: "true" },
			),
		).resolves.toBe(false)
		expect(signIf).not.toHaveBeenCalled()
	})
})
