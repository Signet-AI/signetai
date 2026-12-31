import { createDaemonClient } from "../lib/daemon.js";
import { selectWorkspaceDaemon } from "../lib/organization-target.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";
import type { SetupDeps } from "./setup-types.js";

export async function startSetupDaemon(
	basePath: string,
	connected: readonly string[],
	deps: Pick<SetupDeps, "startDaemon">,
): Promise<void> {
	if (await deps.startDaemon(basePath)) return;
	const harnesses = connected.length > 0 ? ` and connected to ${connected.join(", ")}` : "";
	throw new Error(
		`Could not start Signet. The workspace at ${basePath} is set up${harnesses}, but its daemon is not running. Run signet doctor, then signet daemon start --path ${basePath}.`,
	);
}

export async function openSetupDashboard(
	basePath: string,
	remoteUrl: string | null | undefined,
	destination: "dashboard" | "setup",
): Promise<void> {
	const selection = remoteUrl ? undefined : await selectWorkspaceDaemon(basePath);
	if (selection?.local) {
		const status = await createDaemonClient(selection).fetchDaemonResult<{ agentsDir: string }>("/api/status");
		if (!status.ok)
			throw new Error(`Signet is not ready: ${status.error ?? status.reason}. Run signet doctor, then retry setup.`);
		if (status.data.agentsDir !== basePath)
			throw new Error(
				"Another workspace is running at this address. Stop it or select its workspace before continuing setup.",
			);
	}
	const url = `${remoteUrl ?? selection?.target.url}${destination === "setup" ? "/#setup/personal" : ""}`;
	if (selection?.local && isDesktopWorkspacePath(basePath)) await openDashboardWithDesktopFallback(url, destination);
	else await openUrlWithFallback(url);
}
