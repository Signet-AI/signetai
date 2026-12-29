import type { ParsedSkillInvocation } from "@signet/core";
import type {
	TranscriptSourceFormat,
	TranscriptTurn,
	TurnRebuild,
	writeCanonicalTranscriptSnapshot,
} from "../store/jsonl";
import type { LaterTurn } from "../store/later-turns";
import type { TranscriptCopyRelation } from "../store/transcript-copy";
import type {
	TranscriptCopyPin,
	TranscriptReadPin,
	TranscriptReadRequest,
	TranscriptReadResult,
} from "../store/transcript-reader";
import type { Batch, PlanSummary } from "../store/turn-rows";

export type DeletionFenceStep =
	| { readonly cursor: Extract<TranscriptReadRequest, { action: "page" }>["cursor"] }
	| { readonly count: number; readonly hashes: readonly string[]; readonly done: boolean }
	| { readonly rewind: number };

export type CanonicalSnapshot = {
	readonly text: string;
	readonly covered: string;
	readonly later: readonly LaterTurn[];
	readonly held: readonly string[];
};

export type TurnPlanMessage =
	| { readonly kind: "fence"; readonly step: DeletionFenceStep }
	| { readonly kind: "read"; readonly request: Exclude<TranscriptReadRequest, { action: "metadata" }> }
	| { readonly kind: "stage"; readonly batch: Batch; readonly index: number };
export type TurnPlanExchange = (message: TurnPlanMessage) => Promise<TranscriptReadResult | undefined>;
export type TurnPlanResult = PlanSummary;
export type TurnConversionResult = { readonly turns: number; readonly refusal: string | null };

export const CONTENT_COMPUTE_INLINE_CHARS = 1 << 20;
const DETACHED_STRING_CHARS = 64 * 1024;
const PLAIN_VALUE_NODE_LIMIT = 100_000;

export interface NormalizedTranscript {
	readonly snapshot: string;
	readonly empty: boolean;
	readonly sourceFormat: TranscriptSourceFormat;
	readonly sha256: string;
}

export interface TranscriptSourceRead extends NormalizedTranscript {
	readonly evidence: string | null;
	readonly skills: TranscriptSkillScan;
	readonly links: number;
	readonly fingerprint: {
		readonly path: string;
		readonly sha256: string;
		readonly sizeBytes: number;
		readonly mtimeMs: number;
	};
}

export type TranscriptSkillScan =
	| { readonly status: "skipped"; readonly reason: "oversized"; readonly size: number }
	| { readonly status: "unreadable"; readonly error: string }
	| { readonly status: "parsed"; readonly records: ParsedSkillInvocation[]; readonly skipped: number };

export type CanonicalSnapshotInput = Omit<
	Parameters<typeof writeCanonicalTranscriptSnapshot>[0],
	"onLegacySessionReplaced"
>;

export type ContentComputeRequest =
	| {
			readonly op: "source";
			readonly path: string;
			readonly agentsDir: readonly string[];
			readonly harness: string;
			readonly toolOutput?: boolean;
	  }
	| {
			readonly op: "normalize";
			readonly harness: string;
			readonly raw: string;
			readonly transcript?: string;
			readonly toolOutput?: boolean;
	  }
	| { readonly op: "snapshot"; readonly raw: string; readonly transcript: string }
	| { readonly op: "write-snapshot"; readonly input: CanonicalSnapshotInput }
	| {
			readonly op: "plan-turn-snapshot";
			readonly pin: TranscriptReadPin;
			readonly turnCount: number;
			readonly snapshot: string;
			readonly replacesUntil: string | null;
	  }
	| { readonly op: "convert-turns"; readonly pin: TranscriptReadPin }
	| { readonly op: "deletion-fence"; readonly harness: string; readonly count: number; readonly hash: string }
	| { readonly op: "compare-copy"; readonly copy: TranscriptCopyPin; readonly pin: TranscriptReadPin }
	| {
			readonly op: "plan-live-turns";
			readonly pin: TranscriptReadPin;
			readonly turnCount: number;
			readonly turns: readonly TranscriptTurn[];
			readonly rebuild?: TurnRebuild;
			readonly exactCapture?: string;
	  }
	| {
			readonly op: "artifact";
			readonly transcript: string;
			readonly project: string | null;
			readonly harness: string;
			readonly session: "written" | "none" | { readonly text: string };
	  }
	| {
			readonly op: "skills";
			readonly path: string;
			readonly agentsDir: readonly string[];
			readonly maxBytes: number;
			readonly expectedBytes: number | null;
	  }
	| { readonly op: "skills-content"; readonly raw: string }
	| { readonly op: "json"; readonly value: unknown };

export interface ContentComputeResults {
	readonly source: TranscriptSourceRead;
	readonly normalize: NormalizedTranscript;
	readonly snapshot: { readonly snapshot: string; readonly sourceFormat: TranscriptSourceFormat };
	readonly "write-snapshot": CanonicalSnapshot | null;
	readonly "plan-turn-snapshot": TurnPlanResult;
	readonly "plan-live-turns": TurnPlanResult;
	readonly "convert-turns": TurnConversionResult;
	readonly "deletion-fence": null;
	readonly "compare-copy": TranscriptCopyRelation;
	readonly artifact: { readonly content: string; readonly contentSha256: string; readonly memorySentence: string };
	readonly skills: TranscriptSkillScan;
	readonly "skills-content": TranscriptSkillScan;
	readonly json: Uint8Array;
}

export type ContentComputeResult<Request extends ContentComputeRequest> = ContentComputeResults[Request["op"]];

export async function runContentCompute<Request extends ContentComputeRequest>(
	request: Request,
	signal?: AbortSignal,
): Promise<ContentComputeResult<Request>>;
export async function runContentCompute(
	request: ContentComputeRequest,
	signal?: AbortSignal,
): Promise<ContentComputeResults[ContentComputeRequest["op"]]> {
	if (request.op === "json") return new TextEncoder().encode(JSON.stringify(request.value));
	const { runContentOperation } = await import("./ops");
	return runContentOperation(request, signal);
}

function isPlainContainer(value: object): boolean {
	if (Array.isArray(value)) return true;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function plainValueChars(value: unknown, limit: number): number | null {
	let chars = 0;
	let nodes = 0;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const current = stack.pop();
		if (++nodes > PLAIN_VALUE_NODE_LIMIT) return null;
		if (typeof current === "string") {
			chars += current.length;
			if (chars > limit) return chars;
			continue;
		}
		if (typeof current !== "object" || current === null) continue;
		if (!isPlainContainer(current)) return null;
		for (const child of Array.isArray(current) ? current : Object.values(current)) stack.push(child);
	}
	return chars;
}

export function needsTurnPlanExchange(request: ContentComputeRequest) {
	return (
		request.op === "plan-turn-snapshot" ||
		request.op === "plan-live-turns" ||
		request.op === "convert-turns" ||
		request.op === "deletion-fence" ||
		request.op === "compare-copy"
	);
}

export function contentComputeChars(request: ContentComputeRequest): number {
	switch (request.op) {
		case "source":
		case "plan-turn-snapshot":
		case "plan-live-turns":
		case "convert-turns":
		case "deletion-fence":
		case "compare-copy":
			return Number.POSITIVE_INFINITY;
		case "normalize":
			return request.raw.length + (request.transcript?.length ?? 0);
		case "snapshot":
			return request.raw.length + request.transcript.length;
		case "write-snapshot":
			return request.input.transcript.length;
		case "artifact":
			return request.transcript.length + (typeof request.session === "object" ? request.session.text.length : 0);
		case "skills":
			return request.expectedBytes ?? Number.POSITIVE_INFINITY;
		case "skills-content":
			return request.raw.length;
		case "json":
			return plainValueChars(request.value, CONTENT_COMPUTE_INLINE_CHARS) ?? 0;
	}
}

export function detachLargeStrings(value: unknown, token: string, strings: string[]): unknown {
	if (typeof value === "string") {
		if (value.length <= DETACHED_STRING_CHARS) return value;
		strings.push(value);
		return `${token}${strings.length - 1}`;
	}
	if (typeof value !== "object" || value === null || !isPlainContainer(value)) return value;
	if (Array.isArray(value)) return value.map((item) => detachLargeStrings(item, token, strings));
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, detachLargeStrings(item, token, strings)]),
	);
}

export function attachLargeStrings(holder: object, token: string, strings: readonly string[]): void {
	const stack: object[] = [holder];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === undefined || !isPlainContainer(current)) continue;
		for (const [key, item] of Object.entries(current)) {
			if (typeof item === "string" && item.startsWith(token)) {
				const restored = strings[Number(item.slice(token.length))];
				if (restored === undefined) throw new Error("Content compute message lost a detached string");
				Reflect.set(current, key, restored);
			} else if (typeof item === "object" && item !== null) stack.push(item);
		}
	}
}

export function stringFields(message: Readonly<Record<string, unknown>>, count: number): string[] {
	return Array.from({ length: count }, (_, index) => {
		const value = message[`s${index}`];
		if (typeof value !== "string") throw new Error("Content compute message is missing a detached string");
		return value;
	});
}

export function stringFrame(id: number, strings: readonly string[]): Record<string, string | number> {
	const frame: Record<string, string | number> = { id, kind: "strings", count: strings.length };
	for (const [index, value] of strings.entries()) frame[`s${index}`] = value;
	return frame;
}
