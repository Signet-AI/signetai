import { splitTranscriptText } from "../store/turn-split";
import { encodeTurn, partBatches, BATCH_BYTES, turnParts } from "../store/turn-parts";
import { positionsBetween } from "../store/turn-positions";
import type { TranscriptReadPin, TranscriptReadResult } from "../store/transcript-reader";
import type { ContentComputeRequest, TurnConversionResult, TurnPlanExchange } from "./compute";

type Page = Extract<TranscriptReadResult, { action: "page" }>;

async function eachPage(
	pin: TranscriptReadPin,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
	use: (page: Buffer, offset: number) => boolean,
): Promise<boolean> {
	if (pin.bytes === 0) return true;
	let cursor: Page["cursor"] = null;
	for (let offset = 0; ; ) {
		signal.throwIfAborted();
		const request = { action: "page", pin, cursor, direction: "forward", limit: BATCH_BYTES } as const;
		const reply: TranscriptReadResult | undefined = await exchange({ kind: "read", request });
		if (reply?.action !== "page") throw new Error("Expected a transcript page");
		const page = Buffer.from(reply.bytes, "base64");
		if (!use(page, offset)) return false;
		offset += page.length;
		cursor = reply.cursor;
		if (cursor === null) return offset === pin.bytes;
	}
}

function decode(text: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
	} catch (error) {
		if (error instanceof TypeError) return undefined;
		throw error;
	}
}

export async function computeTurnConversion(
	{ pin }: Extract<ContentComputeRequest, { op: "convert-turns" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnConversionResult> {
	const original = Buffer.allocUnsafe(pin.bytes);
	const complete = await eachPage(pin, exchange, signal, (page, offset) => page.copy(original, offset) === page.length);
	if (!complete) throw new Error("Incomplete transcript conversion input");
	const text = decode(original);
	if (text === undefined) return { turns: 0, refusal: "text is not valid UTF-8" };
	const turns = splitTranscriptText(text);
	const positions = positionsBetween(null, null, turns.length);
	function* parts() {
		for (const [i, position] of positions.entries()) {
			const turn = turns[i];
			if (!turn) throw new Error("Missing transcript turn");
			yield* turnParts(encodeTurn(turn), position);
		}
	}
	let index = 0;
	for (const insert of partBatches(parts(), ({ content }) => Buffer.byteLength(content))) {
		signal.throwIfAborted();
		await exchange({ kind: "batch", batch: { retire: [], insert }, index: index++ });
	}
	const staged = { ...pin, revision: pin.revision + 1 };
	const equal = await eachPage(staged, exchange, signal, (page, offset) =>
		page.equals(original.subarray(offset, offset + page.length)),
	);
	return { turns: turns.length, refusal: equal ? null : "rows differ from the text" };
}
