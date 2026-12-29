import type { HeadCommit } from "@signet/core-binding";
import { type ReadScope, requireReadScope } from "@signet/core";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";

export { MEMORY_HEAD_MAX_TOKENS } from "./budget";
export type MemoryHeadWriteResult =
	| { readonly ok: true; readonly revision: number }
	| { readonly ok: false; readonly error: string; readonly code?: "busy" | "invalid" | "unavailable" };

export type MemoryHeadRequest =
	| { readonly action: "read"; readonly agentId: string; readonly passId?: string }
	| { readonly action: "publish"; readonly agentId: string }
	| { readonly action: "validate"; readonly input: MemoryHeadCommitInput }
	| {
			readonly action: "inspect";
			readonly agentId: string;
			readonly content: string;
			readonly readScope: ReadScope;
	  }
	| {
			readonly action: "commit";
			readonly input: {
				readonly agentId: string;
				readonly passId: string;
				readonly entries: readonly {
					readonly entryId: string;
					readonly text: string;
					readonly support: readonly Record<string, unknown>[];
				}[];
			};
	  };

export async function requestMemoryHead<Result>(request: MemoryHeadRequest): Promise<Result> {
	if (request.action === "inspect") requireReadScope(request.readScope);
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	return owner.submit<Result>(
		{ kind: "memory_head", request },
		{
			operation: `memory-head.${request.action}`,
			lane:
				request.action === "read" || request.action === "inspect" || request.action === "validate" ? "read" : "write",
			deadlineMs: 5000,
			estimatedWorkUnits: 1000,
		},
	).result;
}
export function writeMemoryHead(
	_content: string,
	_opts?: { readonly agentId?: string; readonly owner?: string },
): MemoryHeadWriteResult {
	return {
		ok: false,
		code: "invalid",
		error: "Legacy synthesis writer disabled; curated memory head is authoritative",
	};
}

export type MemoryHeadResult = {
	readonly ok: boolean;
	readonly code?: string;
	readonly error?: string;
	readonly revision?: number;
	readonly hash?: string;
	readonly changedIds?: readonly string[];
};
export type MemoryHeadCommitInput = Extract<MemoryHeadRequest, { action: "commit" }>["input"];
export function nativeHeadInput(input: MemoryHeadCommitInput): HeadCommit {
	return {
		passId: input.passId,
		entries: input.entries.map(({ entryId, text, support }) => ({
			entryId,
			text,
			support: support.map((item) => ({
				source_ref:
					typeof item.source_ref === "string"
						? item.source_ref
						: typeof item.sourceRef === "string"
							? item.sourceRef
							: "",
				quote: typeof item.quote === "string" ? item.quote : "",
			})),
		})),
	};
}

export interface MemoryHeadCommitter {
	read(agentId: string, passId?: string): Promise<Record<string, unknown>>;
	commit(input: MemoryHeadCommitInput): Promise<MemoryHeadResult>;
}
export async function readCuratedMemoryHead(agentId: string, passId?: string): Promise<Record<string, unknown>> {
	const request =
		passId === undefined ? ({ action: "read", agentId } as const) : ({ action: "read", agentId, passId } as const);
	const head = await requestMemoryHead<Record<string, unknown>>(request);
	if (head.publication !== "pending") return head;
	let publicationError: unknown;
	try {
		const publication = await requestMemoryHead<Record<string, unknown>>({ action: "publish", agentId });
		publicationError = publication.publicationError;
	} catch (error) {
		publicationError = error instanceof Error ? error.message : String(error);
	}
	const refreshed = await requestMemoryHead<Record<string, unknown>>(request);
	return publicationError === undefined || refreshed.publication !== "pending"
		? refreshed
		: { ...refreshed, publicationError };
}
export function commitCuratedMemoryHead(input: MemoryHeadCommitInput): Promise<MemoryHeadResult> {
	return requestMemoryHead({ action: "commit", input });
}
