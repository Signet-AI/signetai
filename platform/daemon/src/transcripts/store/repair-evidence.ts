import { link, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import { sessionKeyForms } from "../../sessions/end-state";
import { transcriptLineOwner } from "./files";
import { canonicalTranscriptPath, sanitizeHarnessPath, withTranscriptFileLock } from "./jsonl";
import { BufferedFileWriter, byteLines, syncDirectory, verbatim, writeAll } from "./jsonl-bytes";

export interface EvidenceOwner {
	readonly agentId: string | null;
	readonly sessionKey: string | null;
	readonly sessionId: string | null;
}

export interface EvidenceEntry {
	readonly offset: number;
	readonly bytes: Buffer;
	readonly reason: "rejoined" | "separated" | "fragment";
	readonly owner: EvidenceOwner;
}

export interface EvidenceRedaction {
	readonly files: number;
	readonly removed: number;
}

const EVIDENCE_SET_SUFFIX = ".repair-evidence";
const EVIDENCE_TEMP_SUFFIX = ".repair-evidence-tmp";
const EVIDENCE_FILE = /^\.repair-[0-9a-f]{64}$/;
const WRITE_CHUNK_BYTES = 64 * 1024;
const MAX_HARNESS_DIRS = 1024;

export function canonicalRepairEvidencePath(path: string): string {
	return `${path}${EVIDENCE_SET_SUFFIX}`;
}

export function isCanonicalRepairEvidencePath(path: string): boolean {
	return path.endsWith(`transcript.jsonl${EVIDENCE_SET_SUFFIX}`);
}

export function repairEvidenceCanonicalPath(path: string): string {
	return path.slice(0, -EVIDENCE_SET_SUFFIX.length);
}

export function repairEvidenceFile(path: string, sha256: string): string {
	return `${path}.repair-${sha256}`;
}

export async function repairEvidenceFiles(path: string): Promise<string[]> {
	const prefix = basename(path);
	const entries = (await attemptAsync(() => readdir(dirname(path)))) ?? [];
	return entries
		.filter((name) => name.startsWith(prefix) && EVIDENCE_FILE.test(name.slice(prefix.length)))
		.sort()
		.map((name) => join(dirname(path), name));
}

function entryLine(entry: EvidenceEntry, at: string): Buffer {
	return Buffer.from(
		`${JSON.stringify({
			agent_id: entry.owner.agentId,
			session_key: entry.owner.sessionKey,
			session_id: entry.owner.sessionId,
			offset: entry.offset,
			length: entry.bytes.length,
			reason: entry.reason,
			repaired_at: at,
			bytes: entry.bytes.toString("base64"),
		})}\n`,
		"utf8",
	);
}

const LINKLESS: ReadonlySet<string> = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"]);
const COPY_CHUNK_BYTES = 1 << 20;

function errorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

async function copyExclusive(from: string, to: string): Promise<void> {
	const target = await open(to, "wx", 0o600).catch((error: unknown) => {
		if (errorCode(error) === "EEXIST") return null;
		throw error;
	});
	if (!target) return;
	let copied = false;
	try {
		const source = await open(from, "r");
		try {
			const chunk = Buffer.alloc(COPY_CHUNK_BYTES);
			for (;;) {
				const { bytesRead } = await source.read(chunk, 0, chunk.length, null);
				if (bytesRead === 0) break;
				await writeAll(target, chunk.subarray(0, bytesRead));
			}
		} finally {
			await source.close();
		}
		await target.sync();
		copied = true;
	} finally {
		await attemptAsync(() => target.close());
		if (!copied) await rm(to, { force: true });
	}
}

export class RepairEvidenceWriter {
	private readonly at = new Date().toISOString();
	private closed = false;

	private constructor(
		private readonly path: string,
		private readonly temp: string,
		private readonly writer: BufferedFileWriter,
	) {}

	static async open(path: string): Promise<RepairEvidenceWriter> {
		const temp = `${path}${EVIDENCE_TEMP_SUFFIX}`;
		await rm(temp, { force: true });
		const handle = await open(temp, "wx", 0o600);
		return new RepairEvidenceWriter(path, temp, new BufferedFileWriter(handle, WRITE_CHUNK_BYTES));
	}

	async add(entry: EvidenceEntry): Promise<void> {
		await this.writer.write(entryLine(entry, this.at));
	}

	async publish(sha256: string): Promise<string> {
		const published = repairEvidenceFile(this.path, sha256);
		await this.writer.flush();
		await this.writer.handle.sync();
		await this.close();
		await link(this.temp, published).catch(async (error: unknown) => {
			if (errorCode(error) === "EEXIST") return;
			if (!LINKLESS.has(errorCode(error) ?? "")) throw error;
			await copyExclusive(this.temp, published);
		});
		await rm(this.temp, { force: true });
		await syncDirectory(dirname(this.path));
		return published;
	}

	async discard(): Promise<void> {
		await this.close();
		await rm(this.temp, { force: true });
	}

	private async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.writer.handle.close();
	}
}

function claims(owner: EvidenceOwner, agentId: string, sessionKey: string | null): boolean {
	const claimed = owner.sessionKey ?? owner.sessionId;
	if (owner.agentId === null || claimed === null) return true;
	if (owner.agentId !== agentId) return false;
	return sessionKey === null || sessionKeyForms(sessionKey).includes(claimed);
}

async function redactFile(path: string, file: string, agentId: string, sessionKey: string | null): Promise<number> {
	const temp = `${path}${EVIDENCE_TEMP_SUFFIX}`;
	await rm(temp, { force: true });
	const writer = new BufferedFileWriter(await open(temp, "wx", 0o600), WRITE_CHUNK_BYTES);
	let removed = 0;
	let kept = 0;
	let replaced = false;
	try {
		for await (const line of byteLines(file)) {
			if (line.text.trim().length === 0) continue;
			if (claims(transcriptLineOwner(line.raw), agentId, sessionKey)) {
				removed++;
				continue;
			}
			kept++;
			await writer.write(verbatim(line));
		}
		if (removed === 0) return 0;
		if (kept === 0) {
			await rm(file, { force: true });
			await syncDirectory(dirname(path));
			return removed;
		}
		await writer.flush();
		await writer.handle.sync();
		await writer.handle.close();
		await rename(temp, file);
		replaced = true;
		await syncDirectory(dirname(path));
		return removed;
	} finally {
		await attemptAsync(() => writer.handle.close());
		if (!replaced) await rm(temp, { force: true });
	}
}

export async function redactRepairEvidence(input: {
	readonly basePath: string;
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string | null;
	readonly timeoutMs?: number;
}): Promise<EvidenceRedaction> {
	const path = resolve(input.basePath, input.path);
	const rel = relative(resolve(input.basePath), path);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Repair evidence target escapes workspace");
	if ((await repairEvidenceFiles(path)).length === 0) return { files: 0, removed: 0 };
	return withTranscriptFileLock(
		canonicalRepairEvidencePath(path),
		async () => {
			const files = await repairEvidenceFiles(path);
			let removed = 0;
			for (const file of files) removed += await redactFile(path, file, input.agentId, input.sessionKey);
			return { files: files.length, removed };
		},
		{ timeoutMs: input.timeoutMs },
	);
}

export async function purgeAgentRepairEvidence(basePath: string, agentId: string): Promise<EvidenceRedaction> {
	const root = resolveWorkspaceLayout(basePath).transcripts;
	const entries = (await attemptAsync(() => readdir(root, { withFileTypes: true }))) ?? [];
	const harnesses = entries
		.filter((entry) => entry.isDirectory() && sanitizeHarnessPath(entry.name) === entry.name)
		.map((entry) => entry.name);
	if (harnesses.length > MAX_HARNESS_DIRS) throw new Error("Too many transcript harness directories to purge");
	let files = 0;
	let removed = 0;
	for (const harness of harnesses) {
		const redacted = await redactRepairEvidence({
			basePath,
			path: canonicalTranscriptPath(basePath, harness),
			agentId,
			sessionKey: null,
		});
		files += redacted.files;
		removed += redacted.removed;
	}
	return { files, removed };
}
