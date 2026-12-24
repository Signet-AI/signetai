import { createHash } from "node:crypto";
import {
	type Stats,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { attempt } from "@signet/core/attempt";
import { configDirectory } from "@signet/core/private-state";
import { isJsonObject } from "./config";
import { atomicWriteText, followLink, lstat } from "./files";
import { capture, removeFile } from "./transaction";
import { denied } from "./workspace-links";

type FileEntry = {
	readonly kind: "file";
	readonly path: string;
	readonly hash: string | null;
	readonly prior: string | null;
};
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
}

export type LinkOutcome = "linked" | "conflict";

export type Clean = (path: string, text: string, original?: string) => string | null;

type Place = "absent" | "blocked" | "file" | "dir" | "link" | "other";

type Undone = "removed" | "restored" | "cleaned" | "kept" | "stuck" | "gone";

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readBytes(path: string): Buffer | null {
	if (!lstat(path)) return null;
	if (statSync(path).isDirectory()) throw new Error(`Cannot read ${path}: it is a folder`);
	return readFileSync(path);
}

function reach(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code)))
			return undefined;
		throw error;
	}
}

function look(path: string): Place {
	const parent = dirname(path);
	if (parent !== path) {
		const above = look(parent);
		if (above === "absent") return "absent";
		if (above !== "dir" && !reach(parent)?.isDirectory()) return "blocked";
	}
	const stat = lstat(path);
	if (!stat) return "absent";
	if (stat.isSymbolicLink()) return "link";
	if (stat.isDirectory()) return "dir";
	return stat.isFile() ? "file" : "other";
}

function parseEntry(value: unknown): Entry {
	if (isJsonObject(value) && typeof value.path === "string") {
		if (value.kind === "dir") return { kind: "dir", path: value.path };
		if (value.kind === "link" && typeof value.target === "string")
			return { kind: "link", path: value.path, target: value.target };
		if (
			value.kind === "file" &&
			(value.hash === null || typeof value.hash === "string") &&
			(value.prior === null || typeof value.prior === "string")
		)
			return { kind: "file", path: value.path, hash: value.hash, prior: value.prior };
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

function canonical(path: string): string {
	if (reach(path)) return realpathSync(path);
	const parent = dirname(path);
	return parent === path ? path : join(canonical(parent), basename(path));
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
		const parsed: unknown = attempt(() => JSON.parse(raw.toString("utf-8")));
		if (
			!isJsonObject(parsed) ||
			parsed.version !== 1 ||
			(parsed.workspace !== null && typeof parsed.workspace !== "string") ||
			!Array.isArray(parsed.entries)
		)
			throw new Error(`Connector install ledger is unreadable. Move ${this.file} away, then try again`);
		this.recorded = true;
		this.owner = parsed.workspace;
		this.entries = parsed.entries.map(parseEntry);
	}

	static id(harness: string, home: string): string {
		return `${harness}.${digest(Buffer.from(canonical(resolve(home)))).slice(0, 16)}`;
	}

	get workspace(): string | null {
		return this.owner;
	}

	get exists(): boolean {
		return this.recorded;
	}

	ownedBy(workspace: string): boolean {
		return this.owner === null || canonical(resolve(this.owner)) === canonical(resolve(workspace));
	}

	enter(workspace: string): this {
		if (!this.ownedBy(workspace)) {
			const { kept } = this.uninstall();
			if (this.owner !== null)
				throw new Error(`Cannot take over from ${this.owner}: could not read or change ${kept.join(", ")}`);
		}
		this.owner = workspace;
		return this;
	}

	write(file: string, content: string | Uint8Array, options: LedgerWriteOptions = {}): boolean {
		const path = followLink(file);
		const bytes = Buffer.from(content);
		const current = readBytes(path);
		const superseded = this.superseded(path, current);
		const prior = this.prior(path, current);
		capture(path);
		this.directory(dirname(path));
		const previous = this.entries;
		this.record({ kind: "file", path, hash: digest(bytes), prior });
		if (current?.equals(bytes)) {
			if (options.mode !== undefined && (statSync(path).mode & 0o777) !== options.mode) chmodSync(path, options.mode);
			if (superseded !== null) this.reclaim(superseded);
			return false;
		}
		try {
			if (options.write) options.write(path, content);
			else atomicWriteText(path, content, options.mode);
		} catch (error) {
			this.entries = previous;
			this.persist();
			throw error;
		}
		if (superseded !== null) this.reclaim(superseded);
		return true;
	}

	adopt<T>(file: string, change: () => T): T {
		const path = followLink(file);
		const current = readBytes(path);
		const superseded = this.superseded(path, current);
		const prior = this.prior(path, current);
		capture(path);
		this.record({ kind: "file", path, hash: null, prior });
		const result = change();
		const after = readBytes(path);
		if (after === null) this.forget(path);
		else this.record({ kind: "file", path, hash: digest(after), prior });
		if (superseded !== null) this.reclaim(superseded);
		return result;
	}

	link(target: string, path: string): LinkOutcome {
		const stat = lstat(path);
		capture(path);
		if (stat) {
			if (!stat.isSymbolicLink()) return "conflict";
			const current = readlinkSync(path);
			const entry = this.find(path);
			if (current === target) return "linked";
			if (entry?.kind !== "link" || entry.target !== current) return "conflict";
			this.record({ kind: "link", path, target });
			unlinkSync(path);
		} else {
			this.directory(dirname(path));
			this.record({ kind: "link", path, target });
		}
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

	remove(file: string): boolean {
		const path = followLink(file);
		const entry = this.find(path) ?? this.find(file);
		if (!entry) return false;
		const outcome = this.undo(entry, []);
		if (outcome !== "stuck") this.forget(entry.path);
		return outcome === "removed" || outcome === "restored";
	}

	uninstall(): LedgerUninstall {
		const removed: string[] = [];
		const restored: string[] = [];
		const kept: string[] = [];
		const stuck: Entry[] = [];
		const used = new Set<string>();
		for (const entry of this.entries) this.original(entry);
		for (const entry of [...this.entries].reverse()) {
			const outcome = this.undo(entry, kept);
			if (outcome === "removed") removed.push(entry.path);
			if (outcome === "restored" || outcome === "cleaned") restored.push(entry.path);
			if ((outcome === "restored" || outcome === "cleaned") && entry.kind === "file" && entry.prior !== null)
				used.add(entry.prior);
			if (outcome === "cleaned" || outcome === "kept" || outcome === "stuck") kept.push(entry.path);
			if (outcome === "stuck") stuck.unshift(entry);
		}
		this.entries = stuck;
		if (stuck.length === 0) this.owner = null;
		this.persist();
		for (const hash of used) if (!kept.includes(join(this.backups, hash))) this.reclaim(hash);
		return { removed, restored, kept };
	}

	private reclaim(hash: string): void {
		if (this.entries.some((entry) => entry.kind === "file" && entry.prior === hash)) return;
		const backup = join(this.backups, hash);
		if (existsSync(backup)) removeFile(backup);
	}

	private superseded(path: string, current: Buffer | null): string | null {
		const entry = this.find(path);
		if (entry?.kind !== "file" || entry.prior === null || current === null) return null;
		const cleaned = this.cleaned(path, current, entry);
		return cleaned === null || cleaned.equals(current) ? null : entry.prior;
	}

	private undo(entry: Entry, kept: string[]): Undone {
		try {
			const found = look(entry.path);
			if (entry.kind === "file") return this.undoFile(entry, found, kept);
			if (found === "absent") return "gone";
			if (found !== entry.kind) return "kept";
			if (entry.kind === "link") {
				if (readlinkSync(entry.path) !== entry.target) return "kept";
				removeFile(entry.path);
				return "removed";
			}
			removeBytecode(entry.path);
			if (readdirSync(entry.path).length > 0) return "gone";
			capture(entry.path);
			rmdirSync(entry.path);
			return "removed";
		} catch (error) {
			if (denied(error)) return entry.kind === "file" ? "stuck" : "kept";
			throw error;
		}
	}

	private undoFile(entry: FileEntry, found: Place, kept: string[]): Undone {
		const pending = entry.hash === null;
		if (found === "absent" && (!pending || entry.prior === null)) return "gone";
		if (found !== "absent" && found !== "file" && !(found === "link" && reach(entry.path)?.isFile())) return "kept";
		const current = readBytes(entry.path);
		if (found !== "link" && (pending || (current !== null && digest(current) === entry.hash))) {
			const prior = entry.prior === null ? null : readBytes(join(this.backups, entry.prior));
			if (entry.prior === null || (prior !== null && digest(prior) === entry.prior)) {
				if (pending && current !== null && digest(current) !== entry.prior)
					kept.push(join(this.backups, this.backup(current)));
				if (prior === null) {
					removeFile(entry.path);
					return "removed";
				}
				capture(entry.path);
				mkdirSync(dirname(entry.path), { recursive: true });
				atomicWriteText(entry.path, prior);
				return "restored";
			}
		}
		if (current === null) return "gone";
		const cleaned = this.cleaned(entry.path, current, entry);
		if (cleaned === null) return "stuck";
		if (cleaned.equals(current)) return "kept";
		capture(entry.path);
		atomicWriteText(entry.path, cleaned);
		return "cleaned";
	}

	private cleaned(path: string, bytes: Buffer, entry?: Entry): Buffer | null {
		const text = bytes.toString("utf-8");
		const cleaned = this.clean(path, text, this.original(entry));
		if (cleaned === text) return bytes;
		return cleaned === null || !Buffer.from(text).equals(bytes) ? null : Buffer.from(cleaned);
	}

	private original(entry: Entry | undefined): string | undefined {
		if (entry?.kind !== "file") return undefined;
		return entry.prior === null ? "" : (readBytes(join(this.backups, entry.prior))?.toString("utf-8") ?? "");
	}

	private directory(path: string): void {
		if (lstat(path)) return;
		this.directory(dirname(path));
		this.record({ kind: "dir", path });
		mkdirSync(path, { recursive: true });
	}

	private find(path: string): Entry | undefined {
		return this.entries.find((entry) => entry.path === path);
	}

	private record(next: Entry): void {
		const known = this.find(next.path);
		if (JSON.stringify(known) === JSON.stringify(next)) return;
		this.entries = known ? this.entries.map((entry) => (entry === known ? next : entry)) : [...this.entries, next];
		this.persist();
	}

	private forget(path: string): void {
		if (!this.find(path)) return;
		this.entries = this.entries.filter((entry) => entry.path !== path);
		this.persist();
	}

	private persist(): void {
		this.recorded = true;
		privateWrite(
			this.file,
			`${JSON.stringify({ version: 1, workspace: this.owner, entries: this.entries }, null, 2)}\n`,
		);
	}

	private prior(path: string, current: Buffer | null): string | null {
		const entry = this.find(path);
		if (entry?.kind === "file" && entry.hash === null) return entry.prior;
		if (current === null) return null;
		if (entry?.kind === "file" && digest(current) === entry.hash) return entry.prior;
		const cleaned = this.cleaned(path, current, entry);
		if (cleaned === null && entry) throw new Error(`Cannot update ${path}: could not parse it`);
		return this.backup(cleaned ?? current);
	}

	private backup(bytes: Buffer): string {
		const safe = withoutSignetKeys(bytes);
		const hash = digest(safe);
		const target = join(this.backups, hash);
		if (!readBytes(target)?.equals(safe)) privateWrite(target, safe);
		return hash;
	}
}
