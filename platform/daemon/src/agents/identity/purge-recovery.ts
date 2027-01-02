import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { attemptAsync, resolveWorkspacePath } from "@signet/core";
import type { DomainWriteHeader, PurgeProgress, PurgeStatus } from "@signet/core-binding";
import { z } from "zod";
import { coreOperation } from "../../db/maintenance/core-operation";
import { getDbOwner } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import { normalizeSessionKey } from "../../sessions/end-state";
import { purgeManagedImportOriginal } from "../../sources/lifecycle/item-purge";
import { purgeTranscriptBytes } from "../../transcripts/import/bytes";
import { migrateTranscriptImportFile } from "../../transcripts/import/migration";
import { withTranscriptImportOperationLock } from "../../transcripts/import/operation-lock";
import { withTranscriptRemovalBatch, type RemoveBatchedTranscript } from "../../transcripts/import/safe-fs";
import { controlImport, createOwnerTranscriptImportStore } from "../../transcripts/import/store";
import { deleteSessionTranscript, type TranscriptDeleteInput } from "../../transcripts/store/lifecycle";
import {
	redactTranscriptFileBatch,
	retireFencedMarkdown,
	type TranscriptFileCheckpoint,
} from "../../transcripts/store/files";
import { canonicalTranscriptPath, TranscriptLockTimeoutError } from "../../transcripts/store/jsonl";
import { invalidateAgentScopeCache } from "./agent-id";
import { agentScope } from "./removal";

type NativePurgeCheckpoint = Pick<PurgeStatus, "jobId" | "generation" | "cursor"> & { readonly agentId: string };

const importWork = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("cancel"), jobId: z.string().min(1) }),
	z.object({ kind: z.literal("original"), key: z.string().min(1), workspaceId: z.string(), originalPath: z.string() }),
	z.object({ kind: z.literal("file"), fileId: z.string().min(1), jobId: z.string().min(1), migrate: z.boolean() }),
]);

async function retireAgentImport(agentId: string, work: string, active: () => boolean): Promise<void> {
	const plan = importWork.parse(JSON.parse(work));
	await withTranscriptImportOperationLock("transcript-import", async () => {
		if (!active()) return;
		const root = resolveWorkspacePath().path;
		switch (plan.kind) {
			case "cancel":
				await controlImport(createOwnerTranscriptImportStore(), { agentId, jobId: plan.jobId, control: "cancel" });
				return;
			case "original":
				await purgeManagedImportOriginal(root, { ...plan, agentId });
				return;
			case "file":
				if (plan.migrate) await migrateTranscriptImportFile(root, agentId, plan.fileId, active);
				if (active()) await purgeTranscriptBytes({ agentId, jobId: plan.jobId, fileId: plan.fileId }, active);
		}
	});
}

export async function resumeAgentPurges(shouldStop: () => boolean): Promise<void> {
	const checkpoints = await coreOperation(
		await getDbOwner(),
		{
			op: "recovery.agentPurgeCheckpoints",
			payload: { principal: { kind: "workspaceMaintenance", operatorId: "daemon:agent-purge", local: true } },
		},
		{ lane: "read", deadlineMs: 5_000 },
	);
	await Promise.all(checkpoints.map((checkpoint) => resumeAgentPurge(checkpoint, shouldStop)));
}

function purgeWorkerHeader(agentId: string, deadlineMs: number): DomainWriteHeader {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "scheduler" },
		target: { kind: "agent", scope: agentScope(agentId) },
	};
}

const activePurges = new Map<string, Promise<void>>();

export function resumeAgentPurge(checkpoint: NativePurgeCheckpoint, shouldStop: () => boolean): Promise<void> {
	const key = JSON.stringify([checkpoint.agentId, checkpoint.jobId, checkpoint.generation]);
	const active = activePurges.get(key);
	if (active) return active;
	const execution = runAgentPurge(checkpoint, shouldStop).finally(() => activePurges.delete(key));
	activePurges.set(key, execution);
	return execution;
}

async function retireAgentTranscript(
	input: Omit<TranscriptDeleteInput, "basePath" | "hard">,
	shouldStop: () => boolean,
): Promise<void> {
	let blocked = 0;
	while (!shouldStop()) {
		const result = await deleteSessionTranscript({ ...input, hard: true }, AbortSignal.timeout(10_000));
		if (result.status === "complete") return;
		if (result.status !== "pending") throw new Error(`Agent transcript cleanup: ${result.status}`);
		if (result.pendingReason) {
			if (++blocked >= 8) throw new Error(`Agent transcript cleanup blocked: ${result.pendingReason}`);
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
		} else {
			blocked = 0;
		}
	}
}

const transcriptPath = z.tuple([z.string().min(1), z.string()]);

function transcriptFilePath(file: PurgeProgress["artifacts"][number], basePath: string) {
	if (file.kind !== "transcript") throw new Error("Invalid transcript purge file kind");
	const shared = file.key.startsWith("shared-log:");
	const [path, reference] = file.key.startsWith("canonical:")
		? [canonicalTranscriptPath(basePath, file.path), null]
		: transcriptPath.parse(JSON.parse(file.path));
	const target = resolve(basePath, path.split("#")[0] ?? path);
	const within = relative(basePath, target);
	if (!within || within.startsWith("..") || isAbsolute(within))
		throw new Error("Transcript cleanup target escapes workspace");
	return { shared, target, reference };
}

async function retireTranscriptFile(
	checkpoint: NativePurgeCheckpoint,
	file: ReturnType<typeof transcriptFilePath>,
	retiredLogs: Set<string>,
	shouldStop: () => boolean,
	basePath: string,
	removeMarkdown: RemoveBatchedTranscript,
): Promise<void> {
	const { shared, reference, target } = file;
	if (shared && reference !== null && target === canonicalTranscriptPath(basePath, reference)) return;
	if (retiredLogs.has(target)) return;
	try {
		await lstat(target);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
		throw error;
	}
	if (!shared && reference !== null && target.endsWith(".md"))
		return retireFencedMarkdown(target, checkpoint.agentId, reference, removeMarkdown);
	let resume: TranscriptFileCheckpoint | null = null;
	let blockedSince: number | null = null;
	for (;;) {
		if (shouldStop()) throw new Error("Transcript purge stopped");
		try {
			const batch = await redactTranscriptFileBatch({
				basePath,
				path: target,
				agentId: checkpoint.agentId,
				sessionKey: shared ? null : reference,
				exactSessionKey: true,
				generation: checkpoint.generation,
				checkpoint: resume,
				maintenance: true,
			});
			if (batch.done) {
				if (shared || reference === null) retiredLogs.add(target);
				return;
			}
			resume = batch.checkpoint;
			blockedSince = null;
		} catch (error) {
			if (!(error instanceof TranscriptLockTimeoutError)) throw error;
			blockedSince ??= performance.now();
			if (performance.now() - blockedSince >= 60_000) throw error;
		}
		await new Promise<void>((done) => setImmediate(done));
	}
}

async function runAgentPurge(checkpoint: NativePurgeCheckpoint, shouldStop: () => boolean): Promise<void> {
	const { agentId, jobId, generation } = checkpoint;
	let { cursor } = checkpoint;
	let planned: PurgeProgress | null = null;
	const retiredLogs = new Set<string>();
	try {
		while (!shouldStop()) {
			const op = "agent.purgeNext";
			const header = purgeWorkerHeader(agentId, 5_000);
			const {
				phase,
				cursor: advanced,
				artifacts,
			}: PurgeProgress = planned ??
			(await (
				await getDbOwner()
			).submit<PurgeProgress>(
				{
					kind: "domain",
					ownerKind: "operator_job",
					command: { op, payload: { ...header, input: { jobId, generation, page: { limit: 4096, cursor } } } },
				},
				{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
			).result);
			planned = null;
			if (phase === "complete") {
				invalidateAgentScopeCache(agentId);
				return;
			}
			if (phase === "failed" || shouldStop()) return;
			cursor = advanced;
			const deadline = Date.now() + 60_000;
			if (phase === "transcripts" && artifacts.length > 0) {
				const root = resolveWorkspacePath().path;
				const files = artifacts.map((artifact) => transcriptFilePath(artifact, root));
				const { removedArtifacts, failure } = await withTranscriptRemovalBatch(root, async (remove) => {
					let completed = 0;
					for (let start = 0; start < artifacts.length && !shouldStop(); start += 32) {
						const pending = new Map<string, Promise<void>>();
						const batch = files.slice(start, start + 32).map((file) => {
							const previous = pending.get(file.target);
							const next = (async () => {
								await previous;
								await retireTranscriptFile(checkpoint, file, retiredLogs, shouldStop, root, remove);
							})();
							pending.set(file.target, next);
							return next;
						});
						for (const result of await Promise.allSettled(batch)) {
							if (result.status === "rejected") {
								return { removedArtifacts: artifacts.slice(0, completed).map((file) => file.key), failure: result };
							}
							completed++;
						}
					}
					return { removedArtifacts: artifacts.slice(0, completed).map((file) => file.key), failure: null };
				});
				if (shouldStop()) return;
				if (removedArtifacts.length === 0 && failure) throw failure.reason;
				const finish = "agent.purgeFinish";
				const ack = purgeWorkerHeader(agentId, 5_000);
				const committed: PurgeProgress = await (await getDbOwner()).submit<PurgeProgress>(
					{
						kind: "domain",
						ownerKind: "operator_job",
						command: {
							op: finish,
							payload: { ...ack, input: { jobId, generation, removedArtifacts } },
						},
					},
					{ operation: finish, lane: "maintenance", deadlineMs: ack.deadlineMs },
				).result;
				if (failure) throw failure.reason;
				cursor = committed.cursor;
				if (committed.artifacts.length > 0) planned = committed;
			} else if (phase === "transcripts" && cursor !== null && !cursor.startsWith("purge-transcripts/v2:")) {
				await retireAgentTranscript(
					{
						agentId,
						sessionKey: normalizeSessionKey(cursor),
						changedBy: "daemon:agent-purge",
						purge: { kind: "agentPurge", jobId, generation },
					},
					shouldStop,
				);
			}
			if (phase === "sources" && cursor?.startsWith("import:"))
				await retireAgentImport(agentId, cursor.slice("import:".length), () => !shouldStop() && Date.now() < deadline);
			if (phase === "artifacts" && artifacts.length > 0) {
				const [head] = artifacts;
				if (artifacts.length !== 1 || head?.kind !== "generatedHead")
					throw new Error("Unknown agent purge artifact plan");
				const owner = await getDbOwner();
				const budget = Math.min(5_000, deadline - Date.now());
				if (budget <= 0) throw new Error("Agent head retirement deadline exceeded");
				const { artifactKey } = await owner.submit<{ readonly artifactKey: string }>(
					{
						kind: "agent_purge_head",
						workspace: resolveWorkspacePath().path,
						checkpoint: { agentId, jobId, generation },
					},
					{ operation: "agent.purgeHead", lane: "maintenance", deadlineMs: budget },
				).result;
				if (shouldStop()) return;
				if (artifactKey !== head.key) throw new Error("Agent head retirement did not acknowledge the planned key");
				const finish = "agent.purgeFinish";
				const ack = purgeWorkerHeader(agentId, budget);
				await owner.submit<PurgeProgress>(
					{
						kind: "domain",
						ownerKind: "operator_job",
						command: { op: finish, payload: { ...ack, input: { jobId, generation, removedArtifacts: [artifactKey] } } },
					},
					{ operation: finish, lane: "maintenance", deadlineMs: budget },
				).result;
			}
		}
	} catch (error) {
		if (shouldStop()) return;
		logger.warn("daemon", "Agent purge could not continue", { jobId, error: String(error) });
		const op = "agent.purgeFail";
		const header = purgeWorkerHeader(agentId, 5_000);
		const settled = await attemptAsync(
			async () =>
				(await getDbOwner()).submit<PurgeProgress>(
					{
						kind: "domain",
						ownerKind: "operator_job",
						command: { op, payload: { ...header, input: { jobId, generation, reason: "purge_cleanup_incomplete" } } },
					},
					{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
				).result,
		);
		if (!settled) logger.error("daemon", "Agent purge recovery settlement failed", undefined, { jobId });
	}
}
