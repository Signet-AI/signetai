import { resolveWorkspaceLayout, spawnSyncHidden as spawnSync } from "@signet/core";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	statfsSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import { offlineCoreOptions, openOfflineCoreHost } from "./offline-core.js";

export interface GitRemoteState {
	readonly isRepo: boolean;
	readonly origin: string | null;
}

export interface SnapshotResult {
	readonly path: string;
	readonly root: string;
}

interface SnapshotState {
	readonly source: string;
	readonly snapshot: string;
	readonly createdAt: string;
}

const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function readOutput(value: string | Buffer | null): string {
	if (typeof value === "string") {
		return value.trim();
	}
	if (value instanceof Buffer) {
		return value.toString("utf-8").trim();
	}
	return "";
}

function sanitize(name: string): string {
	const trimmed = name.trim().toLowerCase();
	if (trimmed.length === 0) {
		return "workspace";
	}
	return trimmed.replace(/[^a-z0-9._-]+/g, "-");
}

function isWithin(root: string, path: string): boolean {
	const outer = resolve(root);
	const inner = resolve(path);
	if (outer === inner) {
		return true;
	}
	return inner.startsWith(`${outer}${sep}`);
}

function hasSnapshotContents(source: string, snapshot: string): boolean {
	const root = resolve(snapshot);
	const database = relative(root, resolveWorkspaceLayout(root).database);
	if (database.length === 0 || isAbsolute(database) || database === ".." || database.startsWith(`..${sep}`)) {
		return false;
	}
	const identityFiles = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"];
	const required = ["agent.yaml", ...identityFiles.filter((file) => existsSync(join(source, file))), database];
	for (const file of required) {
		if (!existsSync(join(root, file))) {
			return false;
		}
	}

	const sourceGit = existsSync(join(resolve(source), ".git"));
	if (sourceGit && !existsSync(join(root, ".git"))) {
		return false;
	}

	return true;
}

function isFresh(createdAt: string): boolean {
	const stamp = Date.parse(createdAt);
	if (!Number.isFinite(stamp)) {
		return false;
	}
	const age = Date.now() - stamp;
	if (age < 0) {
		return true;
	}
	return age <= SNAPSHOT_MAX_AGE_MS;
}

async function backupSqlite(workspace: string, targetDb: string): Promise<void> {
	const options = offlineCoreOptions(workspace, "read");
	const host = await openOfflineCoreHost(options);
	try {
		const disk = statfsSync(dirname(resolve(targetDb)));
		const result = await host.call("storage.snapshot", {
			freeBytes: disk.bavail * disk.bsize,
			principal: options.principal,
			destination: resolve(targetDb),
			now: options.now,
			budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
		if (host.mode === "online" && result.complete) {
			const admittedRoot = realpathSync(join(workspace, "backups", "core"));
			const artifact = realpathSync(result.snapshotPath);
			if (!artifact.startsWith(`${admittedRoot}${sep}`))
				throw new Error("Snapshot artifact escaped the admitted backup root");
			await cp(artifact, targetDb, { errorOnExist: true, force: false });
		}
		if (!result.complete || (host.mode === "offline" && realpathSync(result.snapshotPath) !== realpathSync(targetDb)))
			throw new Error("Snapshot artifact was not verified at the requested destination");
	} finally {
		await host.close();
	}
}

export function getGitRemoteState(dir: string): GitRemoteState {
	const path = resolve(dir);
	const probe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
		cwd: path,
		encoding: "utf-8",
	});
	const isRepo = probe.status === 0;
	if (!isRepo) {
		return { isRepo: false, origin: null };
	}

	const remote = spawnSync("git", ["remote", "get-url", "origin"], {
		cwd: path,
		encoding: "utf-8",
	});
	if (remote.status !== 0) {
		return { isRepo: true, origin: null };
	}
	const origin = readOutput(remote.stdout);
	if (origin.length === 0) {
		return { isRepo: true, origin: null };
	}
	return { isRepo: true, origin };
}

export function hasOpenClawWorkspaceLink(basePath: string): boolean {
	const target = resolve(basePath);
	const connector = new OpenClawConnector();
	const workspaces = connector.getDiscoveredWorkspacePaths();
	return workspaces.some((path) => resolve(path) === target);
}

export function defaultBackupRoot(basePath?: string): string {
	const primary = join(homedir(), ".signet", "backups");
	if (!basePath) {
		return primary;
	}
	if (!isWithin(resolve(basePath), primary)) {
		return primary;
	}
	const fallback = join(homedir(), ".signet-backups");
	if (!isWithin(resolve(basePath), fallback)) {
		return fallback;
	}
	return join(tmpdir(), "signet-backups");
}

function snapshotStatePath(basePath: string): string {
	return join(resolveWorkspaceLayout(resolve(basePath)).runtime, "workspace-protection.json");
}

function legacySnapshotStatePath(basePath: string): string {
	return join(resolve(basePath), ".signet-workspace-protection.json");
}

export async function createWorkspaceSnapshot(basePath: string, backupRoot?: string): Promise<SnapshotResult> {
	const requestedRoot = resolve(backupRoot ?? defaultBackupRoot(basePath));
	const source = realpathSync(resolve(basePath));
	if (isWithin(source, requestedRoot)) throw new Error(`Backup root must be outside workspace: ${requestedRoot}`);
	mkdirSync(requestedRoot, { recursive: true });
	const root = realpathSync(requestedRoot);
	if (isWithin(source, root)) throw new Error(`Backup root must be outside workspace: ${root}`);

	const stamp = new Date().toISOString().replace(/[-:.]/g, "");
	const dir = sanitize(basename(source));
	const target = mkdtempSync(join(root, `${dir}-${stamp}-`));

	try {
		for (const entry of readdirSync(source))
			cpSync(join(source, entry), join(target, entry), {
				recursive: true,
				errorOnExist: true,
				force: false,
				filter: (path) => {
					const database = resolveWorkspaceLayout(source).database;
					return (
						!isWithin(join(source, "backups", "core"), path) &&
						![database, `${database}-wal`, `${database}-shm`, `${database}.core.lock`].includes(resolve(path))
					);
				},
			});

		const sourceDb = resolveWorkspaceLayout(source).database;
		if (existsSync(sourceDb)) {
			if (!isWithin(source, sourceDb)) {
				throw new Error(
					`Workspace database is externally managed and cannot be included in this snapshot: ${sourceDb}`,
				);
			}
			const targetDb = resolveWorkspaceLayout(target).database;
			if (!isWithin(target, targetDb)) {
				throw new Error(`Snapshot database path escapes the snapshot workspace: ${targetDb}`);
			}
			mkdirSync(dirname(targetDb), { recursive: true });
			rmSync(targetDb, { force: true });
			rmSync(`${targetDb}-wal`, { force: true });
			rmSync(`${targetDb}-shm`, { force: true });
			await backupSqlite(source, targetDb);
		}

		if (!existsSync(target)) {
			throw new Error(`Snapshot copy failed: ${target}`);
		}
	} catch (error) {
		rmSync(target, { recursive: true, force: true });
		throw error;
	}

	return { path: target, root };
}

function readSnapshotState(basePath: string): SnapshotState | null {
	const next = snapshotStatePath(basePath);
	const legacy = legacySnapshotStatePath(basePath);
	const file = existsSync(next) ? next : legacy;
	if (!existsSync(file)) {
		return null;
	}
	try {
		const raw = JSON.parse(readFileSync(file, "utf-8"));
		if (typeof raw !== "object" || raw === null) {
			return null;
		}
		const source = "source" in raw ? raw.source : null;
		if (typeof source !== "string" || source.trim().length === 0) {
			return null;
		}
		const snapshot = "snapshot" in raw ? raw.snapshot : null;
		if (typeof snapshot !== "string" || snapshot.trim().length === 0) {
			return null;
		}
		const createdAt = "createdAt" in raw ? raw.createdAt : null;
		if (typeof createdAt !== "string" || createdAt.trim().length === 0) {
			return null;
		}
		return {
			source: resolve(source),
			snapshot: resolve(snapshot),
			createdAt: createdAt.trim(),
		};
	} catch {
		return null;
	}
}

export function saveSnapshotProtection(basePath: string, snapshotPath: string): void {
	const state: SnapshotState = {
		source: resolve(basePath),
		snapshot: resolve(snapshotPath),
		createdAt: new Date().toISOString(),
	};
	const file = snapshotStatePath(basePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
	rmSync(legacySnapshotStatePath(basePath), { force: true });
}

export function getSnapshotProtection(basePath: string): string | null {
	const state = readSnapshotState(basePath);
	if (!state) {
		return null;
	}
	if (state.source !== resolve(basePath)) {
		return null;
	}
	if (!isFresh(state.createdAt)) {
		return null;
	}
	if (!existsSync(state.snapshot)) {
		return null;
	}
	if (isWithin(resolve(basePath), state.snapshot)) {
		return null;
	}
	if (!hasSnapshotContents(resolve(basePath), state.snapshot)) {
		return null;
	}
	return state.snapshot;
}

export function setOriginRemote(dir: string, url: string): void {
	const path = resolve(dir);
	let state = getGitRemoteState(path);
	if (!state.isRepo) {
		const init = spawnSync("git", ["init"], {
			cwd: path,
			encoding: "utf-8",
		});
		if (init.status !== 0) {
			throw new Error(readOutput(init.stderr) || `Failed to initialize git repository: ${path}`);
		}
		state = getGitRemoteState(path);
	}
	if (state.origin) {
		const set = spawnSync("git", ["remote", "set-url", "origin", url], {
			cwd: path,
			encoding: "utf-8",
		});
		if (set.status === 0) {
			return;
		}
		throw new Error(readOutput(set.stderr) || "Failed to update origin remote");
	}

	const add = spawnSync("git", ["remote", "add", "origin", url], {
		cwd: path,
		encoding: "utf-8",
	});
	if (add.status === 0) {
		return;
	}
	throw new Error(readOutput(add.stderr) || "Failed to add origin remote");
}
