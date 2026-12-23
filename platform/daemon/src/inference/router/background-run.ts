import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { attemptAsync, resolveDefaultBasePath, resolveWorkspaceLayout } from "@signet/core";

const DIRECTORY = "acpx-background";

export function backgroundRunDirectory(): string {
	return join(resolveWorkspaceLayout(resolveDefaultBasePath()).runtime, DIRECTORY);
}

export async function backgroundRunDirectories(): Promise<readonly string[]> {
	const workspace = resolveDefaultBasePath();
	const root = (await attemptAsync(() => realpath(workspace))) ?? workspace;
	const legacy = [join(workspace, ".daemon"), join(root, ".daemon")];
	const parents = [resolveWorkspaceLayout(workspace).runtime, ...legacy];
	const resolved = await Promise.all(parents.map((parent) => attemptAsync(() => realpath(parent))));
	return [...new Set([...parents, ...resolved].flatMap((parent) => (parent ? [join(parent, DIRECTORY)] : [])))];
}

export function claudeProjectFolder(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}
