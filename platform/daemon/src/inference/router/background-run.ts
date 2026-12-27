import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { attemptAsync, resolveWorkspacePath, resolveWorkspaceLayout } from "@signet/core";

const DIRECTORY = "acpx-background";

export function backgroundRunDirectory(): string {
	return join(resolveWorkspaceLayout(resolveWorkspacePath().path).runtime, DIRECTORY);
}

async function resolveExisting(path: string): Promise<string> {
	const resolved = await attemptAsync(() => realpath(path));
	const parent = dirname(path);
	return resolved ?? (parent === path ? path : join(await resolveExisting(parent), basename(path)));
}

export async function backgroundRunDirectories(): Promise<readonly string[]> {
	const given = [backgroundRunDirectory(), join(resolveWorkspacePath().path, ".daemon", DIRECTORY)];
	return [...new Set([...given, ...(await Promise.all(given.map(resolveExisting)))])];
}
