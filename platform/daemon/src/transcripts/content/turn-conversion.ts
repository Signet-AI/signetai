import { splitTranscriptText } from "../store/turn-split";
import { encodeTurn, partBatches, BATCH_BYTES, turnParts } from "../store/turn-parts";
import { positionsBetween } from "../store/turn-positions";
import type { TranscriptReadPin, TranscriptReadResult } from "../store/transcript-reader";
import type { ContentComputeRequest, TurnConversionResult, TurnPlanExchange } from "./compute";

type Page = Extract<TranscriptReadResult, { action: "page" }>;

type PageSource = {
	readonly bytes: number;
	readonly read: (offset: number, cursor: Page["cursor"]) => Promise<TranscriptReadResult | undefined>;
};

export function sessionPages(pin: TranscriptReadPin, exchange: TurnPlanExchange): PageSource {
	return {
		bytes: pin.bytes,
		read: (_offset, cursor) =>
			exchange({
				kind: "read",
				request: { action: "page", pin, cursor, direction: "forward", limit: BATCH_BYTES },
			}),
	};
}

async function eachPage(
	source: PageSource,
	signal: AbortSignal,
	use: (page: Buffer, offset: number) => boolean,
): Promise<boolean> {
	if (source.bytes === 0) return true;
	let cursor: Page["cursor"] = null;
	for (let offset = 0; ; ) {
		signal.throwIfAborted();
		const reply = await source.read(offset, cursor);
		if (reply?.action !== "page") throw new Error("Expected a transcript page");
		const page = Buffer.from(reply.bytes, "base64");
		if (!use(page, offset)) return false;
		offset += page.length;
		cursor = reply.cursor;
		if (cursor === null) return offset === source.bytes;
	}
}

export function decodeUtf8(text: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
	} catch (error) {
		if (error instanceof TypeError) return undefined;
		throw error;
	}
}

export async function readAllPages(source: PageSource, signal: AbortSignal): Promise<Buffer> {
	const text = Buffer.allocUnsafe(source.bytes);
	const complete = await eachPage(source, signal, (page, offset) => page.copy(text, offset) === page.length);
	if (!complete) throw new Error("Incomplete transcript text");
	return text;
}

export async function computeTurnConversion(
	{ pin }: Extract<ContentComputeRequest, { op: "convert-turns" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnConversionResult> {
	const original = await readAllPages(sessionPages(pin, exchange), signal);
	const text = decodeUtf8(original);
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
		await exchange({ kind: "stage", batch: { retire: [], insert }, index: index++ });
	}
	const staged = { ...pin, revision: pin.revision + 1 };
	const equal = await eachPage(sessionPages(staged, exchange), signal, (page, offset) =>
		page.equals(original.subarray(offset, offset + page.length)),
	);
	return { turns: turns.length, refusal: equal ? null : "rows differ from the text" };
}
