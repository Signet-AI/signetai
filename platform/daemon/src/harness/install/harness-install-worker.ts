import {
	connectHarness,
	connectorRegistryKey,
	disconnectHarness,
	forgetConnection,
	recordConnection,
	type InstallResult,
} from "@signet/connector-base";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { createHarnessConnector, type HarnessAction } from "./registry";

export { HARNESS_INSTALLERS } from "./registry";

export interface HarnessInstallWorkerRequest {
	readonly id: string;
	readonly workspace: string;
	readonly action?: HarnessAction;
	readonly version?: string;
	readonly lockHeld?: boolean;
}

export type HarnessInstallWorkerEvent =
	| { readonly type: "complete"; readonly result: InstallResult }
	| { readonly type: "error"; readonly message: string };

async function installHarness(request: HarnessInstallWorkerRequest, signal?: AbortSignal): Promise<InstallResult> {
	const connector = await createHarnessConnector(request.id, {
		version: request.version,
		openclaw: { configureWorkspace: false, signal },
	});
	if (!connector) throw new Error("Unsupported harness installation");
	const workspace = request.workspace;
	if (!workspace) throw new Error("Missing resolved workspace");
	const action = request.action ?? "connect";
	const key = connectorRegistryKey(request.id);
	const run = async (): Promise<InstallResult> => {
		if (action === "disconnect") {
			const { kept = [] } = await disconnectHarness(connector, workspace, () => forgetConnection(key));
			return { success: true, message: "Signet integration disconnected.", filesWritten: [], kept };
		}
		return connectHarness(
			connector,
			workspace,
			() =>
				action === "repair"
					? connector.repair(workspace)
					: action === "reinitialize"
						? connector.reinitialize(workspace)
						: connector.install(workspace),
			async () => {
				signal?.throwIfAborted();
				await recordConnection(key);
			},
		);
	};
	return request.lockHeld ? connector.underHeldLock(run) : run();
}

export async function runHarnessInstallWorker(
	request?: HarnessInstallWorkerRequest,
	signal?: AbortSignal,
): Promise<InstallResult> {
	const resolvedRequest =
		request ?? ({ id: process.env.SIGNET_INSTALL_HARNESS ?? "", workspace: process.env.SIGNET_PATH ?? "" } as const);
	const result = await installHarness(resolvedRequest, signal);
	if (request === undefined) process.stdout.write(`SIGNET_INSTALL_RESULT ${JSON.stringify(result)}\n`);
	return result;
}

async function runThreadWorker(): Promise<void> {
	if (parentPort === null) throw new Error("harness install worker requires a parent port");
	const cancel = new AbortController();
	parentPort.once("message", () => cancel.abort());
	try {
		const result = await runHarnessInstallWorker(workerData as HarnessInstallWorkerRequest, cancel.signal);
		parentPort.postMessage({ type: "complete", result } satisfies HarnessInstallWorkerEvent);
	} catch (error) {
		parentPort.postMessage({
			type: "error",
			message: error instanceof Error ? error.message : String(error),
		} satisfies HarnessInstallWorkerEvent);
	} finally {
		parentPort.close();
	}
}

if (!isMainThread && parentPort !== null) {
	void runThreadWorker();
}

if (
	isMainThread &&
	process.env.SIGNET_INSTALL_HARNESS &&
	/harness-install-worker\.(ts|js|mjs)$/.test(process.argv[1] ?? "")
) {
	await runHarnessInstallWorker();
}
