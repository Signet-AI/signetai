import { transcriptCopyRelation, type TranscriptCopyRelation } from "../store/transcript-copy";
import type { ContentComputeRequest, TurnPlanExchange } from "./compute";
import { decodeUtf8, readAllPages, sessionPages } from "./turn-conversion";

export async function computeCopyRelation(
	{ copy, pin }: Extract<ContentComputeRequest, { op: "compare-copy" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TranscriptCopyRelation> {
	const pages = {
		bytes: copy.bytes,
		read: (offset: number) => exchange({ kind: "read", request: { action: "copy", copy, offset } }),
	};
	const copied = decodeUtf8(await readAllPages(pages, signal));
	const session = decodeUtf8(await readAllPages(sessionPages(pin, exchange), signal));
	return copied === undefined || session === undefined
		? "different"
		: transcriptCopyRelation(copy.kind, copied, session);
}
