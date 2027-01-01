import type {
	DomainWriteHeader,
	IsolationPrincipal,
	ReaderInput,
	RecallEpoch,
	RecallItem,
	RecallLedgerPage,
	RecallPromptBudget,
	RecallSelection,
} from "@signet/core-binding";
import { type ReadScope, requireReadScope } from "@signet/core";
import { resolveAgentId } from "../../agents/identity/agent-id";
import { agentScope } from "../../agents/identity/removal";
import { getDbAccessorPath } from "../../db/owner/accessor";
import type { DbOwnerDomainRequest } from "../../db/owner/protocol";
import { getDbOwner } from "../../db/owner/runtime";
import { MAX_DB_OWNER_DEADLINE_MS } from "../../db/owner/client";
import { cancellableOwner } from "../../db/owner/sql";
import { logger } from "../../runtime/logging/logger";
import { scopeReader } from "../scope/read-scope";

const DELIVERY_DEADLINE_MS = 30_000;
const CLAIM_OUTCOME_WAIT_MS = 30_000;
const DELIVERED_LOOKUP_LIMIT = 10_000;
const DELIVERED_PAGE_ROWS = 1_000;

export interface RecallDedupeMeta {
	readonly enabled: boolean;
	readonly contextEpoch?: number;
	readonly suppressed: number;
	readonly repeatedReturned: number;
	readonly failedOpen?: boolean;
}

export interface ClaimRecallItemsOptions<T extends RecallItem> {
	readonly sessionKey?: string | null;
	readonly agentId?: string | null;
	readonly surface: string;
	readonly mode: string;
	readonly items: readonly T[];
	readonly promptBudget?: RecallPromptBudget;
	readonly signal?: AbortSignal;
	readonly deadlineAt?: number;
	readonly readScope: ReadScope;
}

export interface ApplyRecallDedupeOptions<T extends RecallItem> extends ClaimRecallItemsOptions<T> {
	readonly includeRecalled?: boolean;
	readonly claim: boolean;
	readonly markRepeated?: (item: T) => T;
}

interface DeliveryCall {
	readonly request: Extract<DbOwnerDomainRequest, { readonly command: { readonly op: `recall.${string}` } }>;
	readonly lane: "read" | "write";
	readonly deadlineMs: number;
	readonly commitDeadlineAt?: number;
	readonly workUnits: number;
	readonly signal?: AbortSignal;
}

function remainingMs(deadlineAt: number): number {
	const remaining = Math.floor(deadlineAt - Date.now());
	if (remaining <= 0) throw new Error("Recall dedupe deadline passed");
	return remaining;
}

async function submit<Result>(call: DeliveryCall): Promise<Result> {
	const owner = cancellableOwner(await getDbOwner(getDbAccessorPath()), call.signal);
	const commitDeadlineMs = call.commitDeadlineAt === undefined ? undefined : remainingMs(call.commitDeadlineAt);
	return await owner.submit<Result>(call.request, {
		operation: call.request.command.op,
		lane: call.lane,
		workloadClass: "foreground",
		...(commitDeadlineMs === undefined
			? { deadlineMs: call.deadlineMs }
			: {
					deadlineMs: Math.min(MAX_DB_OWNER_DEADLINE_MS, commitDeadlineMs + CLAIM_OUTCOME_WAIT_MS),
					commitDeadlineMs,
				}),
		estimatedWorkUnits: Math.max(1, call.workUnits),
	}).result;
}

function normalizeSessionKey(sessionKey: string | null | undefined): string | null {
	return sessionKey?.trim() || null;
}

function normalizeAgentId(agentId: string | null | undefined, sessionKey: string): string {
	return agentId?.trim() || resolveAgentId({ sessionKey });
}

function ledgerReader(scope: ReadScope, agentId: string): ReaderInput {
	return { ...scopeReader(scope), requestedReach: { kind: "own", agentId }, now: new Date().toISOString() };
}

export function recallWriteHeader(
	principal: IsolationPrincipal,
	agentId: string,
	deadlineMs = DELIVERY_DEADLINE_MS,
): DomainWriteHeader {
	return {
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "principal", principal },
		target: { kind: "agent", scope: agentScope(agentId) },
	};
}

export function wireRecallItem(item: RecallItem): RecallItem {
	return { id: item.id, score: item.score, source: item.source, readProvenance: item.readProvenance };
}

async function selectRecall<T extends RecallItem>(
	opts: ApplyRecallDedupeOptions<T>,
	sessionKey: string,
	agentId: string,
	reader: ReaderInput,
): Promise<RecallSelection> {
	const deadlineAt = opts.deadlineAt ?? Date.now() + DELIVERY_DEADLINE_MS;
	const deadlineMs = remainingMs(deadlineAt);
	const call = { deadlineMs, workUnits: opts.items.length, signal: opts.signal };
	const includeRecalled = opts.includeRecalled === true;
	if (opts.items.length === 0 || !opts.claim || includeRecalled) {
		const known = await submit<RecallSelection>({
			...call,
			lane: "read",
			request: {
				kind: "domain",
				ownerKind: "recall_check",
				command: {
					op: "recall.check",
					payload: {
						reader,
						target: agentScope(agentId),
						input: { sessionKey, itemIds: opts.items.map((item) => item.id), includeRecalled },
					},
				},
			},
		});
		if (!includeRecalled || known.repeated.length === known.accepted.length) return known;
	}
	return await submit({
		...call,
		lane: "write",
		commitDeadlineAt: deadlineAt,
		request: {
			kind: "domain",
			ownerKind: "recall_claim",
			command: {
				op: "recall.claim",
				payload: {
					...recallWriteHeader(reader.principal, agentId, deadlineMs),
					input: {
						reader,
						sessionKey,
						items: opts.items.map(wireRecallItem),
						surface: opts.surface,
						mode: opts.mode,
						includeRecalled,
						...(opts.promptBudget ? { promptBudget: opts.promptBudget } : {}),
					},
				},
			},
		},
	});
}

export async function applyRecallDedupeAsync<T extends RecallItem>(
	opts: ApplyRecallDedupeOptions<T>,
): Promise<{ readonly items: T[]; readonly meta: RecallDedupeMeta }> {
	const scope = requireReadScope(opts.readScope);
	const sessionKey = normalizeSessionKey(opts.sessionKey);
	if (!sessionKey) return { items: [...opts.items], meta: { enabled: false, suppressed: 0, repeatedReturned: 0 } };
	const agentId = normalizeAgentId(opts.agentId, sessionKey);
	const reader = ledgerReader(scope, agentId);
	try {
		const selection = await selectRecall(opts, sessionKey, agentId, reader);
		const repeated = new Set(selection.repeated);
		return {
			items: selection.accepted.flatMap((index) =>
				opts.items
					.slice(index, index + 1)
					.map((item) => (repeated.has(index) && opts.markRepeated ? opts.markRepeated(item) : item)),
			),
			meta: {
				enabled: true,
				contextEpoch: selection.contextEpoch,
				suppressed: selection.suppressed,
				repeatedReturned: repeated.size,
			},
		};
	} catch (error) {
		logger.warn("memory", "Recall dedupe failed open", {
			error: error instanceof Error ? error.message : String(error),
			sessionKey,
			agentId,
		});
		return {
			items: [...opts.items],
			meta: { enabled: false, suppressed: 0, repeatedReturned: 0, failedOpen: true },
		};
	}
}

export async function claimRecallItemsAsync<T extends RecallItem>(
	opts: ClaimRecallItemsOptions<T>,
): Promise<{ readonly items: T[]; readonly meta: RecallDedupeMeta }> {
	return applyRecallDedupeAsync({ ...opts, claim: true });
}

export async function readDeliveredItems(input: {
	readonly sessionKey: string;
	readonly agentId: string;
	readonly readScope: ReadScope;
	readonly signal?: AbortSignal;
}): Promise<ReadonlySet<string>> {
	const delivered = new Set<string>();
	let before: number | null = null;
	do {
		const page: RecallLedgerPage = await submit<RecallLedgerPage>({
			lane: "read",
			deadlineMs: DELIVERY_DEADLINE_MS,
			workUnits: DELIVERED_PAGE_ROWS,
			signal: input.signal,
			request: {
				kind: "domain",
				ownerKind: "recall_ledger",
				command: {
					op: "recall.ledgerRead",
					payload: {
						reader: ledgerReader(input.readScope, input.agentId),
						target: agentScope(input.agentId),
						input: { sessionKey: input.sessionKey, before, limit: DELIVERED_PAGE_ROWS },
					},
				},
			},
		});
		for (const id of page.itemIds) delivered.add(id);
		before = page.nextCursor;
	} while (before !== null && delivered.size < DELIVERED_LOOKUP_LIMIT);
	return delivered;
}

export async function advanceRecallContextEpochAsync(input: {
	readonly sessionKey?: string | null;
	readonly agentId?: string | null;
	readonly principal: IsolationPrincipal;
	readonly reason: string;
	readonly sourceRef?: string | null;
}): Promise<{ readonly advanced: boolean; readonly contextEpoch?: number; readonly failedOpen?: boolean }> {
	const sessionKey = normalizeSessionKey(input.sessionKey);
	if (!sessionKey) return { advanced: false };
	const agentId = normalizeAgentId(input.agentId, sessionKey);
	try {
		const { contextEpoch } = await submit<RecallEpoch>({
			lane: "write",
			deadlineMs: DELIVERY_DEADLINE_MS,
			workUnits: 1,
			request: {
				kind: "domain",
				ownerKind: "recall_epoch",
				command: {
					op: "recall.advanceEpoch",
					payload: {
						...recallWriteHeader(input.principal, agentId),
						input: { sessionKey, reason: input.reason, sourceRef: input.sourceRef ?? null },
					},
				},
			},
		});
		return { advanced: true, contextEpoch };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "AUTHORITY_CHANGED")
			throw new Error("agent_write_fenced", { cause: error });
		logger.warn("memory", "Failed to advance recall context epoch", {
			error: error instanceof Error ? error.message : String(error),
			sessionKey,
			agentId,
		});
		return { advanced: false, failedOpen: true };
	}
}
