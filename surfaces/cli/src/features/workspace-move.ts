import { randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	statfsSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type WorkspaceLayout,
	type WorkspaceLayoutOverrides,
	SecretKeyringError,
	attempt,
	carryLocalSecrets,
	persistWorkspaceLayout,
	readWorkspaceLayoutOverrides,
	resolveAgentConfigFile,
	resolveSqliteJournalConfig,
	resolveWorkspaceLayout,
	serializeWorkspaceLayout,
	workspaceLayoutFromContent,
} from "@signet/core";
import { type CoreHandle, type StartupLock, open } from "@signet/core-binding";
import { readWorkspaceLayoutUpgradeRecord } from "../../../../platform/daemon/src/workspace/layout-upgrade";
import { acquireWorkspaceStartupLock } from "../../../../platform/daemon/src/workspace/startup-lock";

export type WorkspaceMoveStep = "locked" | "staged" | "secrets" | "files" | "database" | "renamed" | "selected";

export interface WorkspaceMoveOptions {
	readonly from: string;
	readonly to: string;
	readonly select: () => void;
	readonly onStep?: (step: WorkspaceMoveStep) => void;
	readonly freeBytes?: (directory: string) => number;
	readonly onKeyringAuthorization?: () => Promise<void>;
	readonly interactive?: boolean;
}

export interface WorkspaceMoveResult {
	readonly copiedFiles: number;
	readonly removedUnfinishedCopy: boolean;
	readonly keptCopies: readonly string[];
}

interface CopyItem {
	readonly from: string;
	readonly to: string;
	readonly kind: "directory" | "file" | "link";
	readonly size: number;
	readonly mode: number;
	readonly atimeMs: number;
	readonly mtimeMs: number;
}

interface MovePlan {
	readonly layout: WorkspaceLayout;
	readonly nextLayout: WorkspaceLayout;
	readonly overrides: WorkspaceLayoutOverrides;
	readonly items: readonly CopyItem[];
	readonly bytes: number;
	readonly fingerprint: string;
}

const STAGING_INFIX = ".signet-move-";
const STAGING_SOURCE = "source";
const STAGING_WORKSPACE = "workspace";
const LAYOUT_FILE = "workspace-layout.json";
const DATABASE_SUFFIXES = ["", "-wal", "-shm", "-journal", ".core.lock"] as const;
const OWNED_DIRECTORIES = ["data", "transcripts", "runtime", "cache", "imports"] as const;
const OVERRIDE_KEYS = ["database", ...OWNED_DIRECTORIES, "files", "secrets", "skills"] as const;
const COPY_BLOCK_BYTES = 4096;
const SPACE_RESERVE_BYTES = 64 * 1024 * 1024;

function relativeInside(root: string, path: string): string | null {
	const rel = relative(root, path);
	if (rel === "") return ".";
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

function physicalPath(path: string): string {
	return existsSync(path) || dirname(path) === path
		? realpathSync(path)
		: join(physicalPath(dirname(path)), basename(path));
}

function nearestDirectory(path: string): string {
	return existsSync(path) ? path : nearestDirectory(dirname(path));
}

function syncPath(path: string, flags: "r" | "r+"): void {
	if (flags === "r" && process.platform === "win32") return;
	const descriptor = openSync(path, flags);
	try {
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

function workspaceBusy(path: string): Error {
	return new Error(
		`A Signet process is using ${path}. Nothing was changed. Stop it with \`signet daemon stop\`, close other Signet commands, and run this command again.`,
	);
}

function lockWorkspace(path: string, create: boolean): StartupLock {
	const lock = acquireWorkspaceStartupLock(path, create);
	if (lock === null) throw workspaceBusy(path);
	return lock;
}

export function withWorkspaceLock(path: string, run: () => void): void {
	const lock = lockWorkspace(path, true);
	try {
		run();
	} finally {
		lock.release();
	}
}

function openSourceDatabase(root: string, path: string): CoreHandle | null {
	if (!existsSync(path)) return null;
	try {
		return open(path, {
			now: new Date().toISOString(),
			networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(path) }).networkFilesystem,
			readonly: true,
			repair: true,
			requireWorkspaceLock: true,
		});
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "WORKSPACE_LOCK")
			throw new Error(`${workspaceBusy(root).message} (${error.message})`, { cause: error });
		throw error;
	}
}

function checkDestination(to: string, destination: string): void {
	const stat = attempt(() => lstatSync(destination));
	if (!stat) return;
	if (!stat.isDirectory()) throw new Error(`${to} exists and is not a directory`);
	const names = readdirSync(destination);
	const mounts = attempt(() => readFileSync("/proc/self/mountinfo", "utf8"))?.split("\n") ?? [];
	const escaped = destination.replace(/[\s\\]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
	const mounted =
		stat.dev !== statSync(dirname(destination)).dev || mounts.some((line) => line.split(" ")[4] === escaped);
	const replaceable = attempt(() => accessSync(dirname(destination), constants.W_OK) ?? true) === true;
	if ((mounted || !replaceable) && names.every((name) => name === "lost+found"))
		throw new Error(
			`${to} cannot be replaced, because ${mounted ? "it is a mount point" : `${dirname(destination)} is not writable`}. Choose a directory inside it, for example ${join(to, "signet")}. Nothing was changed.`,
		);
	if (names.length > 0)
		throw new Error(
			`${to} already contains files (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", ..." : ""}). Signet moves a workspace only to a missing or empty directory. Choose another path. If ${to} is already a complete Signet workspace, add --use-existing to select it without copying.`,
		);
}

function checkConfiguredState(from: string, root: string): void {
	const layout = resolveWorkspaceLayout(from);
	const custom = readWorkspaceLayoutOverrides(from);
	const dangling = (path: string): boolean =>
		!existsSync(path) && (attempt(() => lstatSync(path)) !== undefined || dangling(dirname(path)));
	for (const key of ["data", "database", "transcripts", "runtime", "imports"] as const) {
		const path = layout[key];
		if (existsSync(path) || (key === "imports" && !custom.imports)) continue;
		if (!dangling(path) && (relativeInside(from, path) ?? relativeInside(root, physicalPath(path))) !== null) continue;
		throw new Error(
			`The ${key} path of this workspace does not exist: ${path}. Its disk may not be mounted. Mount it and run this command again. If nothing was ever stored there, remove the link, or the path in ${layout.layoutFile}. Nothing was changed.`,
		);
	}
}

function removeStaging(staging: string): void {
	const unlock = (directory: string): void => {
		chmodSync(directory, 0o700);
		for (const name of readdirSync(directory)) {
			const path = join(directory, name);
			if (lstatSync(path).isDirectory()) unlock(path);
		}
	};
	if (existsSync(staging)) unlock(staging);
	rmSync(staging, { recursive: true, force: true });
}

function removeUnfinishedCopies(
	destination: string,
	source: string,
): Pick<WorkspaceMoveResult, "removedUnfinishedCopy" | "keptCopies"> {
	const parent = dirname(destination);
	const keptCopies: string[] = [];
	let removedUnfinishedCopy = false;
	for (const name of existsSync(parent) ? readdirSync(parent) : []) {
		const staging = join(parent, name);
		if (!name.startsWith(basename(destination) + STAGING_INFIX) || !lstatSync(staging).isDirectory()) continue;
		if (attempt(() => readFileSync(join(staging, STAGING_SOURCE), "utf8")) !== source) continue;
		const stage = join(staging, STAGING_WORKSPACE);
		const lock = attempt(() => acquireWorkspaceStartupLock(stage, false));
		try {
			if (!lock || existsSync(`${resolveWorkspaceLayout(stage).database}.core.lock`)) keptCopies.push(staging);
			else {
				removeStaging(staging);
				removedUnfinishedCopy = true;
			}
		} finally {
			lock?.release();
		}
	}
	return { removedUnfinishedCopy, keptCopies };
}

function planLayout(from: string, root: string, to: string): Pick<MovePlan, "layout" | "nextLayout" | "overrides"> {
	const layout = resolveWorkspaceLayout(from);
	const custom = readWorkspaceLayoutOverrides(from);
	const overrides: WorkspaceLayoutOverrides = {};
	for (const key of OVERRIDE_KEYS) {
		if (!custom[key]) continue;
		const inside = relativeInside(from, layout[key]) ?? relativeInside(root, physicalPath(layout[key]));
		if (inside !== null) overrides[key] = inside;
		else if (key === "files" || key === "skills" || key === "secrets") overrides[key] = layout[key];
	}
	const next = (): WorkspaceLayout =>
		workspaceLayoutFromContent(
			to,
			new TextDecoder().decode(serializeWorkspaceLayout({ version: layout.version, overrides })),
		);
	const name = basename(layout.database);
	if (!overrides.database && basename(next().database) !== name)
		overrides.database = relative(to, join(next().data, name));
	return { layout, nextLayout: next(), overrides };
}

function planMove(from: string, root: string, stage: string, destination: string): MovePlan {
	const { layout, nextLayout, overrides } = planLayout(from, root, stage);
	const databaseDirectory = physicalPath(dirname(layout.database));
	const configured = [
		{ from: root, to: stage },
		...OWNED_DIRECTORIES.filter(
			(key) =>
				relativeInside(from, layout[key]) === null &&
				relativeInside(root, physicalPath(layout[key])) === null &&
				existsSync(layout[key]),
		).map((key) => ({ from: physicalPath(layout[key]), to: nextLayout[key] })),
	];
	const trees = [...new Map(configured.map((tree) => [JSON.stringify([tree.from, tree.to]), tree])).values()];
	const copiedAsTree = (directory: string, target: string, isState: boolean): boolean =>
		trees.some((tree) => tree.from === directory && (!isState || tree.to === target));
	const runtimes = [join(root, ".daemon"), layout.runtime].map(physicalPath);
	const databaseFiles = [layout.database, physicalPath(layout.database)].flatMap((path) =>
		DATABASE_SUFFIXES.map((suffix) => join(physicalPath(dirname(path)), basename(path)) + suffix),
	);
	const secrets = physicalPath(join(root, ".secrets"));
	const skipped = new Set([
		...databaseFiles,
		...runtimes.flatMap((runtime) => ["pid", "logs", "daemon.lock"].map((name) => join(runtime, name))),
		join(secrets, "secrets.enc"),
		join(root, LAYOUT_FILE),
	]);
	const owned = [
		join(root, ".secrets"),
		...[...OWNED_DIRECTORIES.map((key) => layout[key]), dirname(layout.database)].flatMap((path) => {
			const inside = relativeInside(from, path) ?? relativeInside(root, physicalPath(path));
			return inside === null || inside === "." ? [] : [join(root, inside)];
		}),
	];
	const items = new Map<string, CopyItem>();
	const add = (source: string, target: string, kind: CopyItem["kind"], stat = lstatSync(source)): void => {
		const existing = items.get(target);
		if (existing?.kind === "directory" && kind === "directory") return;
		if (existing || target === nextLayout.database)
			throw new Error(
				`${existing?.from ?? layout.database} and ${source} would both arrive at ${relative(stage, target)} in the new workspace. Rename or move one of them, then run this command again.`,
			);
		items.set(target, {
			from: source,
			to: target,
			kind,
			size: kind === "file" ? stat.size : 0,
			mode: stat.mode & 0o777,
			atimeMs: stat.atimeMs,
			mtimeMs: stat.mtimeMs,
		});
	};
	const walk = (
		source: string,
		target: string,
		physical: string,
		isOwned: boolean,
		parents: readonly string[],
	): void => {
		if (parents.includes(physical)) throw new Error(`${source} links back to a directory that contains it`);
		if (relativeInside(physical, destination) !== null)
			throw new Error(
				`${destination} is inside ${physical}, which belongs to the current workspace. Choose another path.`,
			);
		add(source, target, "directory", statSync(source));
		for (const name of readdirSync(source)) {
			const path = join(source, name);
			if (skipped.has(join(physical, name)) || (physical === secrets && /^secrets\.enc\.(?:tmp-|lock)/.test(name)))
				continue;
			const ownedPath = isOwned || owned.includes(path);
			const entry = lstatSync(path);
			const follows = ownedPath || owned.some((directory) => directory.startsWith(path + sep));
			const stat = entry.isSymbolicLink() && follows ? (attempt(() => statSync(path)) ?? entry) : entry;
			if (stat.isSymbolicLink()) add(path, join(target, name), "link", stat);
			else if (stat.isDirectory()) {
				const real = realpathSync(path);
				if (!copiedAsTree(real, join(target, name), owned.includes(path)))
					walk(path, join(target, name), real, ownedPath, [...parents, physical]);
			} else if (stat.isFile()) {
				if (!skipped.has(realpathSync(path))) add(path, join(target, name), "file", stat);
			} else if (!stat.isSocket() && !stat.isFIFO())
				throw new Error(`${path} is not a file, a directory, or a link, so it cannot be copied`);
		}
	};
	for (const tree of trees) walk(tree.from, tree.to, tree.from, tree.from !== root, []);
	if (
		existsSync(databaseDirectory) &&
		relativeInside(from, layout.database) === null &&
		trees.every((tree) => relativeInside(tree.from, databaseDirectory) === null)
	)
		for (const name of readdirSync(databaseDirectory)) {
			const path = join(databaseDirectory, name);
			if (name.startsWith(`${basename(layout.database)}.`) && !skipped.has(path) && statSync(path).isFile())
				add(path, join(dirname(nextLayout.database), name), "file", statSync(path));
		}
	const planned = [...items.values()];
	const databasePath = physicalPath(layout.database);
	const databaseBytes = [databasePath, `${databasePath}-wal`].reduce(
		(sum, path) => sum + (attempt(() => statSync(path).size) ?? 0),
		0,
	);
	const secretStore = attempt(() => statSync(join(secrets, "secrets.enc")));
	return {
		layout,
		nextLayout,
		overrides,
		items: planned,
		bytes: planned.reduce(
			(sum, item) => sum + (Math.ceil(item.size / COPY_BLOCK_BYTES) + 1) * COPY_BLOCK_BYTES,
			databaseBytes,
		),
		fingerprint: JSON.stringify([
			...planned
				.filter((item) => item.kind !== "directory")
				.map((item) => [item.from, item.kind, item.size, item.mtimeMs]),
			[secretStore?.size, secretStore?.mtimeMs],
		]),
	};
}

function checkSpace(plan: MovePlan, to: string, freeBytes: (directory: string) => number): void {
	const required = plan.bytes + SPACE_RESERVE_BYTES;
	const free = freeBytes(nearestDirectory(to));
	if (free >= required) return;
	const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`;
	throw new Error(
		`Not enough space for ${to}: the copy needs ${megabytes(required)}, ${megabytes(free)} are free. Nothing was copied.`,
	);
}

function copyLink(item: CopyItem, from: string, root: string, to: string): void {
	const text = readlinkSync(item.from);
	const target = resolve(realpathSync(dirname(item.from)), text);
	const inside = relativeInside(from, target) ?? relativeInside(root, target);
	const next = inside === null ? target : isAbsolute(text) ? join(to, inside) : text;
	const directory = attempt(() => statSync(item.from).isDirectory()) === true;
	symlinkSync(next, item.to, process.platform === "win32" ? (directory ? "junction" : "file") : undefined);
}

function copyFile(item: CopyItem): void {
	copyFileSync(item.from, item.to, constants.COPYFILE_EXCL);
	chmodSync(item.to, 0o600);
	utimesSync(item.to, item.atimeMs / 1000, item.mtimeMs / 1000);
	syncPath(item.to, "r+");
	chmodSync(item.to, item.mode);
	if (statSync(item.to).size !== item.size)
		throw new Error(`${item.from} changed during the copy. Run this command again.`);
}

function copyItems(plan: MovePlan, from: string, root: string, to: string): number {
	const directories = plan.items.filter((item) => item.kind === "directory");
	for (const item of directories) mkdirSync(item.to, { recursive: true, mode: 0o700 });
	const files = plan.items.filter((item) => item.kind === "file");
	for (const item of files) {
		mkdirSync(dirname(item.to), { recursive: true, mode: 0o700 });
		copyFile(item);
	}
	for (const item of plan.items) if (item.kind === "link") copyLink(item, from, root, to);
	return files.length;
}

function finishDirectories(plan: MovePlan, stage: string): void {
	for (const item of plan.items.filter((entry) => entry.kind === "directory" && entry.to !== stage).reverse()) {
		syncPath(item.to, "r");
		chmodSync(item.to, item.mode);
	}
	syncPath(stage, "r");
}

function snapshotDatabase(database: CoreHandle, source: string, target: string): void {
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	closeSync(openSync(target, "wx", 0o600));
	database.connection().prepare("VACUUM INTO ?").run(target);
	chmodSync(target, (statSync(source).mode & 0o777) | 0o600);
	syncPath(target, "r+");
}

async function carrySecrets(options: WorkspaceMoveOptions, stage: string): Promise<void> {
	try {
		await carryLocalSecrets(options.from, options.to, stage, {
			allowInteraction: options.interactive === true,
			onKeyringAuthorization: options.onKeyringAuthorization,
		});
	} catch (error) {
		if (!(error instanceof SecretKeyringError)) throw error;
		const unreadable = error.state === "missing" || error.state === "corrupt";
		throw new Error(
			unreadable
				? `The system keyring has no valid key for the saved secrets of ${options.from}, so they cannot be carried over. Move ${join(options.from, ".secrets", "secrets.enc")} away, run this command again, and save the secrets anew.`
				: `The key of the saved secrets cannot be carried to ${options.to}: the system keyring is ${error.state} (${error.message}). Unlock the keyring and run this command again.`,
			{ cause: error },
		);
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isCompleteWorkspace(path: string): boolean {
	return resolveAgentConfigFile(path) !== null && existsSync(resolveWorkspaceLayout(path).database);
}
export async function moveWorkspace(options: WorkspaceMoveOptions): Promise<WorkspaceMoveResult> {
	const { from, to } = options;
	const step = options.onStep ?? (() => undefined);
	const root = realpathSync(from);
	const destination = physicalPath(to);
	const parent = dirname(destination);
	const staging = `${destination}${STAGING_INFIX}${randomUUID()}`;
	const stage = join(staging, STAGING_WORKSPACE);
	checkConfiguredState(from, root);
	const held: { release(): void }[] = [lockWorkspace(from, true)];
	try {
		if (readWorkspaceLayoutUpgradeRecord(root)?.state === "in-progress")
			throw new Error(
				`${from} is in the middle of a layout upgrade. Start the daemon once to finish it, then stop it.`,
			);
		const source = resolveWorkspaceLayout(from).database;
		const database = openSourceDatabase(from, source);
		if (database) held.unshift({ release: () => database.close() });
		const plan = planMove(from, root, stage, destination);
		checkDestination(to, destination);
		step("locked");
		const earlier = removeUnfinishedCopies(destination, root);
		checkSpace(
			plan,
			to,
			options.freeBytes ??
				((directory) => {
					const disk = statfsSync(directory);
					return disk.bavail * disk.bsize;
				}),
		);
		const created = mkdirSync(parent, { recursive: true });
		let copiedFiles = database ? 1 : 0;
		try {
			mkdirSync(staging, { mode: 0o700 });
			writeFileSync(join(staging, STAGING_SOURCE), root, { flag: "wx", mode: 0o600 });
			syncPath(join(staging, STAGING_SOURCE), "r+");
			mkdirSync(stage, { mode: 0o700 });
			if (existsSync(plan.layout.layoutFile))
				persistWorkspaceLayout(stage, {
					version: plan.layout.version,
					...(Object.keys(plan.overrides).length > 0 ? { overrides: plan.overrides } : {}),
				});
			held.unshift(lockWorkspace(stage, true));
			step("staged");
			await carrySecrets(options, stage);
			step("secrets");
			copiedFiles += copyItems(plan, from, root, to);
			step("files");
			if (database) snapshotDatabase(database, source, plan.nextLayout.database);
			finishDirectories(plan, stage);
			if (planMove(from, root, stage, destination).fingerprint !== plan.fingerprint)
				throw new Error(
					`Files in ${from} changed during the copy. Close programs that write there and run this command again.`,
				);
			step("database");
			if (process.platform === "win32" && existsSync(destination)) rmdirSync(destination);
			renameSync(stage, destination);
		} catch (error) {
			try {
				removeStaging(staging);
			} catch (failure) {
				throw new Error(`${message(error)} The unfinished copy ${staging} could not be removed: ${message(failure)}`, {
					cause: error,
				});
			}
			for (let path = parent; created && relativeInside(created, path) !== null; path = dirname(path))
				attempt(() => rmdirSync(path));
			throw error;
		}
		try {
			chmodSync(destination, statSync(root).mode & 0o777);
			syncPath(parent, "r");
			removeStaging(staging);
			step("renamed");
			options.select();
		} catch (error) {
			throw new Error(
				`The copy at ${to} is complete, but it was not selected: ${message(error)}. Nothing was removed. ${isCompleteWorkspace(destination) ? `Run \`signet workspace set ${to} --use-existing\` to select it.` : `Delete ${to} and run this command again.`}`,
				{ cause: error },
			);
		}
		step("selected");
		return { copiedFiles, ...earlier };
	} finally {
		for (const lock of held) lock.release();
	}
}
