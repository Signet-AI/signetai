import {
	coreCall,
	domainCall,
	dreamingPassPartition,
	type CoreHandle,
	type HeadPublicationPlan,
	type DreamingPartition,
} from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { redactCredentials } from "@signet/core";
import { prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
import { MEMORY_HEAD_MAX_TOKENS, nativeHeadInput, type MemoryHeadCommitInput } from "./head";
import { countTokens } from "../../recall/text/tokenizer";
import { withRetainedDirectory } from "../../transcripts/import/safe-fs";
type Head = { revision: number; content: string; content_hash: string; revision_id: string | null; is_current: number };

export function renderMemoryHeadBody(entries: MemoryHeadCommitInput["entries"]): string {
	return entries.map((entry) => `- ${entry.text.trim()}`).join("\n");
}

export function memoryHeadInputError(input: MemoryHeadCommitInput): {
	readonly code: "INVALID_HEAD";
	readonly error: string;
	readonly tokens?: number;
	readonly maxTokens?: number;
} | null {
	if (
		input.entries.length > 200 ||
		Buffer.byteLength(JSON.stringify(input)) > 262144 ||
		input.entries.some((entry) => entry.support.length > 8)
	)
		return { code: "INVALID_HEAD", error: "head input exceeds its bounded budget" };
	const tokens = countTokens(renderMemoryHeadBody(input.entries));
	if (tokens <= MEMORY_HEAD_MAX_TOKENS) return null;
	return {
		code: "INVALID_HEAD",
		error: `head is ${tokens} tokens; it must be at most ${MEMORY_HEAD_MAX_TOKENS}. Shorten or drop entries and resubmit.`,
		tokens,
		maxTokens: MEMORY_HEAD_MAX_TOKENS,
	};
}

function currentHead(db: WriteDb, partition: DreamingPartition): Head | undefined {
	const head =
		partition.compartmentId === null
			? prepareTypedStatement<Head>(
					db,
					"SELECT revision, content, content_hash, revision_id, is_current FROM memory_md_heads WHERE agent_id=?",
				).get(partition.agentId)
			: prepareTypedStatement<Head>(
					db,
					"SELECT revision, content, content_hash, id AS revision_id, is_current FROM memory_head_revisions WHERE agent_id=? AND compartment_id IS ? ORDER BY revision DESC LIMIT 1",
				).get(partition.agentId, partition.compartmentId);
	if (
		head?.revision_id &&
		db
			.prepare(
				"SELECT 1 FROM memory_head_revision_entries WHERE agent_id=? AND revision_id=? AND compartment_id IS NOT ? LIMIT 1",
			)
			.get(partition.agentId, head.revision_id, partition.compartmentId)
	)
		return { ...head, is_current: 0 };
	return head ?? undefined;
}

function writeProjection(db: WriteDb, root: string, { agentId, revision, content }: HeadPublicationPlan): void {
	const target = agentId === "default" ? join(root, "MEMORY.md") : join(root, "agents", agentId, "MEMORY.md");
	let existing = "";
	if (existsSync(target)) {
		if (statSync(target).size > 262144)
			throw new Error("Existing MEMORY.md exceeds projection inspection budget; file preserved");
		existing = readFileSync(target, "utf8");
		if (!coreCall<boolean>(db, "head.isOwnerProjection", { agentId, content: existing }))
			throw new Error("User-authored MEMORY.md preserved; remove or move it to allow generated projection");
	}
	const projection = `<!-- signet-generated-memory agent=${agentId} revision=${revision}; inspect only, use Signet for current context -->\n\n${redactCredentials(content)}\n`;
	if ((content || existing) && existing !== projection) {
		mkdirSync(dirname(target), { recursive: true });
		const temporary = `${target}.head-${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, projection, { encoding: "utf8", flag: "wx" });
			renameSync(temporary, target);
		} finally {
			rmSync(temporary, { force: true });
		}
	}
}

export function headTarget(agentId: string, compartmentId: number | null = null) {
	return { agentId: requireMemoryHeadAgentId(agentId), compartmentId, project: null, sessionKey: null };
}

export function headReader(agentId: string, now: string) {
	return {
		principal: { kind: "local" } as const,
		requestedReach: { kind: "own", agentId } as const,
		projects: null,
		now,
	};
}

export function nativeHeadCommitCommand(db: WriteDb, input: MemoryHeadCommitInput, requestId: string, now: string) {
	const agentId = requireMemoryHeadAgentId(input.agentId);
	const partition = dreamingPassPartition(db, input.passId, agentId);
	return {
		op: "head.commit",
		payload: {
			requestId,
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope: headTarget(agentId, partition.compartmentId) },
			input: { input: nativeHeadInput(input) },
		},
	} as const;
}

export function publishMemoryHead(db: WriteDb, handle: CoreHandle, root: string, agentId: string, revision?: number) {
	const now = new Date().toISOString();
	const target = headTarget(agentId);
	const reader = headReader(agentId, now);
	const plan = domainCall(handle, "head.publicationPlan", { reader, target, input: { revision: revision ?? null } });
	if (plan === null) {
		const head = domainCall(handle, "head.read", { reader, target, input: {} });
		return { ok: true, publication: head.status === "current" ? "completed" : "stale" };
	}
	try {
		writeProjection(db, root, plan);
		domainCall(handle, "head.ackPublication", {
			requestId: randomUUID(),
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: reader.principal },
			target: { kind: "agent", scope: target },
			input: { revision: plan.revision, contentHash: plan.hash },
		});
		return { ok: true, publication: "completed" };
	} catch (error) {
		return {
			ok: false,
			publication: "pending",
			publicationError: error instanceof Error ? error.message : String(error),
		};
	}
}

interface HeadRetirementCheckpoint {
	readonly agentId: string;
	readonly jobId: string;
	readonly generation: number;
}

const publicationTemporary =
	/^MEMORY\.md\.head-(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[1-9]\d{0,18})\.tmp$/;
const projectionBudget = 262144;

export async function retireMemoryHead(
	db: WriteDb,
	root: string,
	checkpoint: HeadRetirementCheckpoint,
	requireOwnerForExternalWrite: () => void,
): Promise<{
	readonly artifactKey: string;
	readonly outcome: "removed" | "already-absent";
}> {
	const agentId = requireMemoryHeadAgentId(checkpoint.agentId);
	const { path, artifactKey } = coreCall<{ path: string; artifactKey: string }>(db, "head.admitRetirement", checkpoint);
	const expected = agentId === "default" ? "MEMORY.md" : `agents/${agentId}/MEMORY.md`;
	if (path !== expected) throw new Error("Head retirement artifact path mismatch");
	let entered = false;
	const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
	try {
		return await withRetainedDirectory(root, dirname(join(root, path)), async (dir) => {
			entered = true;
			const inspect = async (name: string, temporary: boolean): Promise<BigIntStats | null> => {
				const file = await dir.open(name).catch((error: unknown) => {
					if (missing(error)) return null;
					throw error;
				});
				if (!file) return null;
				try {
					const before = await file.stat({ bigint: true });
					if (!before.isFile() || before.size > projectionBudget)
						throw new Error(`Cannot establish ownership of ${name}`);
					const bytes = Buffer.alloc(Number(before.size) + 1);
					let offset = 0;
					while (offset < bytes.length) {
						const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
						if (!bytesRead) break;
						offset += bytesRead;
					}
					const after = await file.stat({ bigint: true });
					if (BigInt(offset) !== before.size || before.ctimeNs !== after.ctimeNs)
						throw new Error(`Head retirement file changed during inspection: ${name}`);
					const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
					const ownership = coreCall<"owned" | "foreign" | "authored" | "uncertain">(db, "head.isOwnerProjection", {
						agentId,
						content,
						retirement: true,
					});
					if (ownership === "owned") return after;
					if (ownership === "foreign" || (ownership === "authored" && !temporary)) return null;
					throw new Error(`Cannot establish ownership of ${name}`);
				} finally {
					await file.close();
				}
			};
			const files = new Map<string, BigIntStats>();
			const canonical = await inspect("MEMORY.md", false);
			if (canonical) files.set("MEMORY.md", canonical);
			let scanned = 0;
			let candidates = 0;
			for await (const name of dir.entries()) {
				if (++scanned > 4096) throw new Error("Head retirement directory exceeds inspection budget");
				if (!publicationTemporary.test(name)) continue;
				if (++candidates > 64) throw new Error("Head retirement exceeds temporary file budget");
				const stamp = await inspect(name, true);
				if (stamp) files.set(name, stamp);
			}
			coreCall(db, "head.admitRetirement", checkpoint);
			for (const [name, stamp] of files) await dir.unlink(name, stamp, requireOwnerForExternalWrite);
			await dir.sync();
			return { artifactKey, outcome: files.size ? "removed" : "already-absent" };
		});
	} catch (error) {
		if (!entered && agentId !== "default" && missing(error)) {
			await withRetainedDirectory(root, root, async (dir) => {
				for await (const _entry of dir.entries()) break;
				await dir.sync();
			});
			return { artifactKey, outcome: "already-absent" };
		}
		throw error;
	}
}

export function withContentPassWrites<T>(db: WriteDb, passId: string | undefined, write: () => T): T {
	if (passId === undefined) return write();
	const partition = dreamingPassPartition(db, passId);
	const pass = prepareTypedStatement<{ mode: string; head_base_revision: number | null }>(
		db,
		"SELECT mode, head_base_revision FROM dreaming_passes WHERE id=?",
	).get(passId);
	const before = currentHead(db, partition)?.revision ?? 0;
	const result = write();
	const after = currentHead(db, partition)?.revision ?? 0;
	if (pass?.mode === "incremental-content" && pass.head_base_revision === before)
		db.prepare("UPDATE dreaming_passes SET head_base_revision=? WHERE id=?").run(after, passId);
	return result;
}

export function requireMemoryHeadAgentId(agentId: unknown): string {
	if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(agentId))
		throw new Error("Invalid memory head agentId");
	return agentId;
}
