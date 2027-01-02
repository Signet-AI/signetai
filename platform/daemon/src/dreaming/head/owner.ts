import { coreCall, domainCall, dreamingPassPartition, type CoreHandle } from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { type as kernel } from "node:os";
import { join } from "node:path";
import { writeProjection } from "./publication";
import type { RetainedDirectory } from "./publication-filesystem";
import { windowsProjectionFilesystem } from "./publication-windows";
import type { WriteDb } from "../../db/owner/accessor";
import { nativeHeadInput, type MemoryHeadCommitInput } from "./head";
import { withRetainedDirectory } from "../../transcripts/import/safe-fs";
export interface MemoryHeadInputProblem {
	readonly code: "INVALID_HEAD";
	readonly error: string;
	readonly tokens?: number;
	readonly maxTokens?: number;
}

export function memoryHeadInputError(db: WriteDb, input: MemoryHeadCommitInput): MemoryHeadInputProblem | null {
	return coreCall(db, "head.inputProblem", { agentId: input.agentId, input: nativeHeadInput(input) });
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
	const planFor = (revision: number | null) =>
		domainCall(handle, "head.publicationPlan", { reader, target, input: { revision } });
	let plan = planFor(revision ?? null);
	if (plan === null) {
		const head = domainCall(handle, "head.read", { reader, target, input: {} });
		if (head.status !== "current") return { ok: true, publication: "stale" };
		if (revision === undefined) plan = planFor(head.revision);
		if (plan === null) return { ok: true, publication: "completed" };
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
	const workspace = await realpath(root);
	const withDirectory = <T>(parts: readonly string[], run: (dir: RetainedDirectory) => Promise<T>): Promise<T> =>
		kernel() === "Windows_NT"
			? windowsProjectionFilesystem().withRetainedDirectory(workspace, parts, run)
			: withRetainedDirectory(workspace, join(workspace, ...parts), run);
	let entered = false;
	const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
	try {
		return await withDirectory(agentId === "default" ? [] : ["agents", agentId], async (dir) => {
			entered = true;
			const inspect = async (name: string, temporary: boolean): Promise<string | null> => {
				const file = await dir.open(name);
				if (file === null) return null;
				try {
					const before = await file.info();
					if (!before.regular || before.size > projectionBudget)
						throw new Error(`Cannot establish ownership of ${name}`);
					const bytes = Buffer.alloc(before.size + 1);
					let offset = 0;
					while (offset < bytes.length) {
						const bytesRead = await file.read(bytes, offset);
						if (!bytesRead) break;
						offset += bytesRead;
					}
					const after = await file.info();
					if (offset !== before.size || before.stamp !== after.stamp)
						throw new Error(`Head retirement file changed during inspection: ${name}`);
					if (temporary && offset === 0) return after.stamp;
					const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
					const ownership = coreCall<"owned" | "foreign" | "authored" | "uncertain">(db, "head.isOwnerProjection", {
						agentId,
						content,
						retirement: true,
					});
					if (ownership === "owned") return after.stamp;
					if (ownership === "foreign" || !temporary) return null;
					throw new Error(`Cannot establish ownership of ${name}`);
				} finally {
					await file.close();
				}
			};
			const files = new Map<string, string>();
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
			await withDirectory([], async (dir) => {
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
	const before = coreCall<number | null>(db, "head.contentPassRevision", { passId, before: null });
	const result = write();
	if (before !== null) coreCall(db, "head.contentPassRevision", { passId, before });
	return result;
}

export function requireMemoryHeadAgentId(agentId: unknown): string {
	if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(agentId))
		throw new Error("Invalid memory head agentId");
	return agentId;
}
