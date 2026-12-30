import { formatWorkspacePreflightError, preflightWorkspace, resolveWorkspacePath } from "@signet/core";
import type { RuntimeConfigSnapshot } from "../../config/memory-config";
import { readStartupConfig } from "../../config/migration";
import { answerDaemonStartCheck, isDaemonStartCheck } from "./start-check";

export function admitDaemonStart(): RuntimeConfigSnapshot {
	const workspace = preflightWorkspace();
	if (workspace.status === "missing" || workspace.status === "incomplete")
		throw new Error(formatWorkspacePreflightError(workspace).replace(/^Signet cannot start: /, ""));
	return readStartupConfig(resolveWorkspacePath().path);
}

function startRefusal(): string | null {
	try {
		admitDaemonStart();
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

if (isDaemonStartCheck()) answerDaemonStartCheck(startRefusal());
