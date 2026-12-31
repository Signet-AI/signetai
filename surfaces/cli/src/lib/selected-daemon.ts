import { SignetError } from "../../../../libs/sdk/src/errors.js";
import { acquireWorkspaceStartupLock } from "../../../../platform/daemon/src/workspace/startup-lock.js";
import { type createDaemonClient, daemonRequestFailure } from "./daemon.js";
import { sameWorkspace } from "./host-target.js";
import { isWorkspaceInUse } from "./offline-core.js";

type Client = Pick<ReturnType<typeof createDaemonClient>, "url" | "localWorkspace" | "fetchDaemonResult">;

export async function isLocalDaemonStopped(client: Client, workspace: string): Promise<boolean> {
	if (!client.localWorkspace) return false;
	const health = await client.fetchDaemonResult<{ agentsDir?: unknown }>("/health", { timeout: 2000 });
	const owner = health.ok && typeof health.data.agentsDir === "string" ? health.data.agentsDir : null;
	const servesOther = owner !== null && !sameWorkspace(owner, workspace);
	const nothingListens = !health.ok && health.reason === "offline" && health.refused === true;
	if (!servesOther && !nothingListens) return false;
	if (!isWorkspaceInUse(workspace)) return true;
	throw new SignetError(
		`A process is using ${workspace}, but no daemon of that workspace answers at ${client.url}. Nothing was changed.`,
		"daemon_unavailable",
	);
}

export async function requireWorkspaceDaemon(client: Client, workspace: string): Promise<void> {
	const health = await client.fetchDaemonResult<{ agentsDir?: unknown }>("/health");
	if (!health.ok) throw daemonRequestFailure(health, client.url);
	const owner = Reflect.get(Object(health.data), "agentsDir");
	if (typeof owner === "string" && sameWorkspace(owner, workspace)) return;
	throw new SignetError(
		`The daemon at ${client.url} serves ${typeof owner === "string" ? owner : "an unknown workspace"}, not ${workspace}. Nothing was changed. To use that daemon, name it with --url.`,
		"wrong_daemon",
	);
}

export function holdingStoppedWorkspace(workspace: string, create: boolean, use: () => void): void {
	const lock = acquireWorkspaceStartupLock(workspace, create);
	if (lock === null)
		throw new SignetError(`Another process is using ${workspace}. Nothing was changed.`, "workspace_in_use");
	try {
		use();
	} finally {
		lock.release();
	}
}
