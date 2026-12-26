import {
	type AccountingProvenance,
	type LlmCacheRequestAccounting,
	type LlmUsage,
	ROUTING_TARGET_KINDS,
	type RoutingTargetKind,
	attempt,
} from "@signet/core";

export interface DreamingInferenceAttempt {
	readonly targetRef: string;
	readonly account?: string;
	readonly kind?: RoutingTargetKind;
	readonly ok: boolean;
	readonly usage?: LlmUsage | null;
	readonly billedCost?: number | null;
	readonly running?: boolean;
}

export class DreamingInferenceError extends Error {
	readonly attempts: readonly DreamingInferenceAttempt[];

	constructor(message: string, attempts: readonly DreamingInferenceAttempt[]) {
		super(message);
		this.name = "DreamingInferenceError";
		this.attempts = attempts;
	}
}

export interface DreamingInferenceTarget {
	readonly targetRef: string;
	readonly account: string | null;
	readonly kind: RoutingTargetKind | null;
	readonly ok: boolean;
	readonly running?: true;
	readonly tokens: number | null;
	readonly cost: number | null;
}

export interface DreamingPassUsage {
	readonly usage: LlmUsage | null;
	readonly targets: readonly DreamingInferenceTarget[];
}

function sum(values: readonly (number | null | undefined)[]): number | null {
	const known = values.filter((value): value is number => typeof value === "number");
	return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
}

function cacheRequests(usages: readonly LlmUsage[]): LlmCacheRequestAccounting | null {
	const known = usages.flatMap((usage) => (usage.cacheRequests ? [usage.cacheRequests] : []));
	if (known.length === 0) return null;
	return {
		requests: known.reduce((total, item) => total + item.requests, 0),
		hits: known.reduce((total, item) => total + item.hits, 0),
		misses: known.reduce((total, item) => total + item.misses, 0),
		unknown: known.reduce((total, item) => total + item.unknown, 0),
		writes: known.reduce((total, item) => total + item.writes, 0),
	};
}

function provenance(usages: readonly LlmUsage[]): AccountingProvenance | undefined {
	const values = new Set(usages.map((usage) => usage.accountingProvenance));
	const [only] = values;
	return values.size === 1 ? only : undefined;
}

export function dreamingPassUsage(attempts: readonly DreamingInferenceAttempt[]): DreamingPassUsage {
	const billed = attempts.flatMap((attempt) =>
		attempt.usage ? [{ usage: attempt.usage, cost: attempt.billedCost ?? null }] : [],
	);
	const usages = billed.map((item) => item.usage);
	const accounting = provenance(usages);
	const cache = cacheRequests(usages);
	const peaks = usages.flatMap((usage) =>
		typeof usage.peakContextTokens === "number" ? [usage.peakContextTokens] : [],
	);
	return {
		usage:
			usages.length === 0
				? null
				: {
						inputTokens: sum(usages.map((usage) => usage.inputTokens)),
						outputTokens: sum(usages.map((usage) => usage.outputTokens)),
						cacheReadTokens: sum(usages.map((usage) => usage.cacheReadTokens)),
						cacheCreationTokens: sum(usages.map((usage) => usage.cacheCreationTokens)),
						totalTokens: sum(usages.map((usage) => usage.totalTokens)),
						totalCost: billed.some((item) => item.cost === null) ? null : sum(billed.map((item) => item.cost)),
						totalDurationMs: sum(usages.map((usage) => usage.totalDurationMs)),
						...(accounting ? { accountingProvenance: accounting } : {}),
						...(cache ? { cacheRequests: cache } : {}),
						peakContextTokens: peaks.length === 0 ? null : Math.max(...peaks),
					},
		targets: attempts.map((attempt) => ({
			targetRef: attempt.targetRef,
			account: attempt.account ?? null,
			kind: attempt.kind ?? null,
			ok: attempt.ok,
			...(attempt.running ? { running: true as const } : {}),
			tokens: attempt.usage?.totalTokens ?? null,
			cost: attempt.usage ? (attempt.billedCost ?? null) : null,
		})),
	};
}

export function inferenceTargetsJson(spent: DreamingPassUsage): string | null {
	return spent.targets.length === 0 ? null : JSON.stringify(spent.targets);
}

export interface DreamingUsageCheckpoint {
	update(attempts: readonly DreamingInferenceAttempt[]): void;
	close(): Promise<void>;
}

export function dreamingUsageCheckpoint(
	write: (spent: DreamingPassUsage) => Promise<void>,
	intervalMs: number,
	onError: (error: unknown) => void,
): DreamingUsageCheckpoint {
	let latest: readonly DreamingInferenceAttempt[] | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let flight: Promise<void> | undefined;
	let writtenAt = Number.NEGATIVE_INFINITY;
	let closed = false;
	const schedule = (): void => {
		if (closed || timer || flight || latest === null) return;
		timer = setTimeout(flush, Math.max(0, writtenAt + intervalMs - Date.now()));
	};
	const flush = (): void => {
		timer = undefined;
		if (closed || flight || latest === null) return;
		const spent = dreamingPassUsage(latest);
		latest = null;
		writtenAt = Date.now();
		flight = write(spent)
			.catch(onError)
			.finally(() => {
				flight = undefined;
				schedule();
			});
	};
	return {
		update(attempts) {
			latest = attempts;
			schedule();
		},
		async close() {
			closed = true;
			clearTimeout(timer);
			timer = undefined;
			await flight;
		},
	};
}

export function parseDreamingInferenceTargets(json: string | null): readonly DreamingInferenceTarget[] | null {
	if (json === null) return null;
	const parsed: unknown = attempt(() => JSON.parse(json));
	if (!Array.isArray(parsed)) return null;
	return parsed.flatMap((item): DreamingInferenceTarget[] => {
		if (typeof item !== "object" || item === null) return [];
		const targetRef: unknown = Reflect.get(item, "targetRef");
		const account: unknown = Reflect.get(item, "account");
		const kind: unknown = Reflect.get(item, "kind");
		const ok: unknown = Reflect.get(item, "ok");
		const tokens: unknown = Reflect.get(item, "tokens");
		const cost: unknown = Reflect.get(item, "cost");
		const running: unknown = Reflect.get(item, "running");
		if (typeof targetRef !== "string" || typeof ok !== "boolean") return [];
		return [
			{
				targetRef,
				account: typeof account === "string" ? account : null,
				kind: isTargetKind(kind) ? kind : null,
				ok,
				...(running === true ? { running } : {}),
				tokens: typeof tokens === "number" ? tokens : null,
				cost: typeof cost === "number" ? cost : null,
			},
		];
	});
}

function isTargetKind(value: unknown): value is RoutingTargetKind {
	return (ROUTING_TARGET_KINDS as readonly unknown[]).includes(value);
}
