import { native, type StartupLock } from "./native.ts";

export type { StartupLock } from "./native.ts";

export const STARTUP_LOCK_UNAVAILABLE = "WORKSPACE_LOCK_UNAVAILABLE";

export function acquireStartupLock(directories: readonly string[], create: string | null): StartupLock | null {
	try {
		return native.acquireStartupLock(directories, create);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw Object.assign(new Error(`Signet cannot lock this workspace: ${reason}`), { code: STARTUP_LOCK_UNAVAILABLE });
	}
}
