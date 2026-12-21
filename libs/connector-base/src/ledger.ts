import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { isJsonObject } from "./config";
import { exclusive } from "./lock";
import { capture, inTransaction, transaction } from "./transaction";
import { denied } from "./workspace-links";
import { atomicWriteText } from "./files";

type FileEntry = { readonly kind: "file"; readonly path: string; readonly hash: string; readonly prior: string | null };
type LinkEntry = { readonly kind: "link"; readonly path: string; readonly target: string };
type DirEntry = { readonly kind: "dir"; readonly path: string };
type Entry = FileEntry | LinkEntry | DirEntry;

export interface LedgerUninstall {
	readonly removed: readonly string[];
	readonly restored: readonly string[];
	readonly kept: readonly string[];
}

export interface LedgerWriteOptions {
	readonly mode?: number;
	readonly write?: (path: string, content: string | Uint8Array) => void;
	readonly backup?: (prior: Buffer) => string | Uint8Array;
	readonly signet?: readonly string[];
}

export type LinkOutcome = "linked" | "conflict";

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readBytes(path: string): Buffer | null {
	try {
		return readFileSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function lstat(path: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function parseEntry(value: unknown): Entry {
	if (isJsonObject(value) && typeof value.path === "string") {
		if (value.kind === "dir") return { kind: "dir", path: value.path };
		if (value.kind === "link" && typeof value.target === "string")
			return { kind: "link", path: value.path, target: value.target };
		if (
			value.kind === "file" &&
			typeof value.hash === "string" &&
			(value.prior === null || typeof value.prior === "string")
		)
			return { kind: "file", path: value.path, hash: value.hash, prior: value.prior };
	}
	throw new Error("Connector install ledger has an invalid entry");
}

function privateWrite(path: string, content: string | Uint8Array): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, content, { mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

export type PreviousInstall =
	| { readonly kind: "none" }
	| { readonly kind: "found"; readonly workspace: string }
	| { readonly kind: "unknown"; readonly reason: string };

function canonical(home: string): string {
	return lstat(home) ? realpathSync(home) : resolve(home);
}

function pointer(key: string, home: string): string {
	const id = digest(Buffer.from(canonical(home))).slice(0, 16);
	return join(signetConfigDir(), "connector-installs", `${ledgerKey(key)}.${id}.json`);
}

function signetConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const appData = env.APPDATA?.trim();
	if (process.platform === "win32" && appData) return join(appData, "signet");
	return join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".config", "signet");
}

export function ledgerKey(value: string): string {
	return /^[a-z0-9][a-z0-9.-]{0,63}$/.test(value) ? value : digest(Buffer.from(value)).slice(0, 32);
}

export class InstallLedger {
	private entries: Entry[];
	private readonly file: string;
	private readonly backups: string;

	private constructor(dir: string, key: string) {
		this.file = join(dir, `${key}.json`);
		this.backups = join(dir, `${key}.backups`);
		const raw = readBytes(this.file);
		if (raw === null) {
			this.entries = [];
			return;
		}
		const parsed: unknown = JSON.parse(raw.toString("utf-8"));
		if (!isJsonObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries))
			throw new Error(`Connector install ledger is unreadable: ${this.file}`);
		this.entries = parsed.entries.map(parseEntry);
	}

	static open(workspace: string, key: string): InstallLedger {
		return new InstallLedger(InstallLedger.dir(workspace), ledgerKey(key));
	}

	static transaction<T>(workspace: string, key: string, track: readonly string[], run: () => Promise<T>): Promise<T> {
		return InstallLedger.exclusive(workspace, key, () =>
			transaction([join(InstallLedger.dir(workspace), `${ledgerKey(key)}.json`), ...track], run),
		);
	}

	static exclusive<T>(workspace: string, key: string, run: () => Promise<T>): Promise<T> {
		const dir = InstallLedger.dir(workspace);
		if (!lstat(workspace)) return run();
		return exclusive(join(dir, `${ledgerKey(key)}.lock`), run);
	}

	static current(key: string, home: string): PreviousInstall {
		const raw = readBytes(pointer(key, home));
		if (raw === null) return { kind: "none" };
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString("utf-8"));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			return { kind: "unknown", reason: error.message };
		}
		if (!isJsonObject(parsed) || typeof parsed.workspace !== "string" || parsed.home !== canonical(home))
			return { kind: "unknown", reason: "the record does not name a workspace for this harness home" };
		return { kind: "found", workspace: parsed.workspace };
	}

	static claim(key: string, home: string, workspace: string): void {
		const path = pointer(key, home);
		const missing: string[] = [];
		for (let dir = dirname(path); lstat(dir) === null; dir = dirname(dir)) missing.unshift(dir);
		for (const dir of missing) capture(dir);
		capture(path);
		privateWrite(path, `${JSON.stringify({ workspace, home: canonical(home) })}\n`);
	}

	static vacate(key: string, home: string, workspace: string): void {
		const previous = InstallLedger.current(key, home);
		if (previous.kind !== "found" || previous.workspace !== workspace) return;
		const path = pointer(key, home);
		capture(path);
		rmSync(path, { force: true });
		for (const dir of [dirname(path), dirname(dirname(path))]) {
			if (!lstat(dir)?.isDirectory() || readdirSync(dir).length > 0) return;
			capture(dir);
			rmdirSync(dir);
		}
	}

	private static dir(workspace: string): string {
		return join(resolveWorkspaceLayout(workspace).runtime, "connectors");
	}

	paths(): readonly string[] {
		return this.entries.map((entry) => entry.path);
	}

	write(path: string, content: string | Uint8Array, options: LedgerWriteOptions = {}): boolean {
		const bytes = Buffer.from(content);
		const hash = digest(bytes);
		const current = readBytes(path);
		const entry = this.find(path);
		const prior =
			entry?.kind === "file" && current !== null && digest(current) === entry.hash
				? entry.prior
				: current === null ||
						(options.signet !== undefined &&
							(current.equals(bytes) || options.signet.some((marker) => current.includes(marker))))
					? null
					: this.backup(options.backup ? Buffer.from(options.backup(current)) : current);
		this.directory(dirname(path));
		capture(path);
		this.record({ kind: "file", path, hash, prior });
		if (current?.equals(bytes)) {
			if (options.mode !== undefined && (statSync(path).mode & 0o777) !== options.mode) chmodSync(path, options.mode);
			return false;
		}
		if (options.write) options.write(path, content);
		else atomicWriteText(path, content, options.mode);
		return true;
	}

	adopt<T>(path: string, change: () => T): T {
		const current = readBytes(path);
		const entry = this.find(path);
		const prior =
			entry?.kind === "file" && current !== null && digest(current) === entry.hash
				? entry.prior
				: current === null
					? null
					: this.backup(current);
		capture(path);
		if (current !== null) this.record({ kind: "file", path, hash: digest(current), prior });
		const result = change();
		const after = readBytes(path);
		if (after !== null) this.record({ kind: "file", path, hash: digest(after), prior });
		return result;
	}

	link(target: string, path: string): LinkOutcome {
		const stat = lstat(path);
		if (stat) {
			if (!stat.isSymbolicLink()) return "conflict";
			const current = readlinkSync(path);
			if (current !== target) {
				const entry = this.find(path);
				if (entry?.kind !== "link" || entry.target !== current) return "conflict";
				capture(path);
				this.record({ kind: "link", path, target });
				unlinkSync(path);
				symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
				return "linked";
			}
			this.record({ kind: "link", path, target });
			return "linked";
		}
		this.directory(dirname(path));
		capture(path);
		this.record({ kind: "link", path, target });
		symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
		return "linked";
	}

	linkSkills(source: string, target: string): readonly string[] {
		if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) return [];
		const current = lstat(target);
		if (!current?.isDirectory()) return this.link(source, target) === "conflict" ? [target] : [];
		let names: string[];
		try {
			names = readdirSync(source);
		} catch (error) {
			if (denied(error)) return [];
			throw error;
		}
		const conflicts: string[] = [];
		for (const name of names) {
			const skill = join(source, name);
			if (!statSync(skill, { throwIfNoEntry: false })?.isDirectory()) continue;
			const link = join(target, name);
			if (this.link(skill, link) === "conflict") conflicts.push(link);
		}
		return conflicts;
	}

	release(path: string): void {
		if (!lstat(path)) return;
		capture(path);
		this.entries = this.entries.filter((entry) => entry.path !== path);
		this.persist();
		unlinkSync(path);
	}

	remove(path: string): boolean {
		const current = readBytes(path);
		this.entries = this.entries.filter((entry) => entry.path !== path);
		this.persist();
		if (current === null) return false;
		this.backup(current);
		capture(path);
		unlinkSync(path);
		return true;
	}

	uninstall(): LedgerUninstall {
		const removed: string[] = [];
		const restored: string[] = [];
		const kept: string[] = [];
		for (const entry of [...this.entries].reverse()) {
			try {
				capture(entry.path);
				if (entry.kind === "dir") {
					if (lstat(entry.path)?.isDirectory() && readdirSync(entry.path).length === 0) {
						rmdirSync(entry.path);
						removed.push(entry.path);
					}
					continue;
				}
				if (entry.kind === "link") {
					const stat = lstat(entry.path);
					if (!stat) continue;
					if (stat.isSymbolicLink() && readlinkSync(entry.path) === entry.target) {
						unlinkSync(entry.path);
						removed.push(entry.path);
					} else kept.push(entry.path);
					continue;
				}
				const current = readBytes(entry.path);
				if (current === null) continue;
				if (digest(current) !== entry.hash) {
					kept.push(entry.path);
					continue;
				}
				if (entry.prior === null) {
					unlinkSync(entry.path);
					removed.push(entry.path);
					continue;
				}
				const prior = readFileSync(join(this.backups, entry.prior));
				if (digest(prior) !== entry.prior) throw new Error(`Connector backup is corrupt: ${entry.prior}`);
				atomicWriteText(entry.path, prior);
				restored.push(entry.path);
			} catch (error) {
				if (!denied(error)) throw error;
				kept.push(entry.path);
			}
		}
		this.entries = [];
		capture(this.file);
		rmSync(this.file, { force: true });
		if (kept.length === 0 && !inTransaction()) rmSync(this.backups, { recursive: true, force: true });
		return { removed, restored, kept };
	}

	private directory(path: string): void {
		mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
		const missing: string[] = [];
		for (let dir = path; lstat(dir) === null; dir = dirname(dir)) {
			if (dirname(dir) === dir) break;
			missing.unshift(dir);
		}
		for (const dir of missing) {
			capture(dir);
			this.record({ kind: "dir", path: dir });
			if (lstat(dir) === null) mkdirSync(dir);
		}
	}

	private find(path: string): Entry | undefined {
		return this.entries.find((entry) => entry.path === path);
	}

	private record(next: Entry): void {
		const index = this.entries.findIndex((entry) => entry.path === next.path);
		if (index === -1) this.entries.push(next);
		else this.entries[index] = next;
		this.persist();
	}

	private persist(): void {
		privateWrite(this.file, `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`);
	}

	private backup(bytes: Buffer): string {
		const hash = digest(bytes);
		const target = join(this.backups, hash);
		if (readBytes(target)?.equals(bytes)) return hash;
		privateWrite(target, bytes);
		return hash;
	}
}
