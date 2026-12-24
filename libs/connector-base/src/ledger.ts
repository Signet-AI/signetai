import { createHash } from "node:crypto";
import {
	type Stats,
	chmodSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { attempt } from "@signet/core/attempt";
import { configDirectory } from "@signet/core/private-state";
import { isJsonObject } from "./config";
import { atomicWriteText, canonical, lstat } from "./files";
import { capture, removeFile } from "./transaction";
import { denied } from "./workspace-links";

type FileEntry = {
	readonly kind: "file";
	readonly path: string;
	readonly real: string;
	readonly hashes: readonly string[];
	readonly prior: string | null;
};
type LinkEntry = { readonly kind: "link"; readonly path: string; readonly real: string; readonly target: string };
type DirEntry = { readonly kind: "dir"; readonly path: string; readonly real: string };
type Entry = FileEntry | LinkEntry | DirEntry;

export interface LedgerUninstall {
	readonly removed: readonly string[];
	readonly restored: readonly string[];
	readonly kept: readonly string[];
}

export interface LedgerWriteOptions {
	readonly mode?: number;
	readonly write?: (path: string, content: string | Uint8Array, mode?: number) => void;
}

export type LinkOutcome = "linked" | "conflict";

export type Clean = (real: string, text: string, original?: string) => string | null;

type Undone = "removed" | "restored" | "original" | "cleaned" | "kept" | "stuck" | "gone";

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readBytes(path: string): Buffer | null {
	if (!lstat(path)) return null;
	if (statSync(path).isDirectory()) throw new Error(`Cannot read ${path}: it is a folder`);
	return readFileSync(path);
}

function present(real: string): Stats | undefined {
	try {
		return lstat(real);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return undefined;
		throw error;
	}
}

function location(kind: Entry["kind"], path: string): string {
	return kind === "file" ? canonical(path) : join(canonical(dirname(path)), basename(path));
}

function parseEntry(value: unknown): Entry {
	if (isJsonObject(value) && typeof value.path === "string" && typeof value.real === "string") {
		const { kind, path, real, target, hashes, prior } = value;
		if (kind === "dir") return { kind, path, real };
		if (kind === "link" && typeof target === "string") return { kind, path, real, target };
		if (
			kind === "file" &&
			Array.isArray(hashes) &&
			hashes.every((hash) => typeof hash === "string") &&
			(prior === null || typeof prior === "string")
		)
			return { kind, path, real, hashes, prior };
	}
	throw new Error("Connector install ledger has an invalid entry");
}

function privateWrite(path: string, content: string | Uint8Array): void {
	capture(path);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteText(path, content, 0o600);
}

function removeBytecode(dir: string): void {
	const cache = join(dir, "__pycache__");
	if (!lstat(cache)?.isDirectory()) return;
	for (const entry of readdirSync(cache, { withFileTypes: true }))
		if (entry.isFile() && entry.name.endsWith(".pyc")) removeFile(join(cache, entry.name));
	if (readdirSync(cache).length === 0) rmdirSync(cache);
}

function withoutSignetKeys(bytes: Buffer): Buffer {
	return bytes.includes("sig_sk_") ? Buffer.from(bytes.toString("utf-8").replace(/sig_sk_[^\s"'\\]+/g, "")) : bytes;
}

export class InstallLedger {
	private entries: readonly Entry[] = [];
	private owner: string | null = null;
	private recorded = false;
	private readonly dir: string;
	private readonly file: string;
	private readonly backups: string;

	constructor(
		install: string,
		private readonly clean: Clean = (_path, text) => text,
	) {
		this.dir = join(configDirectory(), "connector-installs", install);
		this.file = join(this.dir, "ledger.json");
		this.backups = join(this.dir, "backups");
		for (const folder of [dirname(this.dir), this.dir, this.backups])
			if (lstat(folder) && !statSync(folder).isDirectory())
				throw new Error(`Cannot read the connector install ledger: ${folder} is not a folder`);
		const raw = readBytes(this.file);
		if (raw === null) return;
		const parsed = attempt(() => {
			const value: unknown = JSON.parse(raw.toString("utf-8"));
			if (!isJsonObject(value) || !Array.isArray(value.entries)) return undefined;
			if (value.workspace !== null && typeof value.workspace !== "string") return undefined;
			return { workspace: value.workspace, entries: value.entries.map(parseEntry) };
		});
		if (parsed === undefined) throw this.unusable(this.file);
		this.recorded = true;
		this.owner = parsed.workspace;
		this.entries = parsed.entries;
		for (const entry of this.entries) {
			if (entry.kind !== "file" || entry.prior === null) continue;
			const backup = this.backupPath(entry.real, entry.prior);
			if (!lstat(backup)?.isFile() || digest(readFileSync(backup)) !== entry.prior) throw this.unusable(backup);
		}
	}

	private unusable(file: string): Error {
		return new Error(
			`Cannot use the connector install record: ${file} is missing or damaged. Nothing was changed. Move ${this.dir} away, then try again; Signet then treats this harness as installed without a record`,
		);
	}

	static id(harness: string, home: string): string {
		return `${harness}.${digest(Buffer.from(canonical(resolve(home)))).slice(0, 16)}`;
	}

	get workspace(): string | null {
		return this.owner;
	}

	get unfinished(): readonly string[] {
		return this.entries.map((entry) => entry.path);
	}

	get exists(): boolean {
		return this.recorded;
	}

	ownedBy(workspace: string): boolean {
		return this.owner === null || canonical(resolve(this.owner)) === canonical(resolve(workspace));
	}

	enter(workspace: string): this {
		if (!this.ownedBy(workspace)) {
			this.uninstall();
			if (this.owner !== null)
				throw new Error(`Cannot take over from ${this.owner}: could not read or change ${this.unfinished.join(", ")}`);
		}
		this.owner = workspace;
		return this;
	}

	write(path: string, content: string | Uint8Array, options: LedgerWriteOptions = {}): boolean {
		const real = canonical(path);
		const bytes = Buffer.from(content);
		const current = readBytes(real);
		const entry = this.fileEntry(path, real, current);
		capture(real);
		this.directory(dirname(real));
		this.record({ ...entry, hashes: [...new Set([...entry.hashes, digest(bytes)])] });
		const changed = !current?.equals(bytes);
		if (changed) (options.write ?? atomicWriteText)(real, content, options.mode);
		else if (options.mode !== undefined && (statSync(real).mode & 0o777) !== options.mode)
			chmodSync(real, options.mode);
		this.record({ ...entry, hashes: [digest(bytes)] });
		return changed;
	}

	adopt<T>(path: string, change: () => T): T {
		const real = canonical(path);
		const entry = this.fileEntry(path, real, readBytes(real));
		capture(real);
		this.record(entry);
		const result = change();
		const after = readBytes(real);
		if (after === null && entry.prior === null) this.forget(real);
		else this.record({ ...entry, hashes: after === null ? [] : [digest(after)] });
		return result;
	}

	link(target: string, path: string): LinkOutcome {
		const real = location("link", path);
		const stat = lstat(real);
		capture(real);
		if (stat) {
			if (!stat.isSymbolicLink()) return "conflict";
			const current = readlinkSync(real);
			const entry = this.find(real);
			if (current === target) return "linked";
			if (entry?.kind !== "link" || entry.target !== current) return "conflict";
			this.record({ kind: "link", path, real, target });
			unlinkSync(real);
		} else {
			this.directory(dirname(real));
			this.record({ kind: "link", path, real, target });
		}
		symlinkSync(target, real, process.platform === "win32" ? "junction" : "dir");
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
		for (const entry of this.entries)
			if (entry.kind === "link" && dirname(entry.path) === target && !names.includes(basename(entry.path)))
				this.remove(entry.path);
		const conflicts: string[] = [];
		for (const name of names) {
			const skill = join(source, name);
			if (!statSync(skill, { throwIfNoEntry: false })?.isDirectory()) continue;
			const link = join(target, name);
			if (this.link(skill, link) === "conflict") conflicts.push(link);
		}
		return conflicts;
	}

	remove(path: string): boolean {
		const entry = this.find(canonical(path)) ?? this.find(location("link", path));
		if (!entry) return false;
		const outcome = this.undo(entry);
		if (outcome !== "stuck" && (entry.kind !== "file" || entry.prior === null)) this.forget(entry.real);
		return outcome === "removed" || outcome === "restored";
	}

	uninstall(): LedgerUninstall {
		const done = [...this.entries].reverse().map((entry) => ({ entry, outcome: this.undo(entry) }));
		const paths = (...outcomes: readonly Undone[]): string[] =>
			done.flatMap(({ entry, outcome }) => (outcomes.includes(outcome) ? [entry.path] : []));
		const backups = (returned: boolean): string[] =>
			done.flatMap(({ entry, outcome }) =>
				entry.kind === "file" && entry.prior !== null && ["restored", "original"].includes(outcome) === returned
					? [this.backupPath(entry.real, entry.prior)]
					: [],
			);
		const needed = backups(false);
		this.entries = this.entries.filter((entry) =>
			done.some((item) => item.entry === entry && item.outcome === "stuck"),
		);
		if (this.entries.length === 0) this.owner = null;
		this.persist();
		for (const backup of backups(true)) removeFile(backup);
		const older =
			done.length > 0 &&
			lstat(this.backups) !== undefined &&
			readdirSync(this.backups).some((name) => !needed.includes(join(this.backups, name)));
		return {
			removed: paths("removed"),
			restored: paths("restored", "cleaned"),
			kept: [...paths("cleaned", "kept", "stuck"), ...needed, ...(older ? [this.backups] : [])],
		};
	}

	private undo(entry: Entry): Undone {
		try {
			if (attempt(() => location(entry.kind, entry.path)) !== entry.real) return "kept";
			const stat = present(entry.real);
			if (!stat) return "gone";
			if (entry.kind === "file") return stat.isFile() ? this.undoFile(entry) : "kept";
			if (entry.kind === "link") {
				if (!stat.isSymbolicLink() || readlinkSync(entry.real) !== entry.target) return "kept";
				removeFile(entry.real);
				return "removed";
			}
			if (!stat.isDirectory()) return "kept";
			removeBytecode(entry.real);
			if (readdirSync(entry.real).length > 0) return "gone";
			capture(entry.real);
			rmdirSync(entry.real);
			return "removed";
		} catch (error) {
			if (denied(error)) return entry.kind === "file" ? "stuck" : "kept";
			throw error;
		}
	}

	private undoFile(entry: FileEntry): Undone {
		const current = readFileSync(entry.real);
		const hash = digest(current);
		if (hash === entry.prior) return "original";
		const ours = entry.hashes.includes(hash);
		if (ours && entry.prior === null) {
			removeFile(entry.real);
			return "removed";
		}
		const next = ours ? this.saved(entry) : this.cleaned(entry.real, current, entry);
		if (next === null) return "stuck";
		if (next.equals(current)) return "kept";
		capture(entry.real);
		atomicWriteText(entry.real, next);
		return digest(next) === entry.prior ? "restored" : "cleaned";
	}

	private cleaned(real: string, bytes: Buffer, entry?: Entry): Buffer | null {
		const text = bytes.toString("utf-8");
		const cleaned = this.clean(real, text, this.original(entry));
		if (cleaned === text) return bytes;
		return cleaned === null || !Buffer.from(text).equals(bytes) ? null : Buffer.from(cleaned);
	}

	private original(entry: Entry | undefined): string | undefined {
		if (entry?.kind !== "file") return undefined;
		return this.saved(entry)?.toString("utf-8") ?? "";
	}

	private saved(entry: FileEntry): Buffer | null {
		return entry.prior === null ? null : readBytes(this.backupPath(entry.real, entry.prior));
	}

	private backupPath(real: string, hash: string): string {
		return join(this.backups, `${digest(Buffer.from(real)).slice(0, 16)}.${hash}`);
	}

	private directory(real: string): void {
		if (lstat(real)) return;
		this.directory(dirname(real));
		this.record({ kind: "dir", path: real, real });
		mkdirSync(real, { recursive: true });
	}

	private find(real: string): Entry | undefined {
		return this.entries.find((entry) => entry.real === real);
	}

	private record(next: Entry): void {
		const known = this.find(next.real);
		if (JSON.stringify(known) === JSON.stringify(next)) return;
		this.entries = known ? this.entries.map((entry) => (entry === known ? next : entry)) : [...this.entries, next];
		this.persist();
	}

	private forget(real: string): void {
		this.entries = this.entries.filter((entry) => entry.real !== real);
		this.persist();
	}

	private persist(): void {
		this.recorded = true;
		privateWrite(this.file, `${JSON.stringify({ workspace: this.owner, entries: this.entries }, null, 2)}\n`);
	}

	private fileEntry(path: string, real: string, current: Buffer | null): FileEntry {
		const known = this.find(real);
		const hashes = known?.kind === "file" ? known.hashes : [];
		const prior = known?.kind === "file" ? known.prior : null;
		const same = current === null || [prior, ...hashes].includes(digest(current));
		if (same) return { kind: "file", path, real, hashes, prior };
		const cleaned = this.cleaned(real, current, known);
		if (cleaned === null && known) throw new Error(`Cannot update ${path}: could not parse it`);
		return { kind: "file", path, real, hashes, prior: this.backup(real, cleaned ?? current) };
	}

	private backup(real: string, bytes: Buffer): string {
		const safe = withoutSignetKeys(bytes);
		const hash = digest(safe);
		const target = this.backupPath(real, hash);
		if (!readBytes(target)?.equals(safe)) privateWrite(target, safe);
		return hash;
	}
}
