import type { DbOwnerClient } from "../../db/owner/client";
import { dbOwnerReadTranscript, dbOwnerTurnCaptureStage } from "../../db/owner/runtime";
import { computeContent } from "../content/client";
import type { TurnPlanExchange } from "../content/compute";
import type { TranscriptTurn, TurnRebuild } from "../store/jsonl";
import { retryTranscriptRead, TranscriptReadChanged } from "../store/transcript-reader";
import type { PlanSummary } from "../store/turn-rows";
import type {
	CaptureGeneration,
	OpenedTurnStage,
	TurnCaptureStageInput,
	TurnStageOwner,
	TurnStageSettlement,
	TurnWriteLease,
} from "./owner";

const STAGE_DEADLINE_MS = 10 * 60_000;

export type SnapshotMode = "merge" | "replace" | "keep";

type StagedTurns =
	| {
			readonly kind: "live";
			readonly turns: readonly TranscriptTurn[];
			readonly exact: boolean;
			readonly rebuild: TurnRebuild | null;
	  }
	| { readonly kind: "snapshot"; readonly text: string; readonly mode: SnapshotMode };

export interface TurnStageCommit {
	readonly job: CaptureGeneration;
	readonly openedAt: string;
	readonly staged: StagedTurns;
	readonly settlement: TurnStageSettlement;
}

class TranscriptDeleted extends Error {}

export async function commitTurnStage(
	owner: DbOwnerClient,
	commit: TurnStageCommit,
	parentSignal?: AbortSignal,
): Promise<"stored" | "changed" | "deleted"> {
	const deadline = AbortSignal.timeout(STAGE_DEADLINE_MS);
	const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
	try {
		let generation: number | undefined;
		await retryTranscriptRead(() =>
			runTurnStage(owner, commit, signal, (opened) => {
				generation ??= opened;
				if (generation !== opened) throw new TranscriptDeleted("Transcript was deleted between two attempts");
			}),
		);
		return "stored";
	} catch (error) {
		if (error instanceof TranscriptReadChanged) return "changed";
		if (error instanceof TranscriptDeleted) return "deleted";
		throw error;
	}
}

async function runTurnStage(
	owner: DbOwnerClient,
	{ job, openedAt, staged, settlement }: TurnStageCommit,
	signal: AbortSignal,
	requireGeneration: (generation: number) => void,
): Promise<void> {
	const { execute, target, plan } = await stageTurns(owner, { job }, openedAt, staged, signal, requireGeneration);
	await execute({ op: "publish", job, target, plan, at: new Date().toISOString(), settlement });
}

export type PreparedTurnStage = Pick<OpenedTurnStage, "stage" | "scope" | "generation"> & {
	readonly plan: PlanSummary;
};

export async function prepareTurnWrite(
	owner: DbOwnerClient,
	write: TurnWriteLease,
	text: string,
	mode: SnapshotMode,
	parentSignal?: AbortSignal,
): Promise<PreparedTurnStage | undefined> {
	const deadline = AbortSignal.timeout(STAGE_DEADLINE_MS);
	const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
	try {
		const { target, plan } = await stageTurns(
			owner,
			{ write },
			write.capturedAt,
			{ kind: "snapshot", text, mode },
			signal,
		);
		return { ...target, plan };
	} catch (error) {
		if (error instanceof TranscriptReadChanged || error instanceof TranscriptDeleted) return undefined;
		throw error;
	}
}

async function stageTurns(
	owner: DbOwnerClient,
	by: TurnStageOwner,
	openedAt: string,
	staged: StagedTurns,
	signal: AbortSignal,
	requireGeneration?: (generation: number) => void,
) {
	const options = { operation: `transcript-capture.stage-${staged.kind}`, signal };
	const execute = async (input: TurnCaptureStageInput) => {
		const result = await dbOwnerTurnCaptureStage(owner, input, options);
		if (result === "deleted") throw new TranscriptDeleted("Transcript was deleted while its turns were stored");
		if (result === "changed" || result === "text")
			throw new TranscriptReadChanged("Transcript changed while its turns were stored");
		return result;
	};
	const opened = await execute({ op: "begin", ...by, at: openedAt });
	if (typeof opened !== "object") throw new Error("Expected a transcript stage");
	const { stage, scope, generation } = opened;
	requireGeneration?.(generation);
	const target = { stage, scope, generation };
	while (await execute({ op: "cleanup", ...by, target })) signal.throwIfAborted();
	const plan = await planStagedTurns(opened, staged, signal, async (message) => {
		if (message.kind === "read") {
			const result = await dbOwnerReadTranscript(owner, message.request, options);
			if (result.action === "changed") throw new TranscriptReadChanged("Transcript changed while it was planned");
			return result;
		}
		const wire = <T extends { position: Uint8Array }>(part: T) => ({
			...part,
			position: Buffer.from(part.position).toString("hex"),
		});
		if (message.kind !== "stage") throw new Error("Expected staged transcript turns");
		const { index, batch } = message;
		await execute({
			op: "batch",
			...by,
			target,
			index,
			batch: { retire: batch.retire.map(wire), insert: batch.insert.map(wire) },
		});
	});
	return { execute, target, plan };
}

async function planStagedTurns(
	{ pin, turnCount, capturedAt }: OpenedTurnStage,
	staged: StagedTurns,
	signal: AbortSignal,
	exchange: TurnPlanExchange,
): Promise<PlanSummary> {
	if (staged.kind === "snapshot") {
		if (staged.mode === "keep" && turnCount > 0)
			return { count: turnCount, bytes: pin.bytes, change: "", batchCount: 0 };
		return await computeContent(
			{
				op: "plan-turn-snapshot",
				pin,
				turnCount,
				snapshot: staged.text,
				replacesUntil: staged.mode === "replace" ? capturedAt : null,
			},
			signal,
			exchange,
		);
	}
	const { turns, exact, rebuild } = staged;
	return await computeContent(
		{
			op: "plan-live-turns",
			pin,
			turnCount,
			turns,
			...(rebuild ? { rebuild } : {}),
			...(exact ? { exactCapture: capturedAt } : {}),
		},
		signal,
		exchange,
	);
}
