import { identityModeManagesFiles } from "@signet/core";
import { configuredIdentityMode } from "../../config/workspace-settings";
import { logger } from "../../runtime/logging/logger";
import { inspectGeneratedMemory } from "./generated-memory";
import { projectHarnessIdentities } from "./projection";
import { syncAgentWorkspaces } from "./sync";

async function refreshAgentWorkspaces(workspace: string): Promise<void> {
	if (!identityModeManagesFiles(configuredIdentityMode(workspace))) return;
	await syncAgentWorkspaces({
		agentsDir: workspace,
		onWorkspaceSynced: (name, path) => logger.sync.harness(`openclaw:${name}`, path),
		onError: (name, error) => logger.error("sync", `Failed to sync agent workspace: ${name}`, error),
	});
}

async function refreshHarnesses(workspace: string): Promise<void> {
	const report = await projectHarnessIdentities(workspace, inspectGeneratedMemory);
	for (const path of report.written) logger.sync.harness("identity", path);
	for (const path of report.removed) logger.sync.harness("identity", `cleaned stale generated file: ${path}`);
	for (const path of report.userOwned) logger.warn("sync", `Left ${path} unchanged: Signet did not generate it`);
	for (const { path } of report.otherWorkspace) logger.warn("sync", `Skipped ${path}: installed for another workspace`);
}

export async function refreshIdentityFiles(workspace: string): Promise<void> {
	const [agents] = await Promise.allSettled([refreshAgentWorkspaces(workspace)]);
	const [harnesses] = await Promise.allSettled([refreshHarnesses(workspace)]);
	if (agents.status === "rejected") logger.error("sync", "Failed to sync agent workspaces", agents.reason);
	if (harnesses.status === "rejected")
		logger.error("sync", "Failed to refresh harness identity files", harnesses.reason);
}
