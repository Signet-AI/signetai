import { cp, lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import { IdentityError } from "./auth/organization-store";
import { snapshotDatabase } from "./workspace-conversion-owner";

function within(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function defaultSnapshotRoot(): string {
	return join(homedir(), ".signet", "backups");
}

export async function createConversionSnapshot(agentsDir: string, backupRoot?: string): Promise<string> {
	const source = resolve(agentsDir);
	const root = resolve(backupRoot ?? defaultSnapshotRoot());
	if (!isAbsolute(backupRoot ?? root) || within(source, root))
		throw new IdentityError(400, "conversion_snapshot_invalid", "The snapshot must live outside the workspace");
	const database = resolve(resolveWorkspaceLayout(source).database);
	if (!within(source, database))
		throw new IdentityError(
			409,
			"conversion_snapshot_external_database",
			"The workspace database lives outside the workspace, so Signet cannot snapshot it before converting",
		);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const stamp = new Date().toISOString().replace(/[-:.]/g, "");
	const name = basename(source).replace(/[^a-zA-Z0-9._-]/g, "-") || "workspace";
	let target = join(root, `${name}-${stamp}`);
	for (let attempt = 1; await attemptAsync(() => lstat(target)); attempt += 1)
		target = join(root, `${name}-${stamp}-${attempt}`);
	const skipped = new Set([database, `${database}-wal`, `${database}-shm`, `${database}-journal`]);
	await cp(source, target, {
		recursive: true,
		errorOnExist: true,
		force: false,
		filter: async (path) => {
			if (skipped.has(resolve(path))) return false;
			const info = await lstat(path);
			return info.isFile() || info.isDirectory() || info.isSymbolicLink();
		},
	});
	const copy = join(target, relative(source, database));
	await mkdir(dirname(copy), { recursive: true });
	await snapshotDatabase(copy);
	return target;
}
