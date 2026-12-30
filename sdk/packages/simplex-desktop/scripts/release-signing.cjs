const { createPublicKey } = require("node:crypto")
const { existsSync, readFileSync } = require("node:fs")
const { resolve } = require("node:path")
const { parse } = require("yaml")
const { prepareMacPasskeySigning } = require("./mac-passkey-signing.cjs")

const packageRoot = resolve(__dirname, "..")
const ENTITLEMENTS_PATH = "resources/entitlements.mac.plist"
const MAC_RUNTIME_PATH = "Contents/Resources/runtime/node"
const AZURE_HOST_SUFFIX = ".codesigning.azure.net"

function releaseSigningEnabled(env = process.env) {
	const value = env.SIMPLEX_DESKTOP_SIGN_RELEASE
	if (value == null || value === "" || value === "false") return false
	if (value === "true") return true
	throw new Error("SIMPLEX_DESKTOP_SIGN_RELEASE must be exactly 'true' or 'false'")
}

function requireEnvironment(env, names, platform) {
	const missing = names.filter((name) => !env[name]?.trim())
	if (missing.length > 0) {
		throw new Error(`Signed ${platform} releases require: ${missing.join(", ")}`)
	}
}

function validateAzureEndpoint(value) {
	let endpoint
	try {
		endpoint = new URL(value)
	} catch {
		throw new Error("SIMPLEX_AZURE_SIGNING_ENDPOINT must be a valid HTTPS URL")
	}
	if (
		endpoint.protocol !== "https:" ||
		!endpoint.hostname.endsWith(AZURE_HOST_SUFFIX) ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash
	) {
		throw new Error(
			`SIMPLEX_AZURE_SIGNING_ENDPOINT must be an HTTPS ${AZURE_HOST_SUFFIX} endpoint without credentials, query, or fragment`,
		)
	}
	return endpoint.href
}

/**
 * The Ed25519 key that signs updater metadata, as base64 DER SubjectPublicKeyInfo. It is independent
 * of platform code signing: an unsigned Windows build embeds it too, and updates itself through it.
 */
function updateMetadataPublicKey(env = process.env) {
	const encoded = env.SIMPLEX_UPDATE_PUBLIC_KEY?.trim()
	if (!encoded) return undefined
	let key
	try {
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("not base64")
		key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" })
	} catch {
		throw new Error("SIMPLEX_UPDATE_PUBLIC_KEY must be a base64 DER Ed25519 public key")
	}
	if (key.asymmetricKeyType !== "ed25519") throw new Error("SIMPLEX_UPDATE_PUBLIC_KEY must be an Ed25519 public key")
	return encoded
}

function assertReleaseSigningEnvironment(platform = process.platform, env = process.env) {
	if (!releaseSigningEnabled(env)) return { enabled: false, platform }

	if (platform === "darwin") {
		requireEnvironment(
			env,
			["CSC_KEYCHAIN", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER", "APPLE_TEAM_ID"],
			"macOS",
		)
		// electron-builder's own CSC_LINK import cannot unlock its keychain on
		// macOS 26, so CI imports the certificate into CSC_KEYCHAIN instead.
		if (env.CSC_LINK) {
			throw new Error("Signed macOS releases sign from CSC_KEYCHAIN; unset CSC_LINK")
		}
		if (!existsSync(env.CSC_KEYCHAIN)) {
			throw new Error(`CSC_KEYCHAIN does not exist: ${env.CSC_KEYCHAIN}`)
		}
		if (!existsSync(env.APPLE_API_KEY)) {
			throw new Error(`APPLE_API_KEY does not exist: ${env.APPLE_API_KEY}`)
		}
		return { enabled: true, platform, teamId: env.APPLE_TEAM_ID }
	}

	if (platform === "win32") {
		requireEnvironment(
			env,
			[
				"AZURE_TENANT_ID",
				"AZURE_CLIENT_ID",
				"AZURE_CLIENT_SECRET",
				"SIMPLEX_WINDOWS_PUBLISHER_NAME",
				"SIMPLEX_AZURE_SIGNING_ENDPOINT",
				"SIMPLEX_AZURE_SIGNING_ACCOUNT_NAME",
				"SIMPLEX_AZURE_CERTIFICATE_PROFILE_NAME",
			],
			"Windows",
		)
		return {
			enabled: true,
			platform,
			publisherName: env.SIMPLEX_WINDOWS_PUBLISHER_NAME,
			endpoint: validateAzureEndpoint(env.SIMPLEX_AZURE_SIGNING_ENDPOINT),
		}
	}

	if (platform === "linux") return { enabled: true, platform }
	throw new Error(`Unsupported desktop signing platform: ${platform}`)
}

function loadBuilderConfig(env = process.env, platform = process.platform, passkeySigningOptions) {
	const config = parse(readFileSync(resolve(packageRoot, "electron-builder.yml"), "utf8"))
	const signing = assertReleaseSigningEnvironment(platform, env)
	const metadataKey = updateMetadataPublicKey(env)
	// Stored in the app's package.json, where the runtime updater reads it.
	if (metadataKey) config.extraMetadata = { ...config.extraMetadata, simplexUpdatePublicKey: metadataKey }

	if (!signing.enabled) {
		config.mac = { ...config.mac, identity: null, notarize: false }
		config.win = { ...config.win, signExecutable: false }
		return config
	}

	if (platform === "darwin") {
		const passkeys = prepareMacPasskeySigning(env, passkeySigningOptions)
		config.forceCodeSigning = true
		config.dmg = { ...config.dmg, sign: true }
		// This public identifier is sealed inside app.asar. The runtime updater
		// uses it to require the same Team ID that signed the release artifact.
		config.extraMetadata = {
			...config.extraMetadata,
			simplexMacTeamId: signing.teamId,
			simplexPasskeyRpId: passkeys.rpId,
			simplexApplicationIdentifier: passkeys.applicationIdentifier,
		}
		config.mac = {
			...config.mac,
			// Matches the identity whose name ends in "(TEAMID)".
			identity: signing.teamId,
			hardenedRuntime: true,
			entitlements: passkeys.entitlementsPath,
			provisioningProfile: passkeys.profilePath,
			entitlementsInherit: ENTITLEMENTS_PATH,
			preAutoEntitlements: false,
			strictVerify: true,
			binaries: [MAC_RUNTIME_PATH, "Contents/Resources/desktop/native/mac-passkeys.node"],
			notarize: true,
		}
	}

	if (platform === "win32") {
		config.forceCodeSigning = true
		config.win = {
			...config.win,
			signExecutable: true,
			signExts: [".exe"],
			azureSignOptions: {
				publisherName: signing.publisherName,
				endpoint: signing.endpoint,
				certificateProfileName: env.SIMPLEX_AZURE_CERTIFICATE_PROFILE_NAME,
				codeSigningAccountName: env.SIMPLEX_AZURE_SIGNING_ACCOUNT_NAME,
				fileDigest: "SHA256",
				timestampDigest: "SHA256",
				timestampRfc3161: "http://timestamp.acs.microsoft.com",
			},
		}
	}

	return config
}

async function signPackagedWindowsRuntime(runtimePath, context, env = process.env) {
	if (!releaseSigningEnabled(env) || context.electronPlatformName !== "win32") return false
	if (typeof context.packager.signIf !== "function") {
		throw new Error("electron-builder cannot sign the staged Windows Node runtime")
	}
	const signed = await context.packager.signIf(runtimePath)
	if (!signed) throw new Error("electron-builder did not sign the staged Windows Node runtime")
	return true
}

module.exports = {
	ENTITLEMENTS_PATH,
	MAC_RUNTIME_PATH,
	assertReleaseSigningEnvironment,
	loadBuilderConfig,
	releaseSigningEnabled,
	signPackagedWindowsRuntime,
	updateMetadataPublicKey,
	validateAzureEndpoint,
}

if (require.main === module) {
	const result = assertReleaseSigningEnvironment()
	updateMetadataPublicKey()
	process.stdout.write(
		result.enabled
			? `Validated signed Simplex desktop release environment for ${result.platform}\n`
			: `Simplex desktop signing is disabled for this ${result.platform} package\n`,
	)
}
