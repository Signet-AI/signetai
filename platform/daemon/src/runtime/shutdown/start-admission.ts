import { formatWorkspacePreflightError, preflightWorkspace, resolveWorkspacePath } from "@signet/core";
import type { RuntimeConfigSnapshot } from "../../config/memory-config";
import { readStartupConfig } from "../../config/migration";

export function admitDaemonStart(): RuntimeConfigSnapshot {
	const workspace = preflightWorkspace();
	if (workspace.status === "missing" || workspace.status === "incomplete")
		throw new Error(formatWorkspacePreflightError(workspace).replace(/^Signet cannot start: /, ""));
	return readStartupConfig(resolveWorkspacePath().path);
}
