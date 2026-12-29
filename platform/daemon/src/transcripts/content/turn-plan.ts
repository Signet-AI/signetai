import { ClientTranscriptRefusedError } from "../capture/client-file";
import type { TranscriptReadRequest } from "../store/transcript-reader";
import { planLiveTurnBatch, planTurnRebuild, planTurnSnapshot } from "../store/turn-row-merge";
import { BATCH_BYTES, normalizeTurn, TRANSCRIPT_BYTES } from "../store/turn-parts";
import type { Plan, StoredPart, TurnKey } from "../store/turn-rows";
import type { ContentComputeRequest, TurnPlanExchange, TurnPlanResult } from "./compute";

type PlanRequest = Extract<ContentComputeRequest, { op: "plan-turn-snapshot" | "plan-live-turns" }>;

export async function computeTurnPlan(
	request: PlanRequest,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnPlanResult> {
	try {
		const result =
			request.op === "plan-turn-snapshot"
				? await computeTurnSnapshotPlan(request, exchange, signal)
				: await computeLiveTurnPlan(request, exchange, signal);
		const { batches, ...summary } = result;
		for (const [index, batch] of batches.entries()) {
			signal.throwIfAborted();
			await exchange({ kind: "batch", batch, index });
		}
		return { ...summary, batchCount: batches.length };
	} catch (error) {
		if (error instanceof RangeError && error.message.endsWith("exceeds conversation limit"))
			throw new ClientTranscriptRefusedError("too_large", error.message);
		throw error;
	}
}

async function readKeys(
	{ pin, turnCount }: PlanRequest,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnKey[]> {
	const keys: TurnKey[] = [];
	let after: string | null = null;
	while (keys.length < turnCount) {
		signal.throwIfAborted();
		const reply = await exchange({ kind: "read", request: { action: "keys", pin, after } });
		if (reply?.action !== "keys") throw new Error("Expected transcript keys");
		const end = reply.keys.at(-1);
		if (!end) throw new Error("Transcript keys ended before the turn count");
		for (const key of reply.keys) keys.push({ ...key, position: Buffer.from(key.position, "hex") });
		after = end.position;
	}
	return keys;
}

async function computeLiveTurnPlan(
	request: Extract<PlanRequest, { op: "plan-live-turns" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<Plan> {
	const { pin, turnCount, turns, rebuild, exactCapture } = request;
	if (rebuild) {
		const plan = planTurnRebuild(await readKeys(request, exchange, signal), pin.bytes, rebuild);
		if (plan) return plan;
	}
	if (turnCount === 0) return planLiveTurnBatch(turnCount, pin.bytes, turns, undefined, exactCapture);
	const read = async (after: number, materialize: boolean) => {
		signal.throwIfAborted();
		const reply = await exchange({ kind: "read", request: { action: "tail", pin, after, materialize } });
		if (reply?.action !== "tail" || !reply.tail) throw new Error("Expected transcript tail");
		return reply.tail;
	};
	const { key } = await read(-1, false);
	const longest =
		exactCapture === undefined && key.role === "assistant"
			? turns.reduce((n, turn) => Math.max(n, turn.role === "assistant" ? normalizeTurn(turn).content.length : 0), 0)
			: 0;
	const parts: StoredPart[] = [];
	const body: string[] = [];
	let chars = 0;
	let after = -1;
	while (longest > 0 && chars <= longest) {
		const page = await read(after, true);
		body.push(page.body);
		chars += page.body.length;
		parts.push(...page.parts.map((part) => ({ ...part, position: Buffer.from(part.position, "hex") })));
		if (page.afterPart === null) break;
		after = page.afterPart;
	}
	return planLiveTurnBatch(
		turnCount,
		pin.bytes,
		turns,
		{
			...key,
			position: Buffer.from(key.position, "hex"),
			parts,
			content: body.length ? body.join("") : undefined,
		},
		exactCapture,
	);
}

async function computeTurnSnapshotPlan(
	request: Extract<PlanRequest, { op: "plan-turn-snapshot" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<Plan> {
	const { pin, snapshot, replace } = request;
	if (Buffer.byteLength(snapshot) > TRANSCRIPT_BYTES)
		throw new ClientTranscriptRefusedError("too_large", "Transcript exceeds conversation limit");
	const keys = await readKeys(request, exchange, signal);
	const fast = planTurnSnapshot(keys, pin.bytes, snapshot);
	if (fast !== "read-text") return fast;
	const read = (page: Extract<TranscriptReadRequest, { action: "page" | "parts" }>) => {
		signal.throwIfAborted();
		return exchange({ kind: "read", request: page });
	};
	const pages: string[] = [];
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	let cursor: Extract<TranscriptReadRequest, { action: "page" }>["cursor"] = null;
	let remaining = replace ? 0 : pin.bytes;
	while (remaining > 0) {
		const reply = await read({
			action: "page",
			pin,
			cursor,
			direction: "forward",
			limit: Math.min(remaining, BATCH_BYTES),
		});
		if (reply?.action !== "page") throw new Error("Expected transcript page");
		const bytes = Buffer.from(reply.bytes, "base64");
		remaining -= bytes.length;
		pages.push(decoder.decode(bytes, { stream: true }));
		cursor = reply.cursor;
		if (cursor === null && remaining !== 0) throw new Error("Incomplete transcript plan input");
	}
	pages.push(decoder.decode());
	const parts: StoredPart[] = [];
	let after: Extract<TranscriptReadRequest, { action: "parts" }>["after"] = null;
	for (;;) {
		const reply = await read({ action: "parts", pin, after });
		if (reply?.action !== "parts") throw new Error("Expected transcript parts");
		const end = reply.parts.at(-1);
		if (!end) break;
		for (const part of reply.parts) parts.push({ ...part, position: Buffer.from(part.position, "hex") });
		after = { position: end.position, part: end.part };
	}
	const plan = planTurnSnapshot(keys, pin.bytes, snapshot, { text: replace ? null : pages.join(""), parts });
	if (plan === "read-text") throw new Error("Complete transcript plan was not available");
	return plan;
}
