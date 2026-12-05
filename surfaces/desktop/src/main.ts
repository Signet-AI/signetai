import { readFile, stat } from "node:fs/promises";
import { extname, normalize, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DesktopWorkspace, RemoteWorkspace } from "./remote-workspace.js";
import { loadWorkspaceSelection, saveWorkspaceSelection } from "./workspace-selection.js";
import { dashboardStylesheet, workspaceHtml } from "./workspace-view.js";
import {
	net,
	BrowserWindow,
	Menu,
	type OpenDialogOptions,
	app,
	dialog,
	ipcMain,
	Tray,
	nativeImage,
	nativeTheme,
	protocol,
	shell,
} from "electron";
import { DaemonManager } from "./daemon-manager.js";
import { checkForDesktopUpdate, configureDesktopUpdates } from "./desktop-updates.js";
import { validateExternalUrl } from "./external-url.js";
import { dashboardRoot, iconPath, preloadPath } from "./paths.js";
import { daemonRouteTarget, isDaemonRouteUrl } from "./protocol-routes.js";
import { DesktopTray } from "./tray.js";
import { trayAccess } from "./tray-data.js";
import { LoginStore } from "@signet/sdk/node";
import { applyDesktopWorkspaceEnv, resolveDesktopWorkspace } from "./workspace.js";
import { applicationMenuTemplate } from "./application-menu.js";
import { installSingleInstanceLock } from "./single-instance.js";
import {
	desktopDashboardUrl,
	findDesktopDeepLink,
	parseDesktopDeepLink,
	type DesktopDeepLinkDestination,
} from "./deep-link.js";

function registerDesktopDeepLink(): void {
	if (process.platform === "linux") return;
	if (process.defaultApp && process.argv[1] !== undefined) {
		app.setAsDefaultProtocolClient("signet", process.execPath, [resolve(process.argv[1])]);
		return;
	}
	app.setAsDefaultProtocolClient("signet");
}

registerDesktopDeepLink();

const hasSingleInstanceLock = installSingleInstanceLock(
	{
		requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
		quit: () => app.quit(),
		onSecondInstance: (listener) => {
			app.on("second-instance", (_event, commandLine) => listener(commandLine));
		},
	},
	(commandLine) => showDashboard(findDesktopDeepLink(commandLine) ?? undefined),
);

const workspace = applyDesktopWorkspaceEnv(resolveDesktopWorkspace());
const daemon = new DaemonManager({ workspacePath: workspace.path });
let selectedWorkspace: DesktopWorkspace | null = null;
let remoteWorkspace: RemoteWorkspace | null = null;
let workspaceWindow: BrowserWindow | null = null;
let remoteTray: Tray | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: DesktopTray | null = null;
let quitting = false;
let daemonStartupError: string | null = null;
let loadedMainWindowUrl: string | null = null;
let pendingDashboardDestination = findDesktopDeepLink(process.argv);
let dashboardDeepLinkGeneration = 0;
let dashboardHasLoaded = false;
let dashboardLoading: Promise<void> | null = null;

function enableGpuRendering(): void {
	if (process.env.SIGNET_DESKTOP_DISABLE_GPU === "1") return;
	if (process.platform === "linux" && process.env.WAYLAND_DISPLAY) {
		app.commandLine.appendSwitch("ozone-platform", "wayland");
		app.commandLine.appendSwitch("enable-features", "UseOzonePlatform");
		app.commandLine.appendSwitch("disable-vulkan");
		app.commandLine.appendSwitch("disable-features", "Vulkan,DefaultANGLEVulkan,VulkanFromANGLE");
	}
	app.commandLine.appendSwitch("enable-gpu-rasterization");
	app.commandLine.appendSwitch("enable-zero-copy");
	app.commandLine.appendSwitch("enable-accelerated-2d-canvas");
}

function usesNativeWindowFrame(): boolean {
	return process.env.SIGNET_DESKTOP_NATIVE_FRAME === "1";
}

function windowTitleBarStyle(): "hidden" | "hiddenInset" | undefined {
	if (usesNativeWindowFrame()) return undefined;
	if (process.platform === "darwin") return "hiddenInset";
	if (process.platform === "win32" || process.platform === "linux") return "hidden";
	return undefined;
}

type WindowTheme = "light" | "dark";

const TITLE_BAR_OVERLAY_PALETTE: Record<WindowTheme, Electron.TitleBarOverlay> = {
	light: { color: "#f2f5f7", symbolColor: "#27313a", height: 56 },
	dark: { color: "#0f1215", symbolColor: "#d6dbe1", height: 56 },
};

function titleBarOverlayForTheme(theme: WindowTheme): Electron.TitleBarOverlay {
	return TITLE_BAR_OVERLAY_PALETTE[theme];
}

function windowTitleBarOverlay(): Electron.TitleBarOverlay | undefined {
	if (usesNativeWindowFrame()) return undefined;
	if (process.platform === "win32" || process.platform === "linux") {
		return titleBarOverlayForTheme(nativeTheme.shouldUseDarkColors ? "dark" : "light");
	}
	return undefined;
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

function dashboardFile(url: string): string {
	const parsed = new URL(url);
	const rel = normalize(decodeURIComponent(parsed.pathname === "/" ? "/index.html" : parsed.pathname)).replace(
		/^[/\\]+/,
		"",
	);
	const root = dashboardRoot();
	const file = normalize(`${root}${sep}${rel}`);
	const back = relative(root, file);
	if (back.startsWith("..") || back === ".." || back.includes(`${sep}..${sep}`)) {
		throw new Error("Invalid dashboard path");
	}
	return file;
}

let localLogin: LoginStore | null = null;
function localCredential(): Promise<string | null> {
	localLogin ??= new LoginStore(new URL(daemon.baseUrl).origin);
	return localLogin.accessToken();
}

async function proxyDaemonRoute(request: Request, credentialed = false): Promise<Response> {
	if (remoteWorkspace) {
		const response = await remoteWorkspace.proxy(request);
		if (new URL(request.url).pathname === "/api/auth/logout" && response.ok) {
			dashboardHasLoaded = false;
			showDashboard();
		}
		return response;
	}
	if (!selectedWorkspace) return Response.json({ error: "Workspace is not ready" }, { status: 503 });
	const target = daemonRouteTarget(daemon.baseUrl, request.url);
	const headers = new Headers(request.headers);
	headers.delete("host");
	headers.delete("origin");
	if (credentialed) {
		const access = await trayAccess(daemon.baseUrl, localCredential);
		if (access.kind === "signed-out")
			return Response.json(
				{ error: "Sign in on this machine with signet login", reason: "missing_credential" },
				{ status: 401 },
			);
		if (access.kind === "signed-in") headers.set("authorization", `Bearer ${access.token}`);
	}
	const body =
		request.method === "GET" || request.method === "HEAD"
			? undefined
			: await request.arrayBuffer().catch(() => undefined);

	try {
		return await fetch(target, {
			method: request.method,
			headers,
			body,
			redirect: "manual",
			signal: request.signal,
		});
	} catch (err) {
		return Response.json({ error: "Failed to reach Signet daemon", detail: errorMessage(err) }, { status: 502 });
	}
}

async function registerDashboardProtocol(): Promise<void> {
	protocol.handle("app", async (request) => {
		if (new URL(request.url).host !== "signet") return new Response("Unknown application origin", { status: 403 });
		if (new URL(request.url).pathname === "/desktop/workspaces")
			return new Response(
				workspaceHtml(dashboardStylesheet(await readFile(resolve(dashboardRoot(), "index.html"), "utf8"))),
				{
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-security-policy":
							"default-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'",
					},
				},
			);
		if (isDaemonRouteUrl(request.url)) return proxyDaemonRoute(request);

		let file = dashboardFile(request.url);
		const info = await stat(file).catch(() => null);
		if (!info?.isFile()) file = `${dashboardRoot()}${sep}index.html`;
		const response = await net.fetch(pathToFileURL(file).toString());
		return new Response(response.body, {
			headers: { "content-type": MIME[extname(file)] ?? "application/octet-stream" },
			status: response.status,
			statusText: response.statusText,
		});
	});
}

function focusedWindow(): BrowserWindow | null {
	return BrowserWindow.getFocusedWindow() ?? mainWindow;
}

function lockNativeZoom(win: BrowserWindow): void {
	win.webContents.setZoomFactor(1);
	win.webContents.on("zoom-changed", (event) => {
		event.preventDefault();
		win.webContents.setZoomFactor(1);
	});
	win.webContents.on("did-finish-load", () => win.webContents.setZoomFactor(1));
}

function setWindowTheme(theme: WindowTheme): void {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (usesNativeWindowFrame()) return;
	if (process.platform !== "win32" && process.platform !== "linux") return;
	mainWindow.setTitleBarOverlay(titleBarOverlayForTheme(theme));
}

function createMainWindow(): BrowserWindow {
	if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

	mainWindow = new BrowserWindow({
		width: 1200,
		height: 800,
		minWidth: 800,
		minHeight: 600,
		show: true,
		frame: true,
		titleBarStyle: windowTitleBarStyle(),
		titleBarOverlay: windowTitleBarOverlay(),
		title: "Signet",
		backgroundColor: "#0f0f0f",
		webPreferences: {
			preload: preloadPath(),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	lockNativeZoom(mainWindow);

	mainWindow.webContents.on("will-navigate", (event, url) => {
		if (!url.startsWith("app://signet/")) event.preventDefault();
	});
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("http://") || url.startsWith("https://")) {
			shell.openExternal(url).catch(() => undefined);
		}
		return { action: "deny" };
	});

	mainWindow.on("close", (event) => {
		if (quitting) return;
		event.preventDefault();
		mainWindow?.hide();
	});
	mainWindow.on("closed", () => {
		mainWindow = null;
		loadedMainWindowUrl = null;
		dashboardHasLoaded = false;
	});

	return mainWindow;
}

function showDashboard(destination?: DesktopDeepLinkDestination): void {
	if (destination === "auth-complete") {
		if (app.isReady() && remoteWorkspace) showWorkspaceWindow();
		return;
	}
	if (destination !== undefined) {
		pendingDashboardDestination = destination;
		dashboardDeepLinkGeneration += 1;
	}
	if (!app.isReady() || !hasSingleInstanceLock) return;

	const win = createMainWindow();
	loadStartupWindow(win);
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
	if (dashboardLoading !== null || (dashboardHasLoaded && pendingDashboardDestination === null)) return;

	const generation = dashboardDeepLinkGeneration;
	dashboardLoading = showDashboardReady(win).finally(() => {
		dashboardLoading = null;
		if (pendingDashboardDestination !== null && dashboardDeepLinkGeneration !== generation) showDashboard();
	});
}

async function showDashboardReady(win: BrowserWindow): Promise<void> {
	await prepareDaemonForDashboard();
	const generation = dashboardDeepLinkGeneration;
	const destination = pendingDashboardDestination ?? "dashboard";
	const loaded = await loadMainWindow(win, destination);
	if (!loaded) return;
	dashboardHasLoaded = true;
	if (generation === dashboardDeepLinkGeneration) pendingDashboardDestination = null;
}

async function prepareDaemonForDashboard(): Promise<void> {
	try {
		if (!selectedWorkspace) throw new Error("Workspace is not ready");
		await selectedWorkspace.prepare();
		daemonStartupError = null;
	} catch (err) {
		daemonStartupError = errorMessage(err);
		console.error(err);
	}
}

async function assertDaemonUsable(): Promise<void> {
	try {
		if (!selectedWorkspace) throw new Error("Workspace is not ready");
		await selectedWorkspace.prepare();
		daemonStartupError = null;
	} catch (err) {
		daemonStartupError = errorMessage(err);
		throw err;
	}
}

async function loadMainWindow(win: BrowserWindow, destination: DesktopDeepLinkDestination): Promise<boolean> {
	const signedOut = remoteWorkspace && (await remoteWorkspace.sessionStatus()).state !== "signed-in";
	const url = signedOut
		? "app://signet/desktop/workspaces"
		: daemonStartupError
			? startupErrorUrl(daemonStartupError)
			: desktopDashboardUrl(destination);
	loadedMainWindowUrl = url;
	try {
		await win.loadURL(url);
		return true;
	} catch (err) {
		console.error(daemonStartupError ? "Failed to load startup error" : "Failed to load dashboard", err);
		return false;
	}
}

function loadStartupWindow(win: BrowserWindow): void {
	if (loadedMainWindowUrl) return;
	const url = `data:text/html;charset=utf-8,${encodeURIComponent(startupLoadingHtml())}`;
	loadedMainWindowUrl = url;
	win.loadURL(url).catch((err) => {
		console.error("Failed to load startup window", err);
	});
}

function startupLoadingHtml(): string {
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Signet</title>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f0f0f; color: #f2f2f2; font: 14px ui-monospace, SFMono-Regular, Menlo, monospace; }
main { display: grid; gap: 18px; justify-items: center; }
.mark { width: 84px; height: 84px; border-radius: 24px; background: #151515; display: grid; place-items: center; box-shadow: 0 24px 80px rgba(0,0,0,.45); }
.dot { width: 10px; height: 10px; border-radius: 999px; background: #fff; box-shadow: 20px 0 #fff, 40px 0 #fff, 0 20px #fff, 20px 20px #fff, 40px 20px #fff; }
p { margin: 0; color: #cfcfcf; }
</style>
</head>
<body>
<main>
<div class="mark"><div class="dot"></div></div>
<p>Starting Signet...</p>
</main>
</body>
</html>`;
}

function startupErrorUrl(message: string): string {
	return `data:text/html;charset=utf-8,${encodeURIComponent(startupErrorHtml(message))}`;
}

function startupErrorHtml(message: string): string {
	const safeMessage = escapeHtml(message);
	const safeWorkspace = escapeHtml(workspace.path);
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Signet daemon blocked</title>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f0f0f; color: #f2f2f2; font: 14px ui-monospace, SFMono-Regular, Menlo, monospace; }
main { max-width: 720px; padding: 40px; border: 1px solid #333; background: #151515; box-shadow: 0 24px 80px rgba(0,0,0,.45); }
h1 { margin: 0 0 16px; font-size: 22px; letter-spacing: .08em; text-transform: uppercase; }
p { line-height: 1.6; color: #cfcfcf; }
code { color: #b7ff00; word-break: break-all; }
.error { color: #ff8f8f; white-space: pre-wrap; }
</style>
</head>
<body>
<main>
<h1>Signet daemon blocked</h1>
<p>Signet could not start the local daemon, so the dashboard is unavailable.</p>
<p>Expected workspace: <code>${safeWorkspace}</code></p>
<p class="error">${safeMessage}</p>
<p>Follow the corrective action above, then reopen Signet. If another daemon is using the configured port, stop it or restart it with this workspace.</p>
</main>
</body>
</html>`;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function configureApplicationMenu(): void {
	const template = applicationMenuTemplate(process.platform);
	Menu.setApplicationMenu(template === null ? null : Menu.buildFromTemplate(template));
}

async function quickCapture(content: string): Promise<void> {
	const trimmed = content.trim();
	if (!trimmed) throw new Error("content is required");
	await assertDaemonUsable();
	const response = await proxyDaemonRoute(
		new Request("app://signet/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: trimmed, who: "desktop-capture", importance: 0.7 }),
		}),
		true,
	);
	if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
}

async function searchMemories(query: string, limit?: number): Promise<string> {
	const trimmed = query.trim();
	if (!trimmed) throw new Error("query is required");
	await assertDaemonUsable();
	const response = await proxyDaemonRoute(
		new Request("app://signet/api/memory/recall", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ query: trimmed, limit: limit ?? 10 }),
		}),
		true,
	);
	if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
	return response.text();
}

async function pickDirectory(options?: { title?: string }): Promise<string | null> {
	const win = focusedWindow();
	const dialogOptions: OpenDialogOptions = {
		title: options?.title ?? "Choose folder",
		properties: ["openDirectory"],
	};
	const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
	return result.canceled ? null : (result.filePaths[0] ?? null);
}

async function pickFiles(options?: { title?: string }): Promise<readonly string[] | null> {
	const win = focusedWindow();
	const dialogOptions: OpenDialogOptions = {
		title: options?.title ?? "Choose files",
		properties: ["openFile", "multiSelections"],
	};
	const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
	return result.canceled ? null : result.filePaths;
}

function showWorkspaceWindow(): void {
	if (!app.isReady() || !hasSingleInstanceLock) return;
	if (!workspaceWindow || workspaceWindow.isDestroyed()) {
		workspaceWindow = new BrowserWindow({
			width: 800,
			height: 800,
			title: "Signet workspaces",
			webPreferences: { preload: preloadPath(), contextIsolation: true, nodeIntegration: false, sandbox: true },
		});
		workspaceWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		workspaceWindow.webContents.on("will-navigate", (event, url) => {
			if (url !== "app://signet/desktop/workspaces") event.preventDefault();
		});
		void workspaceWindow.loadURL("app://signet/desktop/workspaces");
	}
	if (workspaceWindow.isMinimized()) workspaceWindow.restore();
	workspaceWindow.show();
	workspaceWindow.focus();
}

function requireWorkspaceSender(event: Electron.IpcMainInvokeEvent): void {
	const frame = event.senderFrame;
	if (
		!frame ||
		frame !== event.sender.mainFrame ||
		frame.url !== "app://signet/desktop/workspaces" ||
		(event.sender !== mainWindow?.webContents && event.sender !== workspaceWindow?.webContents)
	)
		throw new Error("Workspace controls require the desktop workspace screen");
}

function registerIpc(): void {
	ipcMain.handle("desktop:getWorkspace", (event) => {
		requireWorkspaceSender(event);
		return selectedWorkspace?.selection;
	});
	ipcMain.handle("desktop:selectWorkspace", async (event, value: unknown) => {
		requireWorkspaceSender(event);
		await saveWorkspaceSelection(resolve(app.getPath("userData"), "workspace-selection.json"), value);
		app.relaunch();
		app.quit();
	});
	ipcMain.handle("desktop:workspaceStatus", (event) => {
		requireWorkspaceSender(event);
		return remoteWorkspace?.pollSignIn();
	});
	ipcMain.handle("desktop:signIn", (event) => {
		requireWorkspaceSender(event);
		return remoteWorkspace?.signIn();
	});
	ipcMain.handle("desktop:signOut", (event) => {
		requireWorkspaceSender(event);
		return remoteWorkspace?.signOut();
	});
	ipcMain.handle("desktop:openWorkspaces", () => showWorkspaceWindow());
	ipcMain.handle("desktop:startDaemon", async () => {
		selectedWorkspace?.assertLocal();
		const status = await daemon.start();
		daemonStartupError = null;
		return status;
	});
	ipcMain.handle("desktop:stopDaemon", () => {
		selectedWorkspace?.assertLocal();
		return daemon.stop();
	});
	ipcMain.handle("desktop:restartDaemon", async () => {
		selectedWorkspace?.assertLocal();
		const status = await daemon.restart();
		daemonStartupError = null;
		return status;
	});
	ipcMain.handle("desktop:getDaemonStatus", () =>
		remoteWorkspace ? remoteWorkspace.sessionStatus() : daemon.status(),
	);
	ipcMain.handle("desktop:setTitleBarTheme", (_event, theme: unknown) => {
		if (theme !== "light" && theme !== "dark") throw new Error("theme must be light or dark");
		setWindowTheme(theme);
	});
	ipcMain.handle("desktop:openDashboard", () => {
		dashboardHasLoaded = false;
		showDashboard();
	});
	ipcMain.handle("desktop:quickCapture", (_event, content: string) => quickCapture(content));
	ipcMain.handle("desktop:searchMemories", (_event, query: string, limit?: number) => searchMemories(query, limit));
	ipcMain.handle("desktop:pickDirectory", (_event, options?: { title?: string }) => pickDirectory(options));
	ipcMain.handle("desktop:pickFiles", (_event, options?: { title?: string }) => pickFiles(options));
	ipcMain.handle("desktop:openExternal", (_event, url: string) => shell.openExternal(validateExternalUrl(url)));
	ipcMain.handle("desktop:checkForUpdate", () => checkForDesktopUpdate({ showNoUpdateDialog: true }));
	ipcMain.handle("desktop:quit", () => app.quit());
}

enableGpuRendering();

protocol.registerSchemesAsPrivileged([
	{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

app.setName("Signet");

app.on("open-url", (event, value) => {
	event.preventDefault();
	showDashboard(parseDesktopDeepLink(value) ?? undefined);
});

app.whenReady().then(async () => {
	if (!hasSingleInstanceLock) return;
	configureApplicationMenu();
	if (process.platform === "darwin" && app.dock && !app.isPackaged) {
		app.dock.setIcon(iconPath("icon.png"));
	}
	configureDesktopUpdates();
	const selection = await loadWorkspaceSelection(resolve(app.getPath("userData"), "workspace-selection.json"));
	selectedWorkspace = new DesktopWorkspace(selection, daemon);
	if (selection.mode === "organization")
		remoteWorkspace = new RemoteWorkspace(selection.origin, { openExternal: (url) => shell.openExternal(url) });
	await registerDashboardProtocol();
	registerIpc();
	if (remoteWorkspace) {
		remoteTray = new Tray(nativeImage.createFromPath(iconPath("icon.png")));
		remoteTray.setToolTip("Signet: Organization workspace");
		remoteTray.setContextMenu(
			Menu.buildFromTemplate([
				{ label: "Open Dashboard", click: () => showDashboard() },
				{ label: "Workspaces…", click: showWorkspaceWindow },
				{ label: "Quit Signet", click: () => app.quit() },
			]),
		);
		remoteTray.on("click", () => showDashboard());
	} else {
		tray = new DesktopTray(
			daemon,
			showDashboard,
			() => void checkForDesktopUpdate({ showNoUpdateDialog: true }),
			localCredential,
			showWorkspaceWindow,
		);
		tray.start();
	}
	showDashboard();
	setTimeout(() => void checkForDesktopUpdate(), 5000);

	app.on("activate", () => showDashboard());
});

app.on("before-quit", () => {
	quitting = true;
});

app.on("will-quit", () => {
	tray?.stop();
	remoteTray?.destroy();
	daemon.shutdownOwned();
});

app.on("window-all-closed", () => {});
