import { existsSync } from "node:fs"
import { uptime } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
	app,
	BrowserWindow,
	dialog,
	Menu,
	nativeImage,
	Notification,
	powerSaveBlocker,
	powerMonitor,
	protocol,
	session,
	shell,
	Tray,
} from "electron"
import electronUpdater from "electron-updater"
import type { OperatorNotification } from "@hyperbridge/simplex"
import { ensureDaemon, probeHealth, type DaemonLaunch } from "./daemon"
import { installSessionSecurity, installWebContentsSecurity, rendererWebPreferences } from "./desktop-security"
import {
	flushDesktopErrorReports,
	rendererReportingOrigin,
	reportDesktopError,
	recordDesktopDiagnostic,
	reportSolverFailure,
	reportUncleanExit,
	startDesktopErrorReporting,
} from "./error-reporting"
import { markSessionEnded, markSessionStarted, previousUncleanSession } from "./session-marker"
import { assertResources, resourcePaths, socketPathFor, userDataOverrideFromArgv } from "./desktop-paths"
import { latestLogPath, loginItemExecutable, LoginItemController } from "./login-item"
import { DesktopNotificationClient, desktopNotificationUrl } from "./notification-client"
import {
	assertProfileCanBeReset,
	claimProfile,
	completePendingProfileReset,
	requestProfileReset,
} from "./profile-reset"
import { handleSimplexProtocol } from "./protocol"
import { RendererRecovery } from "./renderer-recovery"
import { DesktopVault } from "./security/vault"
import { deviceKeyStore } from "./security/device-key-store"
import { BrowserPasskeys } from "./security/passkeys"
import { loadMacNativePasskeys } from "./security/mac-native-passkeys"
import { SIMPLEX_UPDATE_FEED } from "./release-provider"
import {
	bidsHoldingDeposits,
	depositsNeedConfirming,
	holdsMachineAwake,
	sendSolverAction,
	settleBidsHoldingDeposits,
	shouldNotifySolverFailure,
	SolverSupervisor,
	solverHasVersionSkew,
	stopRequestAccepted,
	type SolverStatus,
} from "./solver-supervisor"
import {
	buildApplicationMenuTemplate,
	buildTrayMenuTemplate,
	resetAvailable,
	solverStatusLabel,
	type DesktopMenuActions,
} from "./tray-menu"
import { TRAY_ICON_STATES, trayIconPath, trayIconRetinaPath } from "./tray-icon"
import { macTeamIdFromAppPackage, updateAuthenticityForInstallation } from "./update-authenticity"
import { UpdateCoordinator, updateInstalling, waitForSolverExit, type UpdateStatus } from "./update-coordinator"
import { updateMetadataPublicKeyFromAppPackage } from "./update-metadata-signature"
import { FileUpdateStore, type UpdateChannel } from "./update-store"

const { autoUpdater } = electronUpdater

protocol.registerSchemesAsPrivileged([
	{ scheme: "simplex", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const STATUS_POLL_INTERVAL_MS = 3_000
const STOP_TIMEOUT_MS = 30_000

let mainWindow: BrowserWindow | undefined
let rendererRecovery: RendererRecovery | undefined
let tray: Tray | undefined
let daemonLaunch: DaemonLaunch | undefined
let supervisor: SolverSupervisor | undefined
let loginItem: LoginItemController | undefined
let trayIconDirectory: string | undefined
let applicationIconPath: string | undefined
let dataDirectory: string | undefined
let startPromise: Promise<boolean> | undefined
let powerSaveBlockerId: number | undefined
let quitting = false
let installingUpdate = false
let intentionalStop = false
/** Set once a reset is confirmed: nothing may start the solver again before the app relaunches. */
let resetting = false
let updateCoordinator: UpdateCoordinator | undefined
let notificationClient: DesktopNotificationClient | undefined
let vault: DesktopVault | undefined
let updateStatus: UpdateStatus = { state: "disabled", channel: "stable" }

const userDataSwitch = app.commandLine.getSwitchValue("user-data-dir")
const userDataOverride = userDataSwitch ? resolve(userDataSwitch) : userDataOverrideFromArgv()
if (userDataOverride) app.setPath("userData", userDataOverride)
// A reset confirmed in the last session is carried out here, before anything opens the profile.
let profileResetFailure: Error | undefined
try {
	completePendingProfileReset(app.getPath("userData"))
} catch (error) {
	profileResetFailure = new Error(
		`Simplex could not finish its reset: ${errorMessage(error)}. Close every Simplex process, delete ${app.getPath("userData")}, then open Simplex again.`,
	)
}
// Before anything is written to the profile: a directory is Simplex's own when it is the app's
// default one or starts out empty, and only such a directory is ever reset.
try {
	claimProfile(app.getPath("userData"), !userDataOverride)
} catch {
	// A profile that cannot be written fails where it is first used. Unstamped, it is never reset.
}
// After the userData override: Sentry queues undelivered reports under it.
const errorReportingActive = startDesktopErrorReporting(app.getVersion(), app.isPackaged, app.getPath("userData"))

async function simplexPackageRoot(): Promise<string> {
	const manifest = import.meta.resolve("@hyperbridge/simplex/package.json")
	return dirname(fileURLToPath(manifest))
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function reportActionError(title: string, error: unknown): void {
	reportDesktopError(error)
	dialog.showErrorBox(title, errorMessage(error))
}

function currentPowerSaveState(): boolean {
	return powerSaveBlockerId !== undefined && powerSaveBlocker.isStarted(powerSaveBlockerId)
}

function syncPowerSaveBlocker(status: SolverStatus): void {
	const shouldBlock = holdsMachineAwake(status)
	if (shouldBlock && !currentPowerSaveState()) {
		powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension")
	} else if (!shouldBlock && powerSaveBlockerId !== undefined) {
		if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId)
		powerSaveBlockerId = undefined
	}
}

function trayImage(status: SolverStatus) {
	if (!trayIconDirectory) throw new Error("The Simplex tray icons are not initialized")
	const path = trayIconPath(trayIconDirectory, status)
	if (!existsSync(path)) throw new Error(`The Simplex tray icon is missing: ${path}`)
	const image = nativeImage.createFromPath(path)
	if (image.isEmpty()) throw new Error("Electron could not render the Simplex tray icon")
	if (process.platform === "darwin") {
		image.setTemplateImage(true)
		return image
	}
	return image.resize({ width: 24 })
}

const menuActions: DesktopMenuActions = {
	showWindow: () => safeShowWindow(),
	togglePause: () => togglePause(),
	stopSolver: async () => {
		await stopSolver()
	},
	restartSolver: () => restartSolver(),
	restartBundledSolver: () => restartBundledSolver(),
	toggleLoginItem: () => toggleLoginItem(),
	showAbout: () => app.showAboutPanel(),
	checkForUpdates: () => updateCoordinator?.checkNow(),
	installUpdate: () =>
		installUpdate().catch((error) =>
			dialog.showErrorBox("Simplex could not install the update", errorMessage(error)),
		),
	setUpdateChannel: (channel: UpdateChannel) => updateCoordinator?.setChannel(channel),
	openDataDirectory: () => openDataDirectory(),
	openLog: () => openCurrentLog(),
	resetConfiguration: () => resetConfiguration(),
	quitApp: () => quitApp(),
	stopAndQuit: () => stopAndQuit(),
}

function refreshNativeUi(): void {
	if (!supervisor || !loginItem) return
	const status = supervisor.status
	const model = {
		status,
		locked: Boolean(vault && !vault.isUnlocked()),
		loginItemSupported: loginItem.supported,
		loginItemEnabled: loginItem.isEnabled(),
		logAvailable: Boolean(dataDirectory && latestLogPath(dataDirectory)),
		sleepPreventionActive: currentPowerSaveState(),
		updatesEnabled: app.isPackaged && Boolean(updateCoordinator),
		update: updateStatus,
		versionSkew: solverHasVersionSkew(status, app.getVersion()),
		resetting,
	}

	if (tray && !tray.isDestroyed()) {
		tray.setImage(trayImage(status))
		tray.setToolTip(`Simplex — ${solverStatusLabel(status).replace("Solver: ", "")}`)
		// Linux StatusNotifierItems require the context menu to be reset after changes.
		tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(model, menuActions)))
	}
	Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenuTemplate(model, menuActions)))
	if (mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.setTitle(`Simplex — ${solverStatusLabel(status).replace("Solver: ", "")}`)
	}
}

function notifySolverFailure(status: SolverStatus): void {
	if (!Notification.isSupported()) return
	try {
		const notification = new Notification({
			title: "Simplex solver stopped",
			body:
				status.state === "unreachable"
					? `The solver cannot be reached: ${status.detail}. Restart it from the Simplex menu.`
					: "The solver is no longer running. Restart it from the Simplex menu.",
		})
		notification.on("click", () => void safeShowWindow())
		notification.show()
	} catch (error) {
		console.error(`Simplex could not display its solver notification: ${errorMessage(error)}`)
	}
}

function notifyOperator(notification: OperatorNotification, onShown?: () => void): void {
	if (!Notification.isSupported()) return
	try {
		const nativeNotification = new Notification({ title: notification.title, body: notification.body })
		nativeNotification.on("click", () => void safeShowWindow(notification.url))
		nativeNotification.once("show", () => onShown?.())
		nativeNotification.once("failed", (_event, error) => {
			console.error(`Simplex could not display its operator notification: ${error}`)
		})
		nativeNotification.show()
	} catch (error) {
		console.error(`Simplex could not display its operator notification: ${errorMessage(error)}`)
	}
}

function onSolverStatusChanged(next: SolverStatus, previous: SolverStatus): void {
	syncPowerSaveBlocker(next)
	refreshNativeUi()
	if ((next.state === "stopped" || next.state === "unreachable") && intentionalStop) {
		intentionalStop = false
		return
	}
	if (shouldNotifySolverFailure(previous, next, intentionalStop)) {
		notifySolverFailure(next)
		reportSolverFailure(next, previous)
	}
}

/** Reports a previous session that ended without a clean quit, then marks this one as running. */
function trackDesktopSession(): void {
	if (!errorReportingActive) return
	const directory = app.getPath("userData")
	try {
		const bootedAtMs = Date.now() - uptime() * 1_000
		const previous = previousUncleanSession(directory, bootedAtMs)
		if (previous) reportUncleanExit(previous)
		markSessionStarted(directory, {
			version: app.getVersion(),
			startedAt: new Date().toISOString(),
			platform: process.platform,
		})
	} catch (error) {
		console.warn(`Simplex could not track its session for crash reports: ${errorMessage(error)}`)
	}
	const endSession = () => {
		try {
			markSessionEnded(directory)
		} catch {
			// A leftover marker only produces one spurious report on the next launch.
		}
	}
	app.on("will-quit", endSession)
}

async function startOrAttachSolver(fatal: boolean, background = false): Promise<boolean> {
	// A reset is deleting the profile, and an update is replacing the solver it has just stopped.
	if (resetting || updateInstalling(updateStatus)) return false
	if (vault && !vault.isUnlocked() && !background) {
		await safeShowWindow()
		return false
	}
	if (background && !daemonLaunch?.configKey) throw new Error("No protected key is available to restart the solver")
	if (startPromise) return startPromise
	startPromise = (async () => {
		if (!daemonLaunch || !supervisor) throw new Error("The Simplex desktop runtime is not initialized")
		const launch = {
			...daemonLaunch,
			configKey: daemonLaunch.configKey ? Buffer.from(daemonLaunch.configKey) : undefined,
		}
		intentionalStop = false
		supervisor.setStatus({ state: "starting" })
		try {
			await ensureDaemon({ launch })
			await supervisor.pollNow()
			return true
		} catch (error) {
			supervisor.setStatus({ state: "unreachable", detail: errorMessage(error) })
			if (fatal) throw error
			reportActionError("Simplex could not restart the solver", error)
			return false
		} finally {
			launch.configKey?.fill(0)
			startPromise = undefined
		}
	})()
	return startPromise
}

async function waitForStopAccepted(): Promise<void> {
	if (!supervisor) return
	const deadline = Date.now() + STOP_TIMEOUT_MS
	while (Date.now() < deadline) {
		const status = await supervisor.pollNow()
		if (stopRequestAccepted(status)) return
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
	}
	throw new Error(`Simplex did not stop within ${STOP_TIMEOUT_MS / 1_000} seconds`)
}

async function togglePause(): Promise<void> {
	if (vault && !vault.isUnlocked()) return
	if (!daemonLaunch || !supervisor) return
	const action = supervisor.status.state === "paused" ? "resume" : "pause"
	try {
		await sendSolverAction(daemonLaunch.socketPath, action)
		await supervisor.pollNow()
	} catch (error) {
		reportActionError(`Simplex could not ${action} filling`, error)
	}
}

async function stopSolver(): Promise<boolean> {
	if (vault && !vault.isUnlocked()) return false
	if (!daemonLaunch || !supervisor) return false
	intentionalStop = true
	try {
		await sendSolverAction(daemonLaunch.socketPath, "stop")
		await waitForStopAccepted()
		return true
	} catch (error) {
		intentionalStop = false
		reportActionError("Simplex could not stop the solver", error)
		return false
	}
}

async function restartSolver(): Promise<void> {
	if (supervisor?.status.state === "stopping") return
	await startOrAttachSolver(false)
}

async function restartBundledSolver(): Promise<void> {
	if (vault && !vault.isUnlocked()) {
		await safeShowWindow()
		return
	}
	if (!daemonLaunch || !supervisor) return
	const status = await supervisor.pollNow()
	if (status.state === "running" || status.state === "paused" || status.state === "setup") {
		intentionalStop = true
		try {
			await sendSolverAction(daemonLaunch.socketPath, "stop")
			const exited = await waitForSolverExit({
				pid: status.pid,
				probe: () => probeHealth(daemonLaunch!.socketPath),
			})
			if (!exited) throw new Error("The old solver did not finish its graceful shutdown")
		} catch (error) {
			intentionalStop = false
			return reportActionError("Simplex could not restart with its bundled solver", error)
		}
	}
	await startOrAttachSolver(false)
}

/** Stops the solver and installs the downloaded update. Only the operator's click starts it. */
async function installUpdate(): Promise<void> {
	if (!updateCoordinator) throw new Error("Updates are not available in this build")
	await updateCoordinator.install()
}

function toggleLoginItem(): void {
	if (!loginItem) return
	try {
		loginItem.setEnabled(!loginItem.isEnabled())
		refreshNativeUi()
	} catch (error) {
		reportActionError("Simplex could not change launch-at-login", error)
	}
}

async function openPath(path: string, title: string): Promise<void> {
	const failure = await shell.openPath(path)
	if (failure) dialog.showErrorBox(title, failure)
}

async function openDataDirectory(): Promise<void> {
	if (dataDirectory) await openPath(dataDirectory, "Simplex could not open its data directory")
}

async function openCurrentLog(): Promise<void> {
	if (vault && !vault.isUnlocked()) return
	if (!dataDirectory) return
	const path = latestLogPath(dataDirectory)
	if (!path) {
		dialog.showMessageBox({ type: "info", message: "Simplex has not created a log file yet." })
		return
	}
	await openPath(path, "Simplex could not open its current log")
}

function quitApp(): void {
	quitting = true
	app.quit()
}

async function stopAndQuit(): Promise<void> {
	if (await stopSolver()) quitApp()
}

/** The profile must not be deleted under a solver that is still using it. */
async function stopSolverBeforeReset(socketPath: string): Promise<void> {
	if (startPromise) await startPromise.catch(() => false)
	const health = await probeHealth(socketPath)
	if (health.state === "spawnable") return
	if (!("mode" in health)) throw new Error(`The solver could not be reached to stop it (${health.detail})`)
	// Without it, a closed socket is all that says the solver is gone, and the socket closes first.
	if (!health.pid) throw new Error("The solver did not report its process id, so Simplex cannot tell when it has stopped")
	intentionalStop = true
	if (health.state !== "stopping") await sendSolverAction(socketPath, "stop")
	if (!(await waitForSolverExit({ pid: health.pid, probe: () => probeHealth(socketPath) }))) {
		throw new Error("The solver has not finished stopping. Try again once it has drained its orders.")
	}
}

/** What the confirmation says about bid deposits, which are reclaimed from records the reset deletes. */
function depositWarning(bids: number | undefined): string {
	if (bids === 0) return ""
	const held =
		bids === undefined
			? "Simplex could not check whether any bids still hold deposits on Hyperbridge."
			: `${bids} ${bids === 1 ? "bid still holds a deposit" : "bids still hold deposits"} on Hyperbridge.`
	return `${held} Simplex reclaims a deposit by retracting its bid, which it cannot do once the bid's record is deleted.\n\n`
}

function resetState(): Parameters<typeof resetAvailable>[0] {
	return { locked: Boolean(vault && !vault.isUnlocked()), update: updateStatus, resetting }
}

/**
 * A reset that could not be carried out leaves the app as it was, apart from a solver it stopped.
 * A solver the reset paused for its count, and that is still up, is resumed.
 */
async function abandonReset(error: unknown, resume?: { socketPath: string }): Promise<void> {
	resetting = false
	intentionalStop = false
	refreshNativeUi()
	let reported = error
	if (resume) {
		try {
			await sendSolverAction(resume.socketPath, "resume")
		} catch {
			reported = new Error(
				`${errorMessage(error)}. The solver was paused for the reset and could not be resumed; resume it from the menu`,
			)
		}
	}
	reportActionError("Simplex could not reset its configuration", reported)
}

/**
 * Returns Simplex to its first launch: the solver stops, and the next launch deletes the config,
 * the sign-in, the databases and every other file in the data directory.
 */
async function resetConfiguration(): Promise<void> {
	if (!daemonLaunch || !resetAvailable(resetState())) return
	const { socketPath } = daemonLaunch
	const userData = app.getPath("userData")
	// Before anything is paused or stopped: a directory the reset refuses is refused here.
	try {
		assertProfileCanBeReset(userData)
	} catch (error) {
		return reportActionError("Simplex could not reset its configuration", error)
	}
	const choices = { buttons: ["Cancel", "Reset Configuration"], defaultId: 0, cancelId: 0, noLink: true }
	const confirm = (options: Electron.MessageBoxOptions) =>
		mainWindow && !mainWindow.isDestroyed()
			? dialog.showMessageBox(mainWindow, options)
			: dialog.showMessageBox(options)
	const shown = await bidsHoldingDeposits(socketPath)
	const { response } = await confirm({
		...choices,
		type: "warning",
		title: "Reset Configuration",
		message: "Reset the Simplex configuration?",
		detail: `The solver stops and Simplex restarts as it was when first opened. Everything in ${userData} is deleted: the configuration with the solver wallet's key, your sign-in, the order and bid history, paired devices and logs.\n\nIf the wallet's key is not backed up somewhere else, the funds in the wallet are lost.\n\n${depositWarning(shown)}This cannot be undone.`,
	})
	// The dialog can stay open for a long time: an update may have started installing meanwhile.
	if (response !== 1 || !resetAvailable(resetState())) return

	resetting = true
	refreshNativeUi()
	// The solver kept bidding while the dialog was open, so what it said about deposits may be out
	// of date. Bidding is paused before the count is read again, so it cannot rise once more.
	const settled = await settleBidsHoldingDeposits(socketPath)
	if (depositsNeedConfirming(shown, settled.count)) {
		const again = await confirm({
			...choices,
			type: "warning",
			title: "Reset Configuration",
			message:
				settled.count === undefined
					? "Simplex could not count the bids again. Reset anyway?"
					: "More bids hold deposits now. Reset anyway?",
			detail: `${depositWarning(settled.count)}This cannot be undone.`,
		})
		if (again.response !== 1) {
			resetting = false
			refreshNativeUi()
			if (settled.paused) {
				await sendSolverAction(socketPath, "resume").catch((error) =>
					reportActionError("Simplex could not resume the solver", error),
				)
			}
			return
		}
	}
	try {
		await stopSolverBeforeReset(socketPath)
	} catch (error) {
		return abandonReset(error, settled.paused ? { socketPath } : undefined)
	}
	try {
		requestProfileReset(userData)
	} catch (error) {
		// The solver is down, so it cannot be resumed here. A pause is kept across a restart.
		const next = settled.paused ? "restart it from the menu, then resume it" : "restart it from the menu"
		return abandonReset(new Error(`${errorMessage(error)}. The solver has been stopped; ${next}.`))
	}

	// The reset is now certain: the next launch deletes the profile, whatever fails from here on.
	try {
		// Launch-at-login lives outside the data directory, so it is switched off by hand.
		if (loginItem?.supported && loginItem.isEnabled()) loginItem.setEnabled(false)
		// An AppImage must be relaunched from the image, not from its mount, which goes away on exit.
		const executable = loginItemExecutable(process.platform, process.execPath)
		app.relaunch(executable === process.execPath ? undefined : { execPath: executable, args: process.argv.slice(1) })
	} catch (error) {
		reportActionError(
			"Simplex could not restart itself",
			new Error(`${errorMessage(error)}. Open Simplex again to finish the reset.`),
		)
	}
	quitApp()
}

async function createWindow(notificationPath?: string): Promise<void> {
	if (mainWindow && !mainWindow.isDestroyed()) {
		const window = mainWindow
		if (window.isMinimized()) window.restore()
		window.show()
		window.focus()
		await rendererRecovery?.show()
		if (notificationPath && !window.isDestroyed() && !quitting && !installingUpdate) {
			void window
				.loadURL(desktopNotificationUrl(notificationPath))
				.catch((error) => console.error(`Simplex could not open the notification page: ${errorMessage(error)}`))
		}
		return
	}
	if (!supervisor) return
	// An installing update has stopped the solver itself, and the window shows its progress.
	if (
		(!vault || vault.isUnlocked()) &&
		!updateInstalling(updateStatus) &&
		(supervisor.status.state === "stopped" || supervisor.status.state === "unreachable")
	) {
		await dialog.showMessageBox({
			type: "warning",
			title: "Simplex solver is not running",
			message: "The Simplex solver is not running.",
			detail: "Restart it explicitly from the Simplex tray or application menu.",
		})
		return
	}

	const window = new BrowserWindow({
		width: 1280,
		height: 840,
		minWidth: 880,
		minHeight: 640,
		show: false,
		icon: applicationIconPath,
		webPreferences: rendererWebPreferences(app.isPackaged),
	})
	mainWindow = window
	const recovery = new RendererRecovery({
		canRecover: () =>
			!quitting &&
			!installingUpdate &&
			!window.isDestroyed() &&
			!window.webContents.isDestroyed() &&
			window.webContents.isCrashed(),
		reload: () => window.loadURL("simplex://local/"),
		prompt: async () => {
			const result = await dialog.showMessageBox(window, {
				type: "error",
				title: "Simplex dashboard stopped",
				message: "The dashboard stopped again.",
				detail: "Reload the dashboard to try again. The solver runs separately and has not been restarted.",
				buttons: ["Reload dashboard", "Later"],
				defaultId: 0,
				cancelId: 1,
			})
			return result.response === 0
		},
		reportCrash: (error) => recordDesktopDiagnostic("renderer-exit", error),
		report: reportDesktopError,
	})
	rendererRecovery = recovery
	const invalidateMacAccess = () => {
		if (process.platform === "darwin") vault?.cancelPendingAccess()
	}
	window.on("close", (event) => {
		invalidateMacAccess()
		if (quitting || installingUpdate) return
		event.preventDefault()
		window.hide()
	})
	window.once("closed", () => {
		if (mainWindow === window) {
			mainWindow = undefined
			rendererRecovery = undefined
		}
	})
	window.on("hide", invalidateMacAccess)
	window.webContents.on("did-start-navigation", (_event, _url, isSameDocument, isMainFrame) => {
		if (isMainFrame && !isSameDocument) invalidateMacAccess()
	})
	window.webContents.on("render-process-gone", (_event, details) => {
		invalidateMacAccess()
		void recovery.crashed(details.reason, details.exitCode)
	})
	window.once("ready-to-show", () => window.show())
	refreshNativeUi()
	await recovery.loadInitial(() =>
		window.loadURL(notificationPath ? desktopNotificationUrl(notificationPath) : "simplex://local/"),
	)
}

async function showWindow(notificationPath?: string): Promise<void> {
	if (process.platform === "darwin") await app.dock?.show()
	await createWindow(notificationPath)
}

async function safeShowWindow(notificationPath?: string): Promise<void> {
	try {
		await showWindow(notificationPath)
	} catch (error) {
		reportActionError("Simplex could not open its window", error)
	}
}

function createTray(): void {
	if (!supervisor) return
	tray = new Tray(trayImage(supervisor.status))
	if (process.platform === "win32") tray.on("click", () => void safeShowWindow())
	refreshNativeUi()
}

async function prepareDesktop(): Promise<void> {
	dataDirectory = app.getPath("userData")
	const socketPath = socketPathFor(dataDirectory)
	const resources = resourcePaths({
		isPackaged: app.isPackaged,
		resourcesPath: process.resourcesPath,
		packageRoot,
		simplexPackageRoot: app.isPackaged ? packageRoot : await simplexPackageRoot(),
	})
	assertResources(resources)
	const iconPath = join(dirname(resources.ui), "icons", "mobile-logo.svg")
	if (!existsSync(iconPath)) throw new Error(`The Simplex PWA tray icon is missing: ${iconPath}`)
	trayIconDirectory = app.isPackaged
		? join(process.resourcesPath, "desktop", "tray")
		: join(packageRoot, "resources", "tray")
	applicationIconPath = join(trayIconDirectory, "app.png")
	if (!existsSync(applicationIconPath))
		throw new Error(`The Simplex application icon is missing: ${applicationIconPath}`)
	for (const state of TRAY_ICON_STATES) {
		const path = trayIconPath(trayIconDirectory, { state })
		if (!existsSync(path)) throw new Error(`The Simplex ${state} tray icon is missing: ${path}`)
		if (process.platform === "darwin") {
			const retinaPath = trayIconRetinaPath(trayIconDirectory, { state })
			if (!existsSync(retinaPath))
				throw new Error(`The Simplex ${state} Retina tray icon is missing: ${retinaPath}`)
		}
	}
	if (process.platform === "darwin") app.dock?.setIcon(applicationIconPath)
	daemonLaunch = {
		nodePath: resources.node,
		solverPath: resources.solver,
		socketPath,
		dataDir: dataDirectory,
		diagnosticsPath: resources.diagnostics,
		diagnosticLog: recordDesktopDiagnostic,
	}
	vault = new DesktopVault({
		dataDir: dataDirectory,
		passkeys:
			process.platform === "darwin"
				? loadMacNativePasskeys({
						isPackaged: app.isPackaged,
						resourcesPath: process.resourcesPath,
						packageRoot,
						windowHandle: () => {
							if (!mainWindow || mainWindow.isDestroyed())
								throw new Error("Open Simplex before using a passkey.")
							mainWindow.show()
							mainWindow.focus()
							return mainWindow.getNativeWindowHandle()
						},
					})
				: new BrowserPasskeys({ openBrowser: (url) => shell.openExternal(url) }),
		deviceKeyStore,
		needsRestart: async () => {
			// A slow or foreign listener must not hide the login screen; prepare()
			// and start() report it once the user has authenticated.
			const health = await probeHealth(socketPath)
			return "mode" in health && !health.configEncrypted
		},
		prepare: async (restartAllowed) => {
			const health = await probeHealth(socketPath)
			if (health.state === "spawnable" || ("mode" in health && health.configEncrypted)) return
			if (!("mode" in health)) throw new Error(health.detail)
			if (!restartAllowed) throw new Error("Confirm the solver restart to protect your existing config")
			intentionalStop = true
			if (health.state !== "stopping") await sendSolverAction(socketPath, "stop")
			if (!(await waitForSolverExit({ pid: health.pid, probe: () => probeHealth(socketPath) }))) {
				throw new Error("The solver has not finished stopping. Retry once it has drained its orders.")
			}
		},
		start: async (key) => {
			if (resetting) throw new Error("Simplex is being reset")
			if (updateInstalling(updateStatus)) throw new Error("Simplex is installing an update")
			if (startPromise) await startPromise
			const launch = { ...daemonLaunch!, configKey: Buffer.from(key) }
			intentionalStop = false
			try {
				await ensureDaemon({ launch })
				daemonLaunch?.configKey?.fill(0)
				daemonLaunch = launch
				await supervisor?.pollNow()
			} catch (error) {
				if (daemonLaunch !== launch) launch.configKey.fill(0)
				throw error
			}
		},
		onUnlocked: () => {
			notificationClient?.start()
			updateCoordinator?.start()
			refreshNativeUi()
		},
	})
	if (process.platform === "darwin") {
		const cancelPasskey = () => vault?.cancelPendingAccess()
		powerMonitor.on("suspend", cancelPasskey)
		powerMonitor.on("lock-screen", cancelPasskey)
		powerMonitor.on("user-did-resign-active", cancelPasskey)
	}

	await protocol.handle("simplex", (request) =>
		handleSimplexProtocol(request, {
			socketPath,
			uiDistDir: dirname(resources.ui),
			desktopVersion: app.getVersion(),
			access: vault,
			update: { status: () => updateStatus, install: installUpdate },
			onSolverStop: () => {
				intentionalStop = true
			},
		}),
	)
	installSessionSecurity(session.defaultSession, rendererReportingOrigin())
	loginItem = new LoginItemController({
		app,
		platform: process.platform,
		isPackaged: app.isPackaged,
		executable: loginItemExecutable(process.platform, process.execPath),
	})
	const openedAtLogin = loginItem.wasOpenedAtLogin()
	if (openedAtLogin && process.platform === "darwin") app.dock?.hide()
	supervisor = new SolverSupervisor({
		socketPath,
		intervalMs: STATUS_POLL_INTERVAL_MS,
		onChange: onSolverStatusChanged,
	})
	app.setAboutPanelOptions({ applicationName: "Simplex", applicationVersion: app.getVersion() })
	createTray()
	notificationClient = new DesktopNotificationClient({
		socketPath,
		onNotification: (notification) => {
			notifyOperator(notification, () => {
				if (notification.receiptId) notificationClient?.acknowledge(notification.receiptId)
			})
		},
	})
	supervisor.start()
	const metadataPublicKey = updateMetadataPublicKeyFromAppPackage(app.getAppPath())
	const updateAuthenticity = updateAuthenticityForInstallation({
		packaged: app.isPackaged,
		platform: process.platform,
		resourcesPath: process.resourcesPath,
		executablePath: process.execPath,
		expectedMacTeamId: process.platform === "darwin" ? macTeamIdFromAppPackage(app.getAppPath()) : undefined,
		metadataPublicKey,
	})
	if (updateAuthenticity.enabled) {
		updateCoordinator = new UpdateCoordinator({
			updater: autoUpdater,
			packaged: true,
			appVersion: app.getVersion(),
			store: new FileUpdateStore(dataDirectory),
			probeSolver: () => supervisor!.pollNow(),
			// An update stops the solver to install. A reset is already doing that, to delete the profile.
			canRestartSolver: () => Boolean(daemonLaunch?.configKey) && !resetting,
			requestSolverStop: async () => {
				intentionalStop = true
				try {
					await sendSolverAction(socketPath, "stop")
				} catch (error) {
					// The stop was not asked for after all, so a solver that dies later is reported again.
					intentionalStop = false
					throw error
				}
			},
			restartSolver: async () => {
				intentionalStop = false
				quitting = false
				if (!(await startOrAttachSolver(false, true))) throw new Error("Simplex could not restart the solver")
				await safeShowWindow()
			},
			waitForExit: async (pid) => {
				await waitForSolverExit({
					pid,
					timeoutMs: Number.POSITIVE_INFINITY,
					probe: () => probeHealth(socketPath),
				})
			},
			onChange: (next) => {
				updateStatus = next
				installingUpdate = next.state === "installing"
				refreshNativeUi()
			},
			notify: (title, body) => {
				if (!Notification.isSupported()) return
				const notification = new Notification({ title, body })
				notification.on("click", () => void safeShowWindow())
				notification.show()
			},
		})
		autoUpdater.setFeedURL({ ...SIMPLEX_UPDATE_FEED, metadataPublicKey })
		updateStatus = updateCoordinator.status
	} else if (app.isPackaged) {
		console.warn(`Simplex automatic updates are disabled: ${updateAuthenticity.reason}`)
	}
	let hasBackgroundKey = false
	try {
		const key = await vault.backgroundKey()
		if (key) {
			try {
				daemonLaunch = { ...daemonLaunch, configKey: Buffer.from(key) }
				hasBackgroundKey = true
				void startOrAttachSolver(false, true)
					.then((started) => {
						if (started) updateCoordinator?.start()
						else if (openedAtLogin) void safeShowWindow()
					})
					.catch((error) => {
						console.warn(`Simplex could not resume the solver in the background: ${errorMessage(error)}`)
						if (openedAtLogin) void safeShowWindow()
					})
			} finally {
				key.fill(0)
			}
		}
	} catch (error) {
		console.warn(`Simplex needs an interactive unlock before the solver can resume: ${errorMessage(error)}`)
	}
	refreshNativeUi()

	if (!openedAtLogin || !hasBackgroundKey) {
		await createWindow()
	}
}

function reportStartupError(error: unknown): void {
	const message = errorMessage(error)
	console.error(`Simplex could not start: ${message}`)
	reportDesktopError(error)
	dialog.showErrorBox("Simplex could not start", message)
	quitting = true
	void flushDesktopErrorReports().finally(() => app.quit())
}

if (!app.requestSingleInstanceLock()) {
	quitting = true
	app.quit()
} else {
	app.on("web-contents-created", (_event, webContents) => {
		installWebContentsSecurity(
			webContents,
			(url) => shell.openExternal(url),
			() =>
				dialog.showErrorBox("Could not open link", "Simplex could not open this link in your default browser."),
		)
	})
	trackDesktopSession()
	app.on("second-instance", () => void safeShowWindow())
	app.on("activate", () => void safeShowWindow())
	app.on("before-quit", () => {
		quitting = true
		vault?.lock()
		if (!installingUpdate) {
			daemonLaunch?.configKey?.fill(0)
			supervisor?.stop()
			notificationClient?.stop()
			updateCoordinator?.dispose()
		}
		if (powerSaveBlockerId !== undefined && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
			powerSaveBlocker.stop(powerSaveBlockerId)
		}
		powerSaveBlockerId = undefined
	})
	// A closed window leaves the tray and detached solver running on every OS.
	app.on("window-all-closed", () => {})
	app.whenReady()
		.then(() => {
			if (profileResetFailure) throw profileResetFailure
			return prepareDesktop()
		})
		.catch(reportStartupError)
}
