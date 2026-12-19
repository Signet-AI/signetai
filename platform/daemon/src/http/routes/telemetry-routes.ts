import { readPointerMiddleware } from "../../recall/scope/pointers";
import { registerPublicReadResponse, publicReadValue } from "../../recall/scope/public-response";
import { withRegisteredDbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { resolveRouteReadScope, resolveKnowledgeReadScope } from "./read-scope";
import { realpathSync } from "node:fs";
import { type AccountingSummaryProvenance, redactCredentials } from "@signet/core";
import type { Hono } from "hono";
import type { ErrorStage } from "../../telemetry/usage/analytics.js";
import { requirePermission } from "../../auth";
import { getDbAccessor } from "../../db/owner/accessor.js";
import { readScopedCheckpoints, readLegacyContinuity } from "../../telemetry/diagnostics/diagnostics.js";
import { type LogCategory, logger } from "../../runtime/logging/logger.js";
import { listMemorySearchTelemetry, streamMemorySearchTelemetry } from "../../telemetry/search/memory-search.js";
import {
	addResourceUtilizationSample,
	emptyResourceUtilizationStats,
} from "../../telemetry/pressure/resource-telemetry.js";
import { redactRecentRemembers } from "../../sessions/checkpoints.js";
import type { CheckpointRow, ContinuityResponse } from "@signet/core-binding";
import { contentRead } from "../../recall/scope/content-read";
import { scopeReader } from "../../recall/scope/read-scope";
import type { TelemetryEventType } from "../../telemetry/usage/telemetry.js";
import { analyticsCollector, authConfig, providerTracker, telemetryRef } from "./state.js";
import { resolveScopedProject } from "./utils.js";

interface AccountingCoverageTotals {
	calls: number;
	tokens: number;
	cost: number;
}

type AccountingCoverage = Record<AccountingSummaryProvenance, AccountingCoverageTotals>;

interface DreamingCacheAccountingTotals {
	cacheRequests: number;
	cacheHits: number;
	cacheMisses: number;
	cacheUnknown: number;
	cacheWrites: number;
	cacheAccountingAvailablePasses: number;
	cacheAccountingUnavailablePasses: number;
}

type DreamingCacheAccountingDimension = "provider" | "model" | "workloadClass";

export function emptyDreamingCacheAccounting(): DreamingCacheAccountingTotals {
	return {
		cacheRequests: 0,
		cacheHits: 0,
		cacheMisses: 0,
		cacheUnknown: 0,
		cacheWrites: 0,
		cacheAccountingAvailablePasses: 0,
		cacheAccountingUnavailablePasses: 0,
	};
}

export function dreamingCacheHitRate(totals: DreamingCacheAccountingTotals): number | null {
	const classifiedRequests = totals.cacheHits + totals.cacheMisses;
	return classifiedRequests === 0 ? null : totals.cacheHits / classifiedRequests;
}

export function addDreamingCacheAccounting(
	totals: DreamingCacheAccountingTotals,
	properties: Readonly<Record<string, unknown>>,
): void {
	if (properties.cacheAccountingAvailable === true) totals.cacheAccountingAvailablePasses++;
	else if (properties.cacheAccountingAvailable === false) totals.cacheAccountingUnavailablePasses++;
	if (properties.cacheAccountingAvailable !== true) return;
	for (const key of ["cacheRequests", "cacheHits", "cacheMisses", "cacheUnknown", "cacheWrites"] as const) {
		const value = numberProperty(properties, key);
		if (value !== null) totals[key] += value;
	}
}

export function addDreamingCacheAccountingByDimension(
	totalsByDimension: Map<string, DreamingCacheAccountingTotals>,
	properties: Readonly<Record<string, unknown>>,
	dimension: DreamingCacheAccountingDimension,
): void {
	const rawValue = properties[dimension];
	const value = typeof rawValue === "string" && rawValue.length > 0 ? rawValue : "unknown";
	const totals = totalsByDimension.get(value) ?? emptyDreamingCacheAccounting();
	addDreamingCacheAccounting(totals, properties);
	totalsByDimension.set(value, totals);
}

function dreamingCacheAccountingDimensionRows(
	totalsByDimension: ReadonlyMap<string, DreamingCacheAccountingTotals>,
	dimension: DreamingCacheAccountingDimension,
): Array<Record<string, string | number | null>> {
	return [...totalsByDimension.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([value, totals]) => ({
			[dimension]: value,
			...totals,
			hitRate: dreamingCacheHitRate(totals),
		}));
}

export function emptyAccountingCoverage(): AccountingCoverage {
	return {
		provider_reported: { calls: 0, tokens: 0, cost: 0 },
		locally_estimated: { calls: 0, tokens: 0, cost: 0 },
		configured_rate: { calls: 0, tokens: 0, cost: 0 },
		local_zero_cost: { calls: 0, tokens: 0, cost: 0 },
		unavailable: { calls: 0, tokens: 0, cost: 0 },
		mixed: { calls: 0, tokens: 0, cost: 0 },
	};
}

export function addAccountingCoverage(
	coverage: AccountingCoverage,
	value: unknown,
	tokens: number | null,
	cost: number | null,
): void {
	const provenance: AccountingSummaryProvenance =
		value === "provider_reported" ||
		value === "locally_estimated" ||
		value === "configured_rate" ||
		value === "local_zero_cost" ||
		value === "mixed"
			? value
			: "unavailable";
	const totals = coverage[provenance];
	totals.calls++;
	if (typeof tokens === "number" && Number.isFinite(tokens)) totals.tokens += tokens;
	if (typeof cost === "number" && Number.isFinite(cost)) totals.cost += cost;
}

function numberProperty(properties: Readonly<Record<string, unknown>>, key: string): number | null {
	const value = properties[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function totalTokens(
	properties: Readonly<Record<string, unknown>>,
	totalKey: string,
	inputKey: string,
	outputKey: string,
): number | null {
	const total = numberProperty(properties, totalKey);
	if (total !== null) return total;
	const input = numberProperty(properties, inputKey);
	const output = numberProperty(properties, outputKey);
	return input === null && output === null ? null : (input ?? 0) + (output ?? 0);
}

function boundedTelemetryLimit(raw: string | undefined, fallback: number, maximum: number): number {
	const parsed = Number.parseInt(raw ?? "", 10);
	return Number.isSafeInteger(parsed) ? Math.min(Math.max(parsed, 1), maximum) : fallback;
}

function continuityRecords(result: ContinuityResponse): ReadonlyArray<Record<string, unknown> & { readonly score: number }> {
	if (result.kind === "latest")
		return result.rows.map((row) => ({ project: row.project, score: row.score, created_at: row.createdAt }));
	return result.rows.map((row) => ({
		id: row.id,
		session_key: row.sessionKey,
		project: row.project,
		harness: row.harness,
		score: row.score,
		memories_recalled: row.memoriesRecalled,
		memories_used: row.memoriesUsed,
		novel_context_count: row.novelContextCount,
		reasoning: row.reasoning,
		created_at: row.createdAt,
	}));
}

function checkpointRecord(row: CheckpointRow): Record<string, unknown> {
	return {
		id: row.id,
		agent_id: row.agentId,
		session_key: row.sessionKey,
		harness: row.harness,
		project: row.project,
		project_normalized: row.projectNormalized,
		trigger: row.trigger,
		digest: redactCredentials(row.digest),
		prompt_count: row.promptCount,
		memory_queries: row.memoryQueries,
		recent_remembers: redactRecentRemembers(row.recentRemembers),
		created_at: row.createdAt,
	};
}

export function registerTelemetryRoutes(app: Hono): void {
	app.use("*", readPointerMiddleware);
	registerPublicReadResponse(app, "/api/telemetry/*");
	registerPublicReadResponse(app, "/api/checkpoints");
	registerPublicReadResponse(app, "/api/checkpoints/*");
	app.use("/api/analytics", async (c, next) => {
		return requirePermission("analytics", authConfig)(c, next);
	});
	app.use("/api/analytics/*", async (c, next) => {
		return requirePermission("analytics", authConfig)(c, next);
	});
	app.use("/api/telemetry/*", async (c, next) => {
		return requirePermission("analytics", authConfig)(c, next);
	});
	app.use("/api/timeline/*", async (c, next) => {
		return requirePermission("analytics", authConfig)(c, next);
	});

	app.use("*", async (c, next) => {
		const scoped =
			c.req.path === "/api/checkpoints" ||
			c.req.path.startsWith("/api/checkpoints/") ||
			c.req.path === "/api/telemetry/memory-search" ||
			c.req.path === "/api/telemetry/memory-search/export" ||
			c.req.path === "/api/analytics/continuity" ||
			c.req.path === "/api/analytics/continuity/latest";
		if (
			c.get("organization") &&
			!scoped &&
			(c.req.path.startsWith("/api/analytics/") ||
				c.req.path.startsWith("/api/telemetry/") ||
				c.req.path.startsWith("/api/timeline/"))
		)
			return c.json({ error: "This diagnostic has no content read scope", reason: "org_policy" }, 403);
		return next();
	});

	app.get("/api/analytics/usage", (c) => {
		return c.json(analyticsCollector.getUsage());
	});

	app.get("/api/analytics/errors", (c) => {
		const stage = c.req.query("stage") as ErrorStage | undefined;
		const since = c.req.query("since") ?? undefined;
		const limitRaw = c.req.query("limit");
		const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
		return c.json({
			errors: analyticsCollector.getErrors({ stage, since, limit }),
			summary: analyticsCollector.getErrorSummary(),
		});
	});

	app.get("/api/analytics/latency", (c) => {
		return c.json(analyticsCollector.getLatency());
	});

	app.get("/api/analytics/logs", (c) => {
		const limit = Number.parseInt(c.req.query("limit") || "100", 10);
		const level = c.req.query("level") as "debug" | "info" | "warn" | "error" | undefined;
		const category = c.req.query("category") as LogCategory | undefined;
		const sinceRaw = c.req.query("since");
		const since = sinceRaw ? new Date(sinceRaw) : undefined;
		const logs = logger.getRecent({ limit, level, category, since });
		return c.json({ logs, count: logs.length });
	});

	app.get("/api/analytics/memory-safety", async (c) => {
		const mutationHealth = await withRegisteredDbOwnerMaintenance((owner) => owner.diagnostics(providerTracker.stats));
		if (!mutationHealth) return c.json({ error: "Database owner unavailable" }, 503);
		const recentMutationErrors = analyticsCollector.getErrors({
			stage: "mutation",
			limit: 50,
		});
		return c.json({
			mutation: mutationHealth.mutation,
			recentErrors: recentMutationErrors,
			errorSummary: analyticsCollector.getErrorSummary(),
		});
	});

	app.get("/api/analytics/continuity", async (c) => {
		const project = c.req.query("project");
		const limit = Number.parseInt(c.req.query("limit") ?? "50", 10);

		const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
		if (resolved instanceof Response) return resolved;
		const { result } = await contentRead(
			scopeReader(resolved.scope),
			{ op: "continuity", latest: false, project: project ?? null, limit },
			c.req.raw.signal,
		);
		const scores = continuityRecords(result);

		const scoreValues = scores.map((s) => s.score).reverse();
		const trend = scoreValues.length >= 2 ? scoreValues[scoreValues.length - 1] - scoreValues[0] : 0;
		const avg = scoreValues.length > 0 ? scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length : 0;

		return c.json({
			scores,
			summary: {
				count: scores.length,
				average: Math.round(avg * 100) / 100,
				trend: Math.round(trend * 100) / 100,
				latest: scores[0]?.score ?? null,
			},
		});
	});

	app.get("/api/analytics/continuity/latest", async (c) => {
		const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
		if (resolved instanceof Response) return resolved;
		const { result } = await contentRead(
			scopeReader(resolved.scope),
			{ op: "continuity", latest: true, project: null, limit: 500 },
			c.req.raw.signal,
		);
		return c.json({ scores: continuityRecords(result) });
	});

	app.get("/api/telemetry/events", async (c) => {
		if (!telemetryRef) {
			return c.json({ events: [], enabled: false });
		}
		const event = c.req.query("event") as TelemetryEventType | undefined;
		const since = c.req.query("since");
		const until = c.req.query("until");
		const limit = boundedTelemetryLimit(c.req.query("limit"), 100, 10_000);
		const events = await telemetryRef.query({ event, since, until, limit });
		return c.json({ events, enabled: true });
	});

	app.get("/api/telemetry/health", (c) => {
		if (!telemetryRef) return c.json({ enabled: false });
		return c.json({ enabled: true, ...telemetryRef.deliveryHealth() });
	});

	app.get("/api/telemetry/memory-search", async (c) => {
		const scope = await resolveKnowledgeReadScope(c, c.req.query("agent_id") ?? c.req.query("agentId"));
		const project = resolveScopedProject(c, c.req.query("project"));
		if (project.error) return c.json({ error: project.error }, 403);

		const limitRaw = Number.parseInt(c.req.query("limit") ?? "100", 10);
		const offsetRaw = Number.parseInt(c.req.query("offset") ?? "0", 10);
		const noHitsRaw = c.req.query("no_hits");
		const items = await listMemorySearchTelemetry(getDbAccessor(), {
			scope,
			project: project.project,
			sessionKey: c.req.query("session_key") ?? c.req.query("sessionKey"),
			route: c.req.query("route"),
			since: c.req.query("since"),
			until: c.req.query("until"),
			noHits:
				noHitsRaw === "1" || noHitsRaw === "true"
					? true
					: noHitsRaw === "0" || noHitsRaw === "false"
						? false
						: undefined,
			limit: Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 100,
			offset: Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0,
		});
		return c.json({ items, count: items.length });
	});

	app.get("/api/telemetry/stats", async (c) => {
		if (!telemetryRef) {
			return c.json({ enabled: false });
		}
		const since = c.req.query("since");
		const events = await telemetryRef.query({ since, limit: 10000 });

		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		let totalCost = 0;
		let llmCalls = 0;
		let llmErrors = 0;
		let pipelineErrors = 0;
		const pipelineErrorsByStage = new Map<string, number>();
		const pipelineErrorsByCode = new Map<string, number>();
		const pipelineOperationsByClass = new Map<
			string,
			{
				operations: number;
				accepted: number;
				skipped: number;
				retried: number;
				failed: number;
				durationMs: number;
				queueAgeMs: number;
				outcomes: Map<string, number>;
				causes: Map<string, number>;
				durationBuckets: Map<string, number>;
				queueAgeBuckets: Map<string, number>;
			}
		>();
		let pipelineOperationIncidents = 0;
		let embeddingCalls = 0;
		let embeddingTokens = 0;
		let embeddingCost = 0;
		const embeddingBySource = new Map<string, { tokens: number; cost: number }>();
		let dreamingCalls = 0;
		let dreamingInput = 0;
		let dreamingOutput = 0;
		let dreamingCacheRead = 0;
		let dreamingCacheWrite = 0;
		const dreamingCacheAccounting = emptyDreamingCacheAccounting();
		const dreamingCacheAccountingByProvider = new Map<string, DreamingCacheAccountingTotals>();
		const dreamingCacheAccountingByModel = new Map<string, DreamingCacheAccountingTotals>();
		const dreamingCacheAccountingByWorkloadClass = new Map<string, DreamingCacheAccountingTotals>();
		let dreamingCost = 0;
		let dreamingArtifacts = 0;
		let dreamingMemoriesCreated = 0;
		let dreamingMemoriesUpdated = 0;
		let dreamingMemoriesSuperseded = 0;
		let dreamingMemoriesRetired = 0;
		let dreamingClaimsChanged = 0;
		let dreamingRelationshipsChanged = 0;
		let dreamingProvenanceLinksChanged = 0;
		let dreamingToolCalls = 0;
		let dreamingDurationMs = 0;
		const dreamingOutcomes = new Map<string, number>();
		const dreamingOutcomeCodes = new Map<string, number>();
		const dreamingByMode = new Map<
			string,
			{
				calls: number;
				tokensInput: number;
				tokensOutput: number;
				cost: number;
				cacheRequests: number;
				cacheHits: number;
				cacheMisses: number;
				cacheUnknown: number;
				cacheWrites: number;
				cacheAccountingAvailablePasses: number;
				cacheAccountingUnavailablePasses: number;
				artifactsConsidered: number;
				memoriesCreated: number;
				memoriesUpdated: number;
				memoriesSuperseded: number;
				memoriesRetired: number;
				claimsChanged: number;
				relationshipsChanged: number;
				provenanceLinksChanged: number;
				toolCalls: number;
				durationMs: number;
			}
		>();
		let recallCalls = 0;
		let recallAttempts = 0;
		let recallReturned = 0;
		let recallDelivered = 0;
		const recallOutcomesBySurface = new Map<string, { attempted: number; returned: number; delivered: number }>();
		const recallLatencies: number[] = [];
		const recallByType = new Map<string, number>();
		let sessionEnds = 0;
		let sessionInput = 0;
		let sessionOutput = 0;
		let sessionCacheRead = 0;
		let sessionCacheWrite = 0;
		let sessionCost = 0;
		const llmCoverage = emptyAccountingCoverage();
		const embeddingCoverage = emptyAccountingCoverage();
		const dreamingCoverage = emptyAccountingCoverage();
		const sessionCoverage = emptyAccountingCoverage();
		const resourceUtilization = emptyResourceUtilizationStats();
		const latencies: number[] = [];

		for (const e of events) {
			if (e.event === "daemon.heartbeat") {
				addResourceUtilizationSample(resourceUtilization, e.properties);
			}
			if (e.event === "llm.generate") {
				llmCalls++;
				if (typeof e.properties.inputTokens === "number") totalInputTokens += e.properties.inputTokens;
				if (typeof e.properties.outputTokens === "number") totalOutputTokens += e.properties.outputTokens;
				if (typeof e.properties.totalCost === "number") totalCost += e.properties.totalCost;
				addAccountingCoverage(
					llmCoverage,
					e.properties.accountingProvenance,
					totalTokens(e.properties, "totalTokens", "inputTokens", "outputTokens"),
					numberProperty(e.properties, "totalCost"),
				);
				if (e.properties.success === false) llmErrors++;
				if (typeof e.properties.latencyMs === "number") latencies.push(e.properties.latencyMs);
			}
			if (e.event === "pipeline.embedding") {
				embeddingCalls++;
				const tokens = typeof e.properties.tokens === "number" ? e.properties.tokens : 0;
				const cost = typeof e.properties.cost === "number" ? e.properties.cost : 0;
				embeddingTokens += tokens;
				embeddingCost += cost;
				addAccountingCoverage(
					embeddingCoverage,
					e.properties.accountingProvenance,
					tokens,
					numberProperty(e.properties, "cost"),
				);
				const sourceKind = typeof e.properties.sourceKind === "string" ? e.properties.sourceKind : "other";
				const source = embeddingBySource.get(sourceKind) ?? { tokens: 0, cost: 0 };
				source.tokens += tokens;
				source.cost += cost;
				embeddingBySource.set(sourceKind, source);
			}
			if (e.event === "dreaming.pass") {
				dreamingCalls++;
				if (typeof e.properties.tokensInput === "number") dreamingInput += e.properties.tokensInput;
				if (typeof e.properties.tokensOutput === "number") dreamingOutput += e.properties.tokensOutput;
				if (typeof e.properties.tokensCacheRead === "number") dreamingCacheRead += e.properties.tokensCacheRead;
				if (typeof e.properties.tokensCacheWrite === "number") dreamingCacheWrite += e.properties.tokensCacheWrite;
				if (typeof e.properties.cost === "number") dreamingCost += e.properties.cost;
				addDreamingCacheAccounting(dreamingCacheAccounting, e.properties);
				addDreamingCacheAccountingByDimension(dreamingCacheAccountingByProvider, e.properties, "provider");
				addDreamingCacheAccountingByDimension(dreamingCacheAccountingByModel, e.properties, "model");
				addDreamingCacheAccountingByDimension(dreamingCacheAccountingByWorkloadClass, e.properties, "workloadClass");
				addAccountingCoverage(
					dreamingCoverage,
					e.properties.accountingProvenance,
					totalTokens(e.properties, "tokensTotal", "tokensInput", "tokensOutput"),
					numberProperty(e.properties, "cost"),
				);
				const effectNumberProperty = (name: string): number =>
					typeof e.properties[name] === "number" && Number.isFinite(e.properties[name]) ? e.properties[name] : 0;
				const outcome = typeof e.properties.outcome === "string" ? e.properties.outcome : "unknown";
				const outcomeCode = typeof e.properties.outcomeCode === "string" ? e.properties.outcomeCode : "unknown";
				dreamingOutcomes.set(outcome, (dreamingOutcomes.get(outcome) ?? 0) + 1);
				dreamingOutcomeCodes.set(outcomeCode, (dreamingOutcomeCodes.get(outcomeCode) ?? 0) + 1);
				dreamingArtifacts += effectNumberProperty("artifactsConsidered");
				dreamingMemoriesCreated += effectNumberProperty("memoriesCreated");
				dreamingMemoriesUpdated += effectNumberProperty("memoriesUpdated");
				dreamingMemoriesSuperseded += effectNumberProperty("memoriesSuperseded");
				dreamingMemoriesRetired += effectNumberProperty("memoriesRetired");
				dreamingClaimsChanged += effectNumberProperty("claimsChanged");
				dreamingRelationshipsChanged += effectNumberProperty("relationshipsChanged");
				dreamingProvenanceLinksChanged += effectNumberProperty("provenanceLinksChanged");
				dreamingToolCalls += effectNumberProperty("toolCalls");
				dreamingDurationMs += effectNumberProperty("durationMs");

				const mode = typeof e.properties.mode === "string" ? e.properties.mode : "unknown";
				const byMode = dreamingByMode.get(mode) ?? {
					calls: 0,
					tokensInput: 0,
					tokensOutput: 0,
					cost: 0,
					cacheRequests: 0,
					cacheHits: 0,
					cacheMisses: 0,
					cacheUnknown: 0,
					cacheWrites: 0,
					cacheAccountingAvailablePasses: 0,
					cacheAccountingUnavailablePasses: 0,
					artifactsConsidered: 0,
					memoriesCreated: 0,
					memoriesUpdated: 0,
					memoriesSuperseded: 0,
					memoriesRetired: 0,
					claimsChanged: 0,
					relationshipsChanged: 0,
					provenanceLinksChanged: 0,
					toolCalls: 0,
					durationMs: 0,
				};
				byMode.calls++;
				byMode.tokensInput += effectNumberProperty("tokensInput");
				byMode.tokensOutput += effectNumberProperty("tokensOutput");
				byMode.cost += effectNumberProperty("cost");
				addDreamingCacheAccounting(byMode, e.properties);
				byMode.artifactsConsidered += effectNumberProperty("artifactsConsidered");
				byMode.memoriesCreated += effectNumberProperty("memoriesCreated");
				byMode.memoriesUpdated += effectNumberProperty("memoriesUpdated");
				byMode.memoriesSuperseded += effectNumberProperty("memoriesSuperseded");
				byMode.memoriesRetired += effectNumberProperty("memoriesRetired");
				byMode.claimsChanged += effectNumberProperty("claimsChanged");
				byMode.relationshipsChanged += effectNumberProperty("relationshipsChanged");
				byMode.provenanceLinksChanged += effectNumberProperty("provenanceLinksChanged");
				byMode.toolCalls += effectNumberProperty("toolCalls");
				byMode.durationMs += effectNumberProperty("durationMs");
				dreamingByMode.set(mode, byMode);
			}
			if (e.event === "pipeline.error") {
				pipelineErrors++;
				if (typeof e.properties.stage === "string") {
					pipelineErrorsByStage.set(e.properties.stage, (pipelineErrorsByStage.get(e.properties.stage) ?? 0) + 1);
				}
				if (typeof e.properties.code === "string") {
					pipelineErrorsByCode.set(e.properties.code, (pipelineErrorsByCode.get(e.properties.code) ?? 0) + 1);
				}
			}
			if (e.event === "pipeline.operation") {
				const operationClass = typeof e.properties.operationClass === "string" ? e.properties.operationClass : "other";
				const stats = pipelineOperationsByClass.get(operationClass) ?? {
					operations: 0,
					accepted: 0,
					skipped: 0,
					retried: 0,
					failed: 0,
					durationMs: 0,
					queueAgeMs: 0,
					outcomes: new Map<string, number>(),
					causes: new Map<string, number>(),
					durationBuckets: new Map<string, number>(),
					queueAgeBuckets: new Map<string, number>(),
				};
				stats.operations++;
				for (const key of ["accepted", "skipped", "retried", "failed"] as const) {
					const value = e.properties[key];
					if (typeof value === "number" && Number.isFinite(value)) stats[key] += value;
				}
				const durationMs = typeof e.properties.durationMs === "number" ? e.properties.durationMs : 0;
				const queueAgeMs = typeof e.properties.queueAgeMs === "number" ? e.properties.queueAgeMs : 0;
				stats.durationMs += durationMs;
				stats.queueAgeMs += queueAgeMs;
				const outcome = typeof e.properties.outcome === "string" ? e.properties.outcome : "other";
				stats.outcomes.set(outcome, (stats.outcomes.get(outcome) ?? 0) + 1);
				const cause = typeof e.properties.causeFamily === "string" ? e.properties.causeFamily : null;
				if (cause) stats.causes.set(cause, (stats.causes.get(cause) ?? 0) + 1);
				const durationBucket =
					typeof e.properties.durationBucket === "string" ? e.properties.durationBucket : "unknown";
				const queueAgeBucket =
					typeof e.properties.queueAgeBucket === "string" ? e.properties.queueAgeBucket : "unknown";
				stats.durationBuckets.set(durationBucket, (stats.durationBuckets.get(durationBucket) ?? 0) + 1);
				stats.queueAgeBuckets.set(queueAgeBucket, (stats.queueAgeBuckets.get(queueAgeBucket) ?? 0) + 1);
				if (outcome === "failed" || outcome === "partial") pipelineOperationIncidents++;
				pipelineOperationsByClass.set(operationClass, stats);
			}
			if (e.event === "session.end") {
				sessionEnds++;
				if (typeof e.properties.tokensInput === "number") sessionInput += e.properties.tokensInput;
				if (typeof e.properties.tokensOutput === "number") sessionOutput += e.properties.tokensOutput;
				if (typeof e.properties.tokensCacheRead === "number") sessionCacheRead += e.properties.tokensCacheRead;
				if (typeof e.properties.tokensCacheWrite === "number") sessionCacheWrite += e.properties.tokensCacheWrite;
				if (typeof e.properties.cost === "number") sessionCost += e.properties.cost;
				addAccountingCoverage(
					sessionCoverage,
					e.properties.accountingProvenance,
					totalTokens(e.properties, "tokensTotal", "tokensInput", "tokensOutput"),
					numberProperty(e.properties, "cost"),
				);
			}
			if (e.event === "recall.performed") {
				recallCalls++;
				if (typeof e.properties.latencyMs === "number") recallLatencies.push(e.properties.latencyMs);
				if (typeof e.properties.type === "string") {
					recallByType.set(e.properties.type, (recallByType.get(e.properties.type) ?? 0) + 1);
				}
			}
			if (e.event === "recall.attempted") {
				recallAttempts++;
				const surface = typeof e.properties.surface === "string" ? e.properties.surface : "other";
				const totals = recallOutcomesBySurface.get(surface) ?? { attempted: 0, returned: 0, delivered: 0 };
				totals.attempted++;
				recallOutcomesBySurface.set(surface, totals);
			}
			if (e.event === "recall.outcome") {
				const surface = typeof e.properties.surface === "string" ? e.properties.surface : "other";
				const delivery = e.properties.deliveryState;
				const returned = delivery === "returned";
				const delivered = delivery === "injected" || delivery === "consumed";
				if (returned) recallReturned++;
				if (delivered) recallDelivered++;
				const totals = recallOutcomesBySurface.get(surface) ?? { attempted: 0, returned: 0, delivered: 0 };
				if (returned) totals.returned++;
				if (delivered) totals.delivered++;
				recallOutcomesBySurface.set(surface, totals);
			}
		}

		latencies.sort((a, b) => a - b);
		const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
		const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
		recallLatencies.sort((a, b) => a - b);
		const recallP50 = recallLatencies[Math.floor(recallLatencies.length * 0.5)] ?? 0;
		const recallP95 = recallLatencies[Math.floor(recallLatencies.length * 0.95)] ?? 0;

		const pipelineOperations = {
			total: [...pipelineOperationsByClass.values()].reduce((total, stats) => total + stats.operations, 0),
			incidents: pipelineOperationIncidents,
			classes: Object.fromEntries(
				[...pipelineOperationsByClass.entries()].map(([operationClass, stats]) => [
					operationClass,
					{
						operations: stats.operations,
						accepted: stats.accepted,
						skipped: stats.skipped,
						retried: stats.retried,
						failed: stats.failed,
						durationMs: stats.durationMs,
						queueAgeMs: stats.queueAgeMs,
						outcomes: Object.fromEntries(stats.outcomes),
						causes: Object.fromEntries(stats.causes),
						durationBuckets: Object.fromEntries(stats.durationBuckets),
						queueAgeBuckets: Object.fromEntries(stats.queueAgeBuckets),
					},
				]),
			),
		};

		return c.json({
			enabled: true,
			totalEvents: events.length,
			llm: {
				calls: llmCalls,
				errors: llmErrors,
				totalInputTokens,
				totalOutputTokens,
				totalCost,
				p50,
				p95,
				coverage: llmCoverage,
			},
			embedding: {
				calls: embeddingCalls,
				totalTokens: embeddingTokens,
				cost: embeddingCost,
				bySource: [...embeddingBySource.entries()]
					.map(([source, totals]) => ({ source, tokens: totals.tokens, cost: totals.cost }))
					.sort((a, b) => b.tokens - a.tokens),
				coverage: embeddingCoverage,
			},
			dreaming: {
				calls: dreamingCalls,
				tokensInput: dreamingInput,
				tokensOutput: dreamingOutput,
				tokensCacheRead: dreamingCacheRead,
				tokensCacheWrite: dreamingCacheWrite,
				cacheAccounting: {
					...dreamingCacheAccounting,
					hitRate: dreamingCacheHitRate(dreamingCacheAccounting),
					byProvider: dreamingCacheAccountingDimensionRows(dreamingCacheAccountingByProvider, "provider"),
					byModel: dreamingCacheAccountingDimensionRows(dreamingCacheAccountingByModel, "model"),
					byWorkloadClass: dreamingCacheAccountingDimensionRows(
						dreamingCacheAccountingByWorkloadClass,
						"workloadClass",
					),
				},
				cost: dreamingCost,
				coverage: dreamingCoverage,
				artifactsConsidered: dreamingArtifacts,
				memoriesCreated: dreamingMemoriesCreated,
				memoriesUpdated: dreamingMemoriesUpdated,
				memoriesSuperseded: dreamingMemoriesSuperseded,
				memoriesRetired: dreamingMemoriesRetired,
				claimsChanged: dreamingClaimsChanged,
				relationshipsChanged: dreamingRelationshipsChanged,
				provenanceLinksChanged: dreamingProvenanceLinksChanged,
				toolCalls: dreamingToolCalls,
				durationMs: dreamingDurationMs,
				outcomes: [...dreamingOutcomes.entries()]
					.map(([outcome, calls]) => ({ outcome, calls }))
					.sort((a, b) => a.outcome.localeCompare(b.outcome)),
				outcomeCodes: [...dreamingOutcomeCodes.entries()]
					.map(([code, calls]) => ({ code, calls }))
					.sort((a, b) => a.code.localeCompare(b.code)),
				byMode: [...dreamingByMode.entries()]
					.map(([mode, totals]) => ({
						mode,
						...totals,
						hitRate: dreamingCacheHitRate(totals),
					}))
					.sort((a, b) => a.mode.localeCompare(b.mode)),
			},
			recall: {
				calls: recallCalls,
				outcomes: {
					attempted: recallAttempts,
					returned: recallReturned,
					delivered: recallDelivered,
					bySurface: [...recallOutcomesBySurface.entries()]
						.map(([surface, totals]) => ({ surface, ...totals }))
						.sort((a, b) => a.surface.localeCompare(b.surface)),
				},
				p50: recallP50,
				p95: recallP95,
				byType: [...recallByType.entries()]
					.map(([type, calls]) => ({ type, calls }))
					.sort((a, b) => a.type.localeCompare(b.type)),
			},
			sessions: {
				ended: sessionEnds,
				tokensInput: sessionInput,
				tokensOutput: sessionOutput,
				tokensCacheRead: sessionCacheRead,
				tokensCacheWrite: sessionCacheWrite,
				cost: sessionCost,
				coverage: sessionCoverage,
			},
			pipelineErrors,
			pipelineErrorsByStage: Object.fromEntries(pipelineErrorsByStage),
			pipelineErrorsByCode: Object.fromEntries(pipelineErrorsByCode),
			pipelineOperations,
			resourceUtilization,
		});
	});

	app.get("/api/telemetry/export", async (c) => {
		if (!telemetryRef) {
			return c.text("telemetry not enabled", 404);
		}
		const since = c.req.query("since");
		const limit = boundedTelemetryLimit(c.req.query("limit"), 10_000, 100_000);
		const events = await telemetryRef.query({ since, limit });

		const lines = events.map((e) => JSON.stringify(e)).join("\n");
		return c.text(lines, 200, { "Content-Type": "application/x-ndjson" });
	});

	app.get("/api/telemetry/memory-search/export", async (c) => {
		const scope = await resolveKnowledgeReadScope(c, c.req.query("agent_id") ?? c.req.query("agentId"));
		const project = resolveScopedProject(c, c.req.query("project"));
		if (project.error) return c.json({ error: project.error }, 403);

		const limitRaw = Number.parseInt(c.req.query("limit") ?? "10000", 10);
		const noHitsRaw = c.req.query("no_hits");
		const output = streamMemorySearchTelemetry(
			getDbAccessor(),
			{
				scope,
				project: project.project,
				sessionKey: c.req.query("session_key") ?? c.req.query("sessionKey"),
				route: c.req.query("route"),
				since: c.req.query("since"),
				until: c.req.query("until"),
				noHits:
					noHitsRaw === "1" || noHitsRaw === "true"
						? true
						: noHitsRaw === "0" || noHitsRaw === "false"
							? false
							: undefined,
				limit: Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 10000) : 10000,
				offset: 0,
			},
			c.req.raw.signal,
			() => resolveKnowledgeReadScope(c, c.req.query("agent_id") ?? c.req.query("agentId")),
		);
		return c.body(output, 200, {
			"Content-Type": "application/x-ndjson",
		});
	});

	app.get("/api/checkpoints", async (c) => {
		const project = c.req.query("project");

		if (!project) {
			return c.json({ error: "project query parameter required" }, 400);
		}

		let projectNormalized = project;
		try {
			projectNormalized = realpathSync(project);
		} catch {}

		const resolved = await resolveRouteReadScope(c);
		if (resolved instanceof Response) return resolved;
		const { result: rows } = await contentRead(
			scopeReader(resolved.scope),
			{
				op: "checkpoints",
				sessionKey: null,
				project: projectNormalized,
				limit: boundedTelemetryLimit(c.req.query("limit"), 10, 100),
			},
			c.req.raw.signal,
		);
		const redacted = rows.map(checkpointRecord);
		return c.json({ checkpoints: redacted, count: redacted.length });
	});

	app.get("/api/checkpoints/:sessionKey", async (c) => {
		const sessionKey = c.req.param("sessionKey");
		const resolved = await resolveRouteReadScope(c);
		if (resolved instanceof Response) return resolved;
		const { result: rows } = await contentRead(
			scopeReader(resolved.scope),
			{ op: "checkpoints", sessionKey, project: null, limit: 500 },
			c.req.raw.signal,
		);
		const redacted = rows.map(checkpointRecord);
		return c.json({ checkpoints: redacted, count: redacted.length });
	});
}
