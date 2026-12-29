import type { DbOwnerClient } from "../../db/owner/client";
import { dbOwnerReadTranscript, dbOwnerTurnCaptureStage } from "../../db/owner/runtime";
import { computeContent } from "../content/client";
import { TranscriptReadChanged } from "../store/transcript-reader";
import type { CaptureTransitionInput, TurnCaptureStageInput } from "./owner";

export async function commitStagedLiveTurns(
	owner: DbOwnerClient,
	input: Extract<CaptureTransitionInput, { action: "commit-turn" }>,
	parentSignal?: AbortSignal,
): Promise<void> {
	const signal = parentSignal
		? AbortSignal.any([parentSignal, AbortSignal.timeout(120_000)])
		: AbortSignal.timeout(120_000);
	const options = { operation: "transcript-capture.stage-live", signal };
	const { job, index, turns, exact, at } = input;
	const metadata = await dbOwnerReadTranscript(
		owner,
		{ action: "metadata", agentId: job.agentId, sessionKey: index.sessionKey },
		options,
	);
	if (metadata.action !== "metadata" || metadata.metadata?.pin.mode !== 1)
		throw new TranscriptReadChanged("Transcript storage changed before staging");
	const { pin, turnCount } = metadata.metadata;
	const execute = (command: TurnCaptureStageInput["command"]) =>
		dbOwnerTurnCaptureStage(owner, { job, pin, command }, options);
	const begun = await execute({ op: "begin" });
	if (typeof begun !== "object") throw new Error("Expected a transcript stage");
	const { stage, capturedAt } = begun;
	while ((await execute({ op: "cleanup", stage })) === true) signal.throwIfAborted();
	const plan = await computeContent(
		{
			op: "plan-live-turns",
			pin,
			turnCount,
			turns,
			...(exact ? { exactCapture: capturedAt } : {}),
		},
		signal,
		async (message) => {
			if (message.kind === "read") {
				const result = await dbOwnerReadTranscript(owner, message.request, options);
				if (result.action === "changed") throw new TranscriptReadChanged("Transcript revision changed while staging");
				return result;
			}
			const encode = <T extends { position: Uint8Array }>(part: T) => ({
				...part,
				position: Buffer.from(part.position).toString("hex"),
			});
			await execute({
				op: "batch",
				stage,
				index: message.index,
				batch: { retire: message.batch.retire.map(encode), insert: message.batch.insert.map(encode) },
			});
		},
	);
	await execute({ op: "publish-live", stage, plan, at, answered: index.answered, author: input.projection.author });
}
