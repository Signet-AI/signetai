import {
	resolveWorkspaceLayout,
	resolveWorkspaceLayoutAs,
	WORKSPACE_LAYOUT_V1,
	WORKSPACE_LAYOUT_V2,
} from "@signet/core";
import { acquireStartupLock, type StartupLock } from "@signet/core-binding";

export function acquireWorkspaceStartupLock(root: string, create = true): StartupLock | null {
	const directories = [WORKSPACE_LAYOUT_V1, WORKSPACE_LAYOUT_V2].map(
		(version) => resolveWorkspaceLayoutAs(root, version).runtime,
	);
	return acquireStartupLock(directories, create ? resolveWorkspaceLayout(root).runtime : null);
}
