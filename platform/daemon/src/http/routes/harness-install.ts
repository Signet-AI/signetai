import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ConnectorRecoveryCapabilities, InstallResult } from "@signet/connector-base";
import type { Hono } from "hono";
import { requirePermission } from "../../auth";
import { inspectHarnessConnector } from "../../harness/health/health";
import type {
	HarnessInstallWorkerEvent,
	HarnessInstallWorkerRequest,
} from "../../harness/install/harness-install-worker";
import { getHarnessLoader, type HarnessAction } from "../../harness/install/registry";
import { resolveEmbeddedWorkerPath } from "../../runtime/update/native-runtime-assets";
import { jsonBody } from "../server/request-body";
import { AGENTS_DIR, CURRENT_VERSION, authConfig } from "./state";

let installing = false;
let cancelInstall: (() => void) | undefined;
let installationClosed: Promise<void> = Promise.resolve();
const INSTALLATION_TIMEOUT_MS = 150_000;
const CANCEL_GRACE_MS = 5_000;

type RecoveryAction = Exclude<HarnessAction, "connect" | "disconnect">;

function actionLabel(action: HarnessAction): string {
	if (action === "disconnect") return "Disconnect";
	if (action === "repair") return "Repair";
	if (action === "reinitialize") return "Reinitialize";
	return "Installation";
}

function harnessInstallWorkerPath(): string {
	const embedded = resolveEmbeddedWorkerPath("harness-install-worker");
	if (embedded !== null) return embedded;
	const directory = dirname(fileURLToPath(import.meta.url));
	const built = join(directory, "harness-install-worker.js");
	return existsSync(built) ? built : join(directory, "../../harness/install/harness-install-worker.ts");
}

function runInstallWorker(
	request: HarnessInstallWorkerRequest,
	label: string,
	signal: AbortSignal,
): Promise<InstallResult> {
	return new Promise<InstallResult>((resolve, reject) => {
		const options = {
			env: { ...process.env, SIGNET_PATH: AGENTS_DIR },
			type: "module",
			workerData: request,
		} as const;
		const worker = new Worker(harnessInstallWorkerPath(), options);
		let grace: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(grace);
			signal.removeEventListener("abort", cancel);
			void worker
				.terminate()
				.catch(() => 0)
				.finally(settle);
		};
		const fail = (message: string) => {
			const prefix = signal.aborted
				? `${label} ${signal.reason?.name === "TimeoutError" ? "timed out" : "cancelled"}. `
				: "";
			finish(() => reject(new Error(`${prefix}${message}`)));
		};
		const cancel = () => {
			worker.postMessage("cancel");
			grace = setTimeout(
				() => fail("Some integration files may have been written; retry to reconcile them."),
				CANCEL_GRACE_MS,
			);
		};
		worker.on("message", (event: HarnessInstallWorkerEvent) => {
			if (event.type === "complete") finish(() => resolve(event.result));
			else fail(event.message);
		});
		worker.once("error", (error: Error) => fail(error.message));
		worker.once("exit", (code: number) => fail(`${label} worker exited with code ${code}.`));
		signal.addEventListener("abort", cancel, { once: true });
	});
}

export async function stopHarnessInstall(): Promise<void> {
	cancelInstall?.();
	await installationClosed;
}
export async function installHarness(
	id: string,
	signal: AbortSignal,
	action: HarnessAction = "connect",
): Promise<InstallResult> {
	const loader = getHarnessLoader(id);
	if (loader === null)
		throw new Error("This agent is configured through signet setup --non-interactive --harness instead.");
	if (installing) throw new Error("An agent installation is already running. Try again when it finishes.");
	installing = true;
	let closed = () => {};
	installationClosed = new Promise<void>((resolve) => {
		closed = resolve;
	});
	const stop = new AbortController();
	cancelInstall = () => stop.abort();
	const cancelled = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(INSTALLATION_TIMEOUT_MS)]);
	try {
		const connector = await loader();
		const request = { id, workspace: AGENTS_DIR, action, version: CURRENT_VERSION, lockHeld: true };
		return await connector.exclusive(() => runInstallWorker(request, actionLabel(action), cancelled), cancelled);
	} finally {
		installing = false;
		cancelInstall = undefined;
		closed();
	}
}

export function registerHarnessInstallRoutes(app: Hono): void {
	for (const action of ["connect", "disconnect"] as const) {
		app.post(`/api/harnesses/:id/${action}`, requirePermission("admin", authConfig), async (c) => {
			const id = c.req.param("id");
			if (getHarnessLoader(id) === null)
				return c.json({ error: "Unsupported agent; use the CLI to configure this integration." }, 400);
			if (installing) return c.json({ error: "Another agent installation is running." }, 409);
			try {
				const result = await installHarness(id, c.req.raw.signal, action);
				return c.json({ success: true, id, action, message: result.message, kept: result.kept ?? [] });
			} catch (error) {
				return c.json({ error: error instanceof Error ? error.message : "Installation failed" }, 500);
			}
		});
	}

	const registerRecoveryRoute = (action: RecoveryAction) => {
		app.post(`/api/harnesses/:id/${action}`, requirePermission("admin", authConfig), async (c) => {
			const id = c.req.param("id");
			if (getHarnessLoader(id) === null) {
				return c.json({ error: "Unsupported agent; use the CLI to configure this integration." }, 400);
			}

			const connector = await inspectHarnessConnector(id, [], new Map(), c.req.raw.signal);
			if (!connector?.available)
				return c.json({ error: connector?.health.message ?? "Connector is unavailable." }, 503);
			const capabilities: ConnectorRecoveryCapabilities = connector.capabilities;
			if (!capabilities[action]) {
				return c.json({ error: `${actionLabel(action)} is not supported by this connector.` }, 400);
			}

			if (action === "reinitialize" && capabilities.reinitializeRequiresConfirmation) {
				let body: unknown = null;
				try {
					body = await jsonBody(c)();
				} catch {}
				if (typeof body !== "object" || body === null || Array.isArray(body) || Reflect.get(body, "confirm") !== true) {
					return c.json(
						{
							error: "Reinitialize requires explicit confirmation because it may update connector-owned configuration.",
							confirmationRequired: true,
						},
						400,
					);
				}
			}

			if (installing) return c.json({ error: "Another connector action is already running." }, 409);
			try {
				const result = await installHarness(id, c.req.raw.signal, action);
				return c.json({
					success: true,
					id,
					action,
					message: result.message,
					warnings: result.warnings ?? [],
				});
			} catch (error) {
				return c.json(
					{
						success: false,
						id,
						action,
						error: error instanceof Error ? error.message : `${actionLabel(action)} failed`,
					},
					500,
				);
			}
		});
	};

	registerRecoveryRoute("repair");
	registerRecoveryRoute("reinitialize");
}
