import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { attempt } from "@signet/core/attempt";
import { configDirectory } from "@signet/core/private-state";
import { isJsonObject } from "./config";
import { atomicWriteText, followLink } from "./files";
import { capture, inTransaction } from "./transaction";
import { denied } from "./workspace-links";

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

function lstat(path: string): ReturnType<typeof lstatSync> | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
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
	capture(path);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteText(path, content, 0o600);
}

function canonical(path: string): string {
	if (statSync(path, { throwIfNoEntry: false })) return realpathSync(path);
	const parent = dirname(path);
	return parent === path ? path : join(canonical(parent), basename(path));
}

function withoutSignetKeys(bytes: Buffer): Buffer {
	return bytes.includes("sig_sk_") ? Buffer.from(bytes.toString("utf-8").replace(/sig_sk_[^\s"'\\]+/g, "")) : bytes;
}

export class InstallLedger {
	private entries: readonly Entry[] = [];
	private owner: string | null = null;
	private readonly dir: string;
	private readonly file: string;
	private readonly backups: string;

	constructor(install: string) {
		this.dir = join(configDirectory(), "connector-installs", install);
		this.file = join(this.dir, "ledger.json");
		this.backups = join(this.dir, "backups");
		const raw = readBytes(this.file);
		if (raw === null) return;
		const parsed: unknown = attempt(() => JSON.parse(raw.toString("utf-8")));
		if (
			!isJsonObject(parsed) ||
			parsed.version !== 1 ||
			typeof parsed.workspace !== "string" ||
			!Array.isArray(parsed.entries)
		)
			throw new Error(`Connector install ledger is unreadable. Move ${this.file} away, then try again`);
		this.owner = parsed.workspace;
		this.entries = parsed.entries.map(parseEntry);
	}

	static id(harness: string, home: string): string {
		return `${harness}.${digest(Buffer.from(canonical(resolve(home)))).slice(0, 16)}`;
	}

	get workspace(): string | null {
		return this.owner;
	}

	enter(workspace: string): this {
		if (this.owner !== null && this.owner !== workspace) this.uninstall();
		this.owner = workspace;
		return this;
	}

	write(file: string, content: string | Uint8Array, options: LedgerWriteOptions = {}): boolean {
		const path = followLink(file);
		const bytes = Buffer.from(content);
		const current = readBytes(path);
		const signet =
			options.signet !== undefined &&
			current !== null &&
			(current.equals(bytes) || options.signet.some((marker) => current.includes(marker)));
		const prior = signet ? null : this.prior(path, current, options.backup);
		capture(path);
		this.directory(dirname(path));
		const previous = this.entries;
		this.record({ kind: "file", path, hash: digest(bytes), prior });
		if (current?.equals(bytes)) {
			if (options.mode !== undefined && (statSync(path).mode & 0o777) !== options.mode) chmodSync(path, options.mode);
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
		return true;
	}

	adopt<T>(file: string, change: () => T): T {
		const path = followLink(file);
		const current = readBytes(path);
		const prior = this.prior(path, current);
		capture(path);
		if (current !== null) this.record({ kind: "file", path, hash: digest(current), prior });
		const result = change();
		const after = readBytes(path);
		if (after !== null) this.record({ kind: "file", path, hash: digest(after), prior });
		return result;
	}

	link(target: string, path: string): LinkOutcome {
		const stat = lstat(path);
		capture(path);
		if (stat) {
			if (!stat.isSymbolicLink()) return "conflict";
			const current = readlinkSync(path);
			const entry = this.find(path);
			if (current !== target && (entry?.kind !== "link" || entry.target !== current)) return "conflict";
			this.record({ kind: "link", path, target });
			if (current === target) return "linked";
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
		this.forget(path);
		unlinkSync(path);
	}

	remove(path: string): boolean {
		const current = readBytes(path);
		if (current !== null) {
			this.backup(current);
			capture(path);
		}
		this.forget(path);
		if (current === null) return false;
		unlinkSync(path);
		return true;
	}

	uninstall(): LedgerUninstall {
		const removed: string[] = [];
		const restored: string[] = [];
		const kept: string[] = [];
		for (const entry of [...this.entries].reverse()) {
			try {
				const stat = lstat(entry.path);
				if (!stat) continue;
				capture(entry.path);
				if (entry.kind === "dir") {
					if (!stat.isDirectory() || readdirSync(entry.path).length > 0) continue;
					rmdirSync(entry.path);
					removed.push(entry.path);
					continue;
				}
				const unchanged =
					entry.kind === "link"
						? stat.isSymbolicLink() && readlinkSync(entry.path) === entry.target
						: stat.isFile() && digest(readFileSync(entry.path)) === entry.hash;
				if (!unchanged) {
					kept.push(entry.path);
					continue;
				}
				if (entry.kind === "link" || entry.prior === null) {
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
		this.owner = null;
		capture(this.file);
		rmSync(this.file, { force: true });
		if (kept.length === 0 && !inTransaction()) rmSync(this.dir, { recursive: true, force: true });
		return { removed, restored, kept };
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
		this.entries = known
			? this.entries.map((entry) => (entry === known ? next : entry))
			: [...this.entries, next];
		this.persist();
	}

	private forget(path: string): void {
		if (!this.find(path)) return;
		this.entries = this.entries.filter((entry) => entry.path !== path);
		this.persist();
	}

	private persist(): void {
		privateWrite(
			this.file,
			`${JSON.stringify({ version: 1, workspace: this.owner, entries: this.entries }, null, 2)}\n`,
		);
	}

	private prior(path: string, current: Buffer | null, clean?: LedgerWriteOptions["backup"]): string | null {
		if (current === null) return null;
		const entry = this.find(path);
		if (entry?.kind === "file" && digest(current) === entry.hash) return entry.prior;
		return this.backup(clean ? Buffer.from(clean(current)) : current);
	}

	private backup(bytes: Buffer): string {
		const safe = withoutSignetKeys(bytes);
		const hash = digest(safe);
		const target = join(this.backups, hash);
		if (!readBytes(target)?.equals(safe)) privateWrite(target, safe);
		return hash;
	}
}
