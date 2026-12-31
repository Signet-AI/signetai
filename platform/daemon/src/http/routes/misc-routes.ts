import { atomicFileWrite } from "@signet/core/private-state";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentMemoryPolicy } from "@signet/core";
import type { Env, Hono, MiddlewareHandler } from "hono";
import { invalidateAgentScopeCache } from "../../agents/identity/agent-id.js";
import { purgeAndRemoveAgent, readAgentPurge, scheduleAgentPurge } from "../../agents/identity/purge.js";
import { archiveAndRemoveAgent, readAgentArchive, retiredAgentPurgeTarget } from "../../agents/identity/removal.js";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { hintConfigRetry } from "../../auth/identity-middleware";
import { IdentityError } from "../../auth/organization-store";
import { localTransportIdentity } from "../server/local-endpoint";
import { setOperatorSettings } from "../../runtime/operator/settings";
import { operatorSettingsInputSchema } from "../../runtime/operator/settings-contract";
import { operatorLogSnapshot, operatorLogStream } from "../../runtime/operator/logs";
import { requirePermission } from "../../auth";
import { checkPermission } from "../../auth/middleware";
import { DB_OWNER_READ_DEADLINE_MS, dbOwnerQuery } from "../../db/owner/runtime.js";

import { type LogCategory, type LogEntry, logger } from "../../runtime/logging/logger.js";
import { livePauseState } from "../../config/active-config.js";
import {
	publishRuntimeConfig,
	pruneAgentRosterProjection,
	requireValidConfig,
	saveUpdateConfig,
	withConfigLock,
} from "../../config/runtime-file.js";
import { jsonBody } from "../server/request-body";
import { openBoundedSse } from "../server/sse-stream.js";
import {
	checkForUpdates as checkForUpdatesImpl,
	getUpdateState,
	MAX_UPDATE_INTERVAL_SECONDS,
	MIN_UPDATE_INTERVAL_SECONDS,
	parseBooleanFlag,
	parseUpdateChannel,
	parseUpdateInterval,
	runUpdate as runUpdateImpl,
} from "../../runtime/update/system.js";
import { isRetryableWritePressure, WRITE_PRESSURE_RETRY_AFTER_SECONDS } from "../../db/maintenance/write-pressure";
import { loadDashboardIdentity } from "./dashboard-identity.js";
import { AGENTS_DIR, authConfig } from "./state.js";
import { parseOptionalString, resolveScopedAgentId, toRecord } from "./utils.js";

const GUARDED_CONFIG_FILES_CI = new Set(["agent.yaml", "config.yaml"]);

const MAX_CONFIG_BYTES = 1_048_576;
const MAX_POLICY_GROUP_LENGTH = 128;

function validatePolicyGroup(rawGroup: unknown): string | null | undefined {
	if (rawGroup !== undefined && rawGroup !== null && typeof rawGroup !== "string") {
		throw new Error("group must be a string");
	}
	if (typeof rawGroup === "string" && (rawGroup.length === 0 || rawGroup.length > MAX_POLICY_GROUP_LENGTH)) {
		throw new Error(`group must be between 1 and ${MAX_POLICY_GROUP_LENGTH} characters`);
	}
	return rawGroup;
}

interface AgentRow {
	id: string;
	name: string;
	read_policy: string;
	policy_group: string | null;
	created_at: string;
	updated_at: string;
}

export function registerMiscRoutes(app: Hono): void {
	app.use("*", async (c, next) => {
		if (c.get("organization") && c.req.method === "GET" && ["/api/logs", "/api/logs/stream"].includes(c.req.path)) {
			const p = c.get("principal");
			if (!p) return c.json({ error: "authentication required", reason: "missing_credential" }, 401);
			try {
				const expiry = c.get("auth")?.claims?.exp;
				return c.req.path === "/api/logs/stream"
					? await operatorLogStream(
							p,
							c.req.query(),
							c.req.raw.signal,
							expiry === undefined ? undefined : expiry * 1000,
						)
					: c.json(await operatorLogSnapshot(p, c.req.query()));
			} catch (error) {
				if (error instanceof IdentityError) return c.json({ error: error.message, reason: error.reason }, error.status);
				throw error;
			}
		}
		if (c.get("organization") && ["/api/config", "/api/identity"].includes(c.req.path) && c.req.method === "GET") {
			return c.json({ error: "This diagnostic has no content read scope", reason: "org_policy" }, 403);
		}
		return next();
	});
	app.use("/api/config", async (c, next) => {
		if (c.req.method === "POST") {
			const cl = c.req.header("content-length");
			if (cl && Number(cl) > MAX_CONFIG_BYTES) {
				return c.json({ error: `payload exceeds ${MAX_CONFIG_BYTES} byte limit` }, 413);
			}
			return requirePermission("admin", authConfig)(c, next);
		}
		return next();
	});

	app.get("/api/logs", (c) => {
		const limit = Number.parseInt(c.req.query("limit") || "100", 10);
		const level = c.req.query("level") as "debug" | "info" | "warn" | "error" | undefined;
		const category = c.req.query("category") as LogCategory | undefined;
		const sinceRaw = c.req.query("since");
		const since = sinceRaw ? new Date(sinceRaw) : undefined;

		const logs = logger.getRecent({ limit, level, category, since });
		return c.json({ logs, count: logs.length });
	});

	app.get("/api/logs/stream", (c) => {
		const sse = openBoundedSse({
			requestSignal: c.req.raw.signal,
			overflowPolicy: "drop",
			onStart(producer) {
				const onLog = (entry: LogEntry): void => {
					producer.write(entry);
				};
				producer.addDisposer(() => logger.off("log", onLog));
				if (producer.signal.aborted) return;
				logger.on("log", onLog);
				producer.write({ type: "connected" });
			},
		});
		return sse.response;
	});

	app.get("/api/config", async (c) => {
		try {
			const files: Array<{ name: string; content: string; size: number }> = [];
			const dirFiles = readdirSync(AGENTS_DIR);
			const configFiles = dirFiles.filter((f) => f.endsWith(".md") || f.endsWith(".yaml"));

			for (const fileName of configFiles) {
				const filePath = join(AGENTS_DIR, fileName);
				const fileStat = statSync(filePath);
				if (fileStat.isFile()) {
					const content = readFileSync(filePath, "utf-8");
					files.push({ name: fileName, content, size: fileStat.size });
				}
			}

			const priority = ["agent.yaml", "AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"];
			files.sort((a, b) => {
				const aIdx = priority.indexOf(a.name);
				const bIdx = priority.indexOf(b.name);
				if (aIdx === -1 && bIdx === -1) return a.name.localeCompare(b.name);
				if (aIdx === -1) return 1;
				if (bIdx === -1) return -1;
				return aIdx - bIdx;
			});

			return c.json({ files });
		} catch (e) {
			logger.error("api", "Error loading config files", e as Error);
			return c.json({ files: [], error: "Failed to load config files" });
		}
	});

	app.post("/api/config", async (c) => {
		if (c.get("organization") && !localTransportIdentity()) {
			const input = operatorSettingsInputSchema.safeParse(await jsonBody(c)());
			if (!input.success)
				return c.json(
					{ error: "Remote config accepts operator settings, not raw files", reason: "invalid_request" },
					400,
				);
			try {
				return c.json(await setOperatorSettings(c.get("principal"), AGENTS_DIR, input.data));
			} catch (error) {
				if (error instanceof IdentityError) {
					hintConfigRetry(c, error);
					return c.json({ error: error.message, reason: error.reason }, error.status);
				}
				throw error;
			}
		}
		try {
			const { file, content: rawContent } = await jsonBody(c)();
			const content = rawContent;

			if (typeof file !== "string" || !file || typeof content !== "string") {
				return c.json({ error: "Invalid request" }, 400);
			}

			if (content.length > MAX_CONFIG_BYTES) {
				return c.json({ error: `content exceeds ${MAX_CONFIG_BYTES} byte limit` }, 413);
			}

			if (file.includes("/") || file.includes("..")) {
				return c.json({ error: "Invalid file name" }, 400);
			}

			if (!file.endsWith(".md") && !file.endsWith(".yaml")) {
				return c.json({ error: "Invalid file type" }, 400);
			}

			const filePath = join(AGENTS_DIR, file);
			const isGuardedConfig = GUARDED_CONFIG_FILES_CI.has(file.toLowerCase());
			if (isGuardedConfig) {
				const guardAuth = c.get("auth");
				const guardDecision = checkPermission(guardAuth?.claims ?? null, "admin", authConfig.mode);
				if (!guardDecision.allowed) {
					c.status(403);
					return c.json({
						error: `${guardDecision.reason ?? "forbidden"} - guarded config files require admin permission`,
					});
				}
				const { paused } = requireValidConfig(AGENTS_DIR, content).pipelineV2;
				const saved = await withConfigLock(AGENTS_DIR, async () => {
					const live = await livePauseState(AGENTS_DIR, filePath);
					if (live !== null && paused !== live) return false;
					if (live === null) await atomicFileWrite(filePath, content);
					else await publishRuntimeConfig(AGENTS_DIR, content, true);
					return true;
				});
				if (!saved) {
					return c.json(
						{
							error:
								"memory.pipelineV2.paused changes only through /api/pipeline/pause or /api/pipeline/resume. Reload the config and retry.",
						},
						409,
					);
				}
			} else {
				await atomicFileWrite(filePath, content);
			}
			logger.info("api", "Config file updated", { file });
			return c.json({ success: true });
		} catch (e) {
			if (e instanceof IdentityError) {
				hintConfigRetry(c, e);
				return c.json({ error: e.message, reason: e.reason }, e.status);
			}
			logger.error("api", "Error saving config file", e as Error);
			return c.json({ error: "Failed to save file" }, 500);
		}
	});

	app.get("/api/identity", (c) => {
		return c.json(
			loadDashboardIdentity(AGENTS_DIR, (message, err) => {
				logger.warn("api", message, { error: err instanceof Error ? err.message : String(err) });
			}),
		);
	});

	app.get("/api/agents", async (c) => {
		try {
			const agents = await dbOwnerQuery<Array<AgentRow & { readonly status: "archiving" | null }>>(
				{
					sql: `SELECT id, name, read_policy, policy_group, created_at, updated_at,
					 CASE WHEN EXISTS(SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=agents.id
					 AND p.job_id='legacy-archive:'||agents.id AND p.cursor IS NOT NULL) THEN 'archiving' END AS status
					 FROM agents ORDER BY name`,
					result: "all",
				},
				{ operation: "agents.list", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
			);
			return c.json({ agents: agents.map(({ status, ...agent }) => (status ? { ...agent, status } : agent)) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : "Database unavailable" }, 503);
		}
	});

	const removalStatus: MiddlewareHandler<Env, "/api/agents/:name"> = async (c, next) => {
		const jobId = c.req.query("purgeJob");
		const archive = jobId === undefined && c.req.query("archiveStatus") === "true";
		if (jobId === undefined && !archive) return next();
		const name = c.req.param("name");
		const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const p = c.get("principal");
		const scoped = resolveScopedAgentId(c, name);
		if (
			p?.kind !== "local" ||
			p.boundAgentId !== null ||
			p.allowedProjects !== null ||
			scoped.error ||
			scoped.agentId !== name ||
			c.get("auth")?.claims?.scope.project
		) {
			return c.json({ error: "Removal status requires an unscoped local administrator" }, 403);
		}
		if (jobId !== undefined && !/^job_[a-f0-9]{32}$/.test(jobId)) return c.json({ error: "Invalid purge job id" }, 400);
		c.header("Cache-Control", "no-store");
		try {
			if (jobId === undefined) {
				const phase = await readAgentArchive(name);
				if (phase === null) return c.json({ error: "Agent archive not found" }, 404);
				return c.json({ agentId: name, phase });
			}
			const status = await readAgentPurge(p, name, jobId);
			if (!status) return c.json({ error: "Purge job not found" }, 404);
			return c.json({ jobId, phase: status.phase, error: status.error, rows: status.rows });
		} catch (error) {
			logger.warn("api", "Agent removal status unavailable", { agentId: name, jobId, error: String(error) });
			return c.json({ error: "Removal status unavailable" }, 503);
		}
	};

	app.get("/api/agents/:name", removalStatus, async (c) => {
		const name = c.req.param("name");
		let agent: AgentRow | undefined;
		try {
			agent = await dbOwnerQuery<AgentRow | undefined>(
				{
					sql: "SELECT id, name, read_policy, policy_group, created_at, updated_at FROM agents WHERE name = ?",
					params: [name],
					result: "get",
				},
				{ operation: "agents.get", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
			);
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : "Database unavailable" }, 503);
		}
		if (!agent) return c.json({ error: "Agent not found" }, 404);
		try {
			const resolved = resolveAgentMemoryPolicy(agent.read_policy, agent.policy_group);
			return c.json({ ...agent, effective_scope: resolved.effectiveScope });
		} catch (error) {
			return c.json(
				{
					error:
						error instanceof Error
							? `Invalid persisted memory policy: ${error.message}`
							: "Invalid persisted memory policy",
				},
				500,
			);
		}
	});

	app.post("/api/agents", async (c) => {
		const denied = await requirePermission("remember", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const body = toRecord(await jsonBody(c)().catch(() => null));
		if (!body) return c.json({ error: "Invalid JSON body" }, 400);
		const name = parseOptionalString(body.name);
		if (!name) return c.json({ error: "name is required" }, 400);
		const scopedAgent = resolveScopedAgentId(c, name);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		let resolved: ReturnType<typeof resolveAgentMemoryPolicy>;
		try {
			const rawPolicy = Object.hasOwn(body, "read_policy") ? body.read_policy : undefined;
			const rawGroup = Object.hasOwn(body, "policy_group") ? body.policy_group : undefined;
			if (rawPolicy !== undefined && typeof rawPolicy !== "string") {
				return c.json({ error: "memory must be one of: isolated, shared, group" }, 400);
			}
			resolved = resolveAgentMemoryPolicy(rawPolicy ?? "isolated", validatePolicyGroup(rawGroup));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : "Invalid memory policy" }, 400);
		}
		const readPolicy = resolved.readPolicy;
		const group = resolved.policyGroup;
		if (readPolicy !== "isolated") {
			const widened = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
			if (widened) return widened;
		}
		const now = new Date().toISOString();
		try {
			const created = await dbOwnerQuery<{ id: string } | undefined>(
				{
					sql: `INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 SELECT ?1, ?2, ?3, ?4, ?5, ?6
				 WHERE NOT EXISTS (SELECT 1 FROM agent_purge_progress WHERE agent_id=?1)
				 RETURNING id`,
					params: [name, name, readPolicy, group, now, now],
					result: "get",
				},
				{ operation: "agents.create", lane: "write", deadlineMs: 5_000 },
			);
			if (!created) return c.json({ error: "This agent identity has been removed; choose a new name" }, 409);
		} catch (error) {
			if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
				return c.json({ error: `Agent ${name} already exists` }, 409);
			}
			if (isRetryableWritePressure(error)) {
				c.header("Retry-After", String(WRITE_PRESSURE_RETRY_AFTER_SECONDS));
				return c.json({ error: "Write pressure; retry agent creation", retryable: true }, 503);
			}
			throw error;
		}
		invalidateAgentScopeCache(name);
		const created = await dbOwnerQuery<AgentRow | undefined>(
			{
				sql: "SELECT id, name, read_policy, policy_group, created_at, updated_at FROM agents WHERE id = ?",
				params: [name],
				result: "get",
			},
			{ operation: "agents.get_created", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		);
		return c.json(created, 201);
	});

	app.patch("/api/agents/:name", async (c) => {
		const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const name = c.req.param("name");
		if (name === "default") return c.json({ error: "Cannot modify the default agent" }, 400);
		const body = toRecord(await jsonBody(c)().catch(() => null));
		if (!body) return c.json({ error: "Invalid JSON body" }, 400);
		const existing = await dbOwnerQuery<{ id: string; read_policy: string; policy_group: string | null } | undefined>(
			{
				sql: "SELECT id, read_policy, policy_group FROM agents WHERE name = ?",
				params: [name],
				result: "get",
			},
			{ operation: "agents.get_for_update", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		);
		if (!existing) return c.json({ error: "Agent not found" }, 404);
		let resolved: ReturnType<typeof resolveAgentMemoryPolicy>;
		try {
			const rawPolicy = Object.hasOwn(body, "memory")
				? body.memory
				: Object.hasOwn(body, "read_policy")
					? body.read_policy
					: existing.read_policy;
			const rawGroup = Object.hasOwn(body, "group")
				? body.group
				: Object.hasOwn(body, "policy_group")
					? body.policy_group
					: existing.policy_group;
			if (typeof rawPolicy !== "string") {
				return c.json({ error: "memory must be one of: isolated, shared, group" }, 400);
			}
			resolved = resolveAgentMemoryPolicy(rawPolicy, validatePolicyGroup(rawGroup));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : "Invalid memory policy" }, 400);
		}
		const now = new Date().toISOString();
		await dbOwnerQuery(
			{
				sql: "UPDATE agents SET read_policy = ?, policy_group = ?, updated_at = ? WHERE id = ?",
				params: [resolved.readPolicy, resolved.policyGroup, now, existing.id],
				result: "run",
			},
			{ operation: "agents.update", lane: "write", deadlineMs: 5_000 },
		);
		invalidateAgentScopeCache(existing.id);
		const updated = await dbOwnerQuery<AgentRow | undefined>(
			{
				sql: "SELECT id, name, read_policy, policy_group, created_at, updated_at FROM agents WHERE id = ?",
				params: [existing.id],
				result: "get",
			},
			{ operation: "agents.get_updated", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		);
		return c.json({ ...updated, effective_scope: resolved.effectiveScope });
	});

	app.delete("/api/agents/:name", async (c) => {
		const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const name = c.req.param("name");
		if (name === "default") return c.json({ error: "Cannot remove the default agent" }, 400);
		const purge = c.req.query("purge") === "true";
		const preferAsync = c.req.header("prefer") === "respond-async";
		const agent = await dbOwnerQuery<{ id: string } | undefined>(
			{ sql: "SELECT id FROM agents WHERE name = ?", params: [name], result: "get" },
			{ operation: "agents.get_for_delete", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		);
		const target = agent ?? (!purge || (await retiredAgentPurgeTarget(name)) ? { id: name } : null);
		if (!target) return c.json({ error: "Agent not found" }, 404);
		const p = c.get("principal");
		if (!p) return c.json({ error: "Authentication required" }, 401);
		const scoped = resolveScopedAgentId(c, target.id);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		if (c.get("auth")?.claims?.scope.project || p.boundAgentId !== null || p.allowedProjects !== null) {
			return c.json({ error: "Agent removal requires an unscoped administrator" }, 403);
		}
		if (!purge && p.kind !== "local") return c.json({ error: "Archive requires an unscoped local administrator" }, 403);
		let result: Awaited<ReturnType<typeof archiveAndRemoveAgent>> | { readonly jobId: string };
		try {
			if (!purge && !agent && (await readAgentArchive(target.id)) === "complete") {
				if (!preferAsync) return c.json({ error: "Agent is already archived" }, 409);
				await pruneAgentRosterProjection(AGENTS_DIR, [name]);
				return c.json({ success: true, purged: false, mode: "archive" });
			}
			result =
				purge && p.kind === "local" && preferAsync
					? await scheduleAgentPurge(p, target.id)
					: purge
						? await purgeAndRemoveAgent(p, target.id)
						: await archiveAndRemoveAgent(p, target.id, name, AGENTS_DIR, preferAsync);
		} catch (error) {
			if (error instanceof IdentityError) return c.json({ error: error.message, reason: error.reason }, error.status);
			if (isDbOwnerUnavailable(error)) return c.json({ error: "Database owner unavailable" }, 503);
			if (error instanceof DbOwnerError) {
				if (error.code === "permission" || error.code === "org_policy") return c.json({ error: error.message }, 403);
				if (error.code === "CONFLICT" || error.code === "AUTHORITY_CHANGED")
					return c.json({ error: error.message }, 409);
			}
			logger.error("api", "Agent removal failed", error instanceof Error ? error : new Error(String(error)), {
				agentId: target.id,
				purge,
			});
			return c.json({ error: error instanceof Error ? error.message : "Agent removal failed" }, 500);
		} finally {
			invalidateAgentScopeCache(target.id);
		}
		if ("status" in result && result.status === "not_found") return c.json({ error: "Agent not found" }, 404);
		if ("status" in result && result.status === "in_progress") {
			c.header("Preference-Applied", "respond-async");
			c.header("Location", `/api/agents/${encodeURIComponent(target.id)}?archiveStatus=true`);
			return c.json({ agentId: target.id, phase: "running" }, 202);
		}
		try {
			if (purge) await pruneAgentRosterProjection(AGENTS_DIR, [name]);
		} catch (error) {
			logger.error("api", "Agent roster projection could not be updated", error instanceof Error ? error : undefined, {
				agentId: target.id,
			});
			if (!("jobId" in result)) {
				return c.json({ error: "Agent removed, but its roster projection could not be updated", removed: true }, 503);
			}
		}
		if ("jobId" in result) {
			c.header("Preference-Applied", "respond-async");
			c.header("Location", `/api/agents/${encodeURIComponent(target.id)}?purgeJob=${encodeURIComponent(result.jobId)}`);
			return c.json({ jobId: result.jobId, agentId: target.id }, 202);
		}
		return c.json({ success: true, purged: purge, mode: result.mode, rows: result.rows });
	});

	app.get("/api/update/check", async (c) => {
		const force = c.req.query("force") === "true";
		const us = getUpdateState();

		if (!force && us.lastCheck && us.lastCheckTime) {
			const age = Date.now() - us.lastCheckTime.getTime();
			if (age < 3600000) {
				return c.json({
					...us.lastCheck,
					cached: true,
					checkedAt: us.lastCheckTime.toISOString(),
				});
			}
		}

		const result = await checkForUpdatesImpl();
		const after = getUpdateState();
		return c.json({
			...result,
			cached: false,
			checkedAt: after.lastCheckTime?.toISOString(),
		});
	});

	app.get("/api/update/config", (c) => {
		const us = getUpdateState();
		return c.json({
			...us.config,
			minInterval: MIN_UPDATE_INTERVAL_SECONDS,
			maxInterval: MAX_UPDATE_INTERVAL_SECONDS,
			pendingRestartVersion: us.pendingRestartVersion,
			lastAutoUpdateAt: us.lastAutoUpdateAt?.toISOString(),
			lastAutoUpdateError: us.lastAutoUpdateError,
			updateInProgress: us.installInProgress,
		});
	});

	app.post("/api/update/config", async (c) => {
		type UpdateConfigBody = Partial<{
			autoInstall: boolean | string;
			auto_install: boolean | string;
			checkInterval: number | string;
			check_interval: number | string;
			channel: string;
		}>;

		const body = (await jsonBody(c)()) as UpdateConfigBody;
		const autoInstallRaw = body.autoInstall ?? body.auto_install;
		const checkIntervalRaw = body.checkInterval ?? body.check_interval;
		const channelRaw = body.channel;

		let autoInstall: boolean | undefined;
		let checkInterval: number | undefined;
		let channel: ReturnType<typeof parseUpdateChannel> | undefined;

		if (autoInstallRaw !== undefined) {
			const parsed = parseBooleanFlag(autoInstallRaw);
			if (parsed === null) {
				return c.json({ success: false, error: "autoInstall must be true or false" }, 400);
			}
			autoInstall = parsed;
		}

		if (checkIntervalRaw !== undefined) {
			const parsed = parseUpdateInterval(checkIntervalRaw);
			if (parsed === null) {
				return c.json(
					{
						success: false,
						error: `checkInterval must be between ${MIN_UPDATE_INTERVAL_SECONDS} and ${MAX_UPDATE_INTERVAL_SECONDS} seconds`,
					},
					400,
				);
			}
			checkInterval = parsed;
		}

		if (channelRaw !== undefined) {
			const parsed = parseUpdateChannel(channelRaw);
			if (parsed === null) {
				return c.json({ success: false, error: "channel must be stable or nightly" }, 400);
			}
			channel = parsed;
		}

		const changed = autoInstall !== undefined || checkInterval !== undefined || channel !== undefined;
		if (changed) {
			try {
				await saveUpdateConfig(AGENTS_DIR, { autoInstall, checkInterval, channel: channel ?? undefined });
			} catch (error) {
				if (error instanceof IdentityError) {
					hintConfigRetry(c, error);
					return c.json({ success: false, error: error.message, reason: error.reason }, error.status);
				}
				logger.error("api", "Error saving update settings", error instanceof Error ? error : undefined);
				const message = error instanceof Error ? error.message : String(error);
				return c.json({ success: false, error: `Update settings were not saved: ${message}` }, 500);
			}
		}

		const us = getUpdateState();
		return c.json({
			success: true,
			config: us.config,
			persisted: true,
			pendingRestartVersion: us.pendingRestartVersion,
			lastAutoUpdateAt: us.lastAutoUpdateAt?.toISOString(),
			lastAutoUpdateError: us.lastAutoUpdateError,
		});
	});

	app.post("/api/update/run", async (c) => {
		let targetVersion: string | undefined;

		try {
			const body = await jsonBody(c)<{ targetVersion?: string }>();
			if (body.targetVersion && typeof body.targetVersion === "string") {
				targetVersion = body.targetVersion;
			}
		} catch {}

		const result = await runUpdateImpl(targetVersion);
		return c.json(result);
	});
}
