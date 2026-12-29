import { ClientTranscriptRefusedError } from "../capture/client-file";
import type { TranscriptReadPin, TranscriptReadRequest } from "../store/transcript-reader";
import { planTurnSnapshot } from "../store/turn-row-merge";
import { BATCH_BYTES, TRANSCRIPT_BYTES } from "../store/turn-parts";
import type { StoredPart, TurnKey } from "../store/turn-rows";
import type { TurnPlanExchange, TurnPlanResult } from "./compute";

export async function computeTurnSnapshotPlan(
	pin: TranscriptReadPin,
	snapshot: string,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnPlanResult> {
	if (Buffer.byteLength(snapshot) > TRANSCRIPT_BYTES)
		throw new ClientTranscriptRefusedError("too_large", "Transcript exceeds conversation limit");
	const read = (request: Exclude<TranscriptReadRequest, { action: "metadata" }>) => {
		signal.throwIfAborted();
		return exchange({ kind: "read", request });
	};
	const keys: TurnKey[] = [];
	let last: string | null = null;
	for (;;) {
		const reply = await read({ action: "keys", pin, after: last });
		if (reply?.action !== "keys") throw new Error("Expected transcript keys");
		const end = reply.keys.at(-1);
		if (!end) break;
		for (const key of reply.keys) keys.push({ ...key, position: Buffer.from(key.position, "hex") });
		last = end.position;
	}
	const plan = (stored?: { text: string; parts: readonly StoredPart[] }) => {
		try {
			return planTurnSnapshot(keys, pin.bytes, snapshot, stored);
		} catch (error) {
			if (error instanceof RangeError && error.message.endsWith("exceeds conversation limit"))
				throw new ClientTranscriptRefusedError("too_large", error.message);
			throw error;
		}
	};
	let result = plan();
	if (result === "read-text") {
		const pages: string[] = [];
		const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
		let cursor: Extract<TranscriptReadRequest, { action: "page" }>["cursor"] = null;
		let remaining = pin.bytes;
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
		result = plan({ text: pages.join(""), parts });
	}
	if (result === "read-text") throw new Error("Complete transcript plan was not available");
	const { batches, ...summary } = result;
	for (const [index, batch] of batches.entries()) {
		signal.throwIfAborted();
		await exchange({ kind: "batch", batch, index });
	}
	return { ...summary, batchCount: batches.length };
}
