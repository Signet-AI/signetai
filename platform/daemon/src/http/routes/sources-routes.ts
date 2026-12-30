import { isolationPrincipal } from "../../auth/principal";
import type { SourceChunkHealthRow } from "@signet/core-binding";
import { readPointerMiddleware } from "../../recall/scope/pointers";
import {
	contentRead,
	type ContentReadAnswer,
	type ContentReadOf,
	type ContentReadOp,
} from "../../recall/scope/content-read";
import { type ReadScope, scopeReader } from "../../recall/scope/read-scope";
import { resolveRouteReadScope } from "./read-scope";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
	DEFAULT_DISCORD_DESKTOP_CACHE_PATH,
	execFileHidden as execFile,
	LEGACY_OBSIDIAN_CHUNK_SOURCE_TYPE,
	loadSourceRemovals,
	loadSourcesConfig,
	markSourceIndexed,
	normalizePublicWebUrl,
	notionSourceId,
	parseDiscordSettings,
	parseGitHubSettings,
	resolveWorkspacePath,
	type SignetSourceEntry,
	SOURCE_CHUNK_SOURCE_TYPE,
} from "@signet/core";
import type { Context, Hono } from "hono";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { type Permission, requirePermission } from "../../auth";
import { getPeerAddress } from "../../auth/middleware";
import { type dbOwnerQuery, dbOwnerSourceEvidenceEligibility } from "../../db/owner/runtime";
import { type ImportExtractionOutcome, readImportedSourceOutcome } from "../../sources/lifecycle/imported-outcome";
import { logger } from "../../runtime/logging/logger";
import {
	nativeMemorySourcePermissionHealth,
	type purgeNativeMemorySourceArtifacts,
	type startNativeMemoryBridge,
} from "../../sources/providers/native-memory/provider";
import { jsonBody } from "../server/request-body";
import { SOURCE_OPERATION_IN_PROGRESS_ERROR } from "../../sources/lifecycle/deletion-lock";
import { type SourceIndexJob, type SourceRuns, failureOf, sourceRuns } from "../../sources/lifecycle/source-runs";
import { admitSourceIndex, sourceRunAgent } from "../../sources/lifecycle/source-index";
import {
	isSourceGenerationTombstoned,
	leaseSourceMutation,
	loadTombstonedSourceGenerations,
	removeConfiguredSource,
	SOURCE_RUN_DRAIN_MS,
} from "../../sources/lifecycle/source-removal";
import {
	recordSourceConnected,
	recordSourceConnectionFailure,
	recordSourceIndexOperation,
	sourceFailureClass,
	sourceHasSearchableArtifacts,
} from "../../telemetry/search/source-lifecycle";
import { importSourceSnapshot } from "../../sources/lifecycle/snapshots";
import { exposesWorkspacePrivatePath } from "../../workspace/private-paths";
import { authConfig } from "./state.js";
import { resolveScopedAgentId } from "./utils";
import { currentWritePrincipal } from "@signet/core";
import { admitWriteDestination, rethrowCoreIsolationError } from "../../auth/write-destination";
import {
	sourceCapabilities,
	upsertDiscordSource,
	upsertGitHubSource,
	upsertNotionSource,
	upsertObsidianSource,
	upsertWebSource,
} from "../../sources/lifecycle/update";
import { registerSourceChangeRoutes } from "./source-change-routes";
import { countedSourceStats, countImportedConversations, projectSourceHealth } from "../../sources/lifecycle/health";

async function privatePathRefusal(
	path: string,
	agentsDir: string,
	options: { readonly skipsHiddenPaths: boolean },
	context: { readonly provider: "obsidian" | "discord"; readonly agentId: string | null },
): Promise<{ readonly reason: string; readonly error: string } | undefined> {
	try {
		if (await exposesWorkspacePrivatePath(path, agentsDir, options)) {
			return { reason: "private workspace path", error: "Folder includes Signet's private workspace data" };
		}
		return undefined;
	} catch (error) {
		const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
		logger.warn("api", "Source folder check failed", {
			code: typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "unknown",
			route: `/api/sources/${context.provider}`,
			provider: context.provider,
			agentId: context.agentId,
		});
		return { reason: "unresolvable path", error: "Folder could not be checked" };
	}
}

function resolveSourceAgentId(c: Context) {
	if (c.get("organization") && !c.get("principal")) return { agentId: "", error: "principal_required" };
	return resolveScopedAgentId(c, undefined, resolveDaemonAgentId());
}

function resolveSourceWriteIdentity(c: import("hono").Context) {
	const resolved = resolveSourceAgentId(c);
	if (resolved.error) return { ok: false as const, error: resolved.error };
	const author = c.get("author");
	if (!author) return { ok: false as const, error: "author_required" };
	return {
		ok: true as const,
		author,
		identity: { agentId: resolved.agentId, authorUserId: author.userId, authorCredential: author.credential },
	};
}

const execFileAsync = promisify(execFile);

interface AddObsidianSourceBody {
	readonly path?: string;
	readonly root?: string;
	readonly name?: string;
	readonly excludeGlobs?: readonly string[];
}

interface AddDiscordSourceBody {
	readonly guildIds?: readonly string[];
	readonly guildId?: string;
	readonly tokenRef?: string;
	readonly name?: string;
	readonly desktopCachePath?: string;
	readonly desktopCacheFullScan?: boolean;
	readonly channelFilter?: readonly string[];
	readonly channels?: readonly string[];
	readonly maxMessagesPerChannel?: number;
	readonly includeThreads?: boolean;
	readonly includeArchivedThreads?: boolean;
	readonly includePrivateArchivedThreads?: boolean;
	readonly includeMembers?: boolean;
	readonly includeAttachments?: boolean;
	readonly includeAttachmentText?: boolean;
	readonly maxAttachmentTextBytes?: number;
	readonly includeEmbeds?: boolean;
	readonly includePolls?: boolean;
	readonly includeThreadMembers?: boolean;
	readonly since?: string;
	readonly syncMode?: "rest" | "gateway-tail" | "desktop-cache";
}

interface AddGitHubSourceBody {
	readonly repos?: readonly string[];
	readonly repo?: string;
	readonly tokenRef?: string;
	readonly name?: string;
	readonly resourceTypes?: readonly ("issues" | "pulls" | "discussions" | "docs")[];
	readonly state?: "open" | "closed" | "all";
	readonly includeComments?: boolean;
	readonly labels?: readonly string[];
	readonly docPaths?: readonly string[];
	readonly maxItemsPerRepo?: number;
}

interface AddWebSourceBody {
	readonly url?: string;
	readonly name?: string;
}

interface PickDirectoryBody {
	readonly title?: string;
}

type PickerExecFile = (
	command: string,
	args: string[],
	options: { readonly timeout: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface RegisterSourcesRoutesDeps {
	readonly agentsDir?: string;
	readonly startBridge?: typeof startNativeMemoryBridge;
	readonly purgeNativeSource?: typeof purgeNativeMemorySourceArtifacts;
	readonly pickerExecFile?: PickerExecFile;
	readonly pickerPlatform?: NodeJS.Platform;
	readonly platform?: NodeJS.Platform;
	readonly recordIndexOperation?: typeof recordSourceIndexOperation;
	readonly runs?: SourceRuns;
	readonly runDrainMs?: number;
	readonly importSourceSnapshot?: typeof importSourceSnapshot;
}

async function sourceReadable(source: SignetSourceEntry, agentId: string, scope: ReadScope): Promise<boolean> {
	const { result } = await contentRead(scopeReader(scope), {
		op: "source_access",
		sourceId: source.id,
		agentId: source.writeIdentity?.agentId
			? source.writeIdentity.agentId
			: source.kind === "import" && typeof source.providerSettings?.agentId === "string"
				? source.providerSettings.agentId
				: agentId,
	});
	return result;
}

async function sourceRead<K extends ContentReadOp>(
	scope: ReadScope | undefined,
	read: ContentReadOf<K>,
	deadlineMs: number,
): Promise<ContentReadAnswer<K>> {
	if (!scope) throw new Error("Source read scope missing");
	return contentRead(scopeReader(scope), read, undefined, { deadlineMs });
}

function obsidianPaths(source: SignetSourceEntry): { readonly start: string; readonly end: string } | null {
	if (source.kind !== "obsidian") return null;
	const rootPrefix = `${source.root.replace(/\\/g, "/").replace(/\/$/, "")}/`;
	return { start: rootPrefix, end: `${rootPrefix}\uffff` };
}

function sourceChunks(source: SignetSourceEntry): { sourceTypes: string[]; start: string; end: string } {
	const chunkPrefix = `${source.id}:`;
	return {
		sourceTypes: [SOURCE_CHUNK_SOURCE_TYPE, LEGACY_OBSIDIAN_CHUNK_SOURCE_TYPE],
		start: chunkPrefix,
		end: `${chunkPrefix}\uffff`,
	};
}

export function registerSourcesRoutes(app: Hono, deps: RegisterSourcesRoutesDeps = {}): void {
	app.use("*", readPointerMiddleware);
	const agentsDir = deps.agentsDir ?? resolveWorkspacePath().path;
	const runs = deps.runs ?? sourceRuns;
	const index = (source: SignetSourceEntry): SourceIndexJob | undefined =>
		admitSourceIndex(source, { ...deps, agentsDir });
	const importSnapshot = deps.importSourceSnapshot ?? importSourceSnapshot;
	const pickerExecFile = deps.pickerExecFile ?? execFileAsync;
	const pickerPlatform = deps.pickerPlatform ?? process.platform;
	const gate = (permission: Permission) => async (c: Context, next: () => Promise<void>) =>
		requirePermission(permission, authConfig)(c, next);
	app.use("/api/sources/pick-directory", gate("admin"));
	app.use("/api/sources/pick-files", gate("admin"));
	app.use("/api/sources/obsidian", gate("admin"));
	app.use("/api/sources/discord", gate("connectors"));
	app.use("/api/sources/github", gate("connectors"));
	app.use("/api/sources/notion", gate("connectors"));
	app.use("/api/sources/web", gate("connectors"));
	app.use("/api/sources/:sourceId/snapshot", gate("connectors"));
	app.use("/api/sources/:sourceId/snapshot/import", gate("connectors"));
	app.use("/api/sources/:sourceId/reindex", gate("connectors"));
	app.use("/api/sources/:sourceId", async (c, next) =>
		c.req.method === "DELETE" || c.req.method === "PATCH"
			? requirePermission("connectors", authConfig)(c, next)
			: next(),
	);
	app.get("/api/sources", async (c) => {
		const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
		if (resolved instanceof Response) return resolved;
		const config = loadSourcesConfig(agentsDir);

		const agentId = resolved.agentId;
		const tombstonedSourceGenerations = loadTombstonedSourceGenerations(agentsDir, agentId);
		const sources = await Promise.all(
			config.sources
				.filter(
					(source) =>
						(resolved.scope.reach.kind === "all" || isSourceVisibleToAgent(source, agentId)) &&
						!legacySourceMutationDenied(c, source) &&
						!isSourceGenerationTombstoned(source, tombstonedSourceGenerations),
				)
				.map(async (source) => {
					if (!(await sourceReadable(source, agentId, resolved.scope))) return null;
					const stats = await sourceStats(source, agentId, resolved.scope);
					const health = await sourceHealth(source, agentId, stats, resolved.scope);
					return {
						...publicSource(source, Boolean(c.get("organization"))),
						...(c.get("organization") ? { lastIndexedAt: health.latestArtifactAt ?? undefined } : {}),
						stats,
						health,
						indexJob: c.get("organization") ? null : runs.job(sourceRunAgent(source), source.id),
					};
				}),
		);
		return c.json({
			version: config.version,
			sources: sources.filter((source) => source !== null),
		});
	});

	app.post("/api/sources/pick-directory", async (c) => {
		let body: PickDirectoryBody = {};
		try {
			body = (await jsonBody(c)().catch((): Record<string, unknown> => ({}))) as PickDirectoryBody;
		} catch {
			body = {};
		}

		const result = await pickDirectory(body.title ?? "Choose folder", pickerPlatform, pickerExecFile);
		if (result.ok === false) return c.json({ error: result.error }, 501);
		return c.json({ path: result.path });
	});

	app.post("/api/sources/pick-files", async (c) => {
		if (!isLoopbackRequest(c)) return c.json({ error: "Native file picking is local-only" }, 400);
		let body: PickDirectoryBody = {};
		try {
			body = (await jsonBody(c)().catch((): Record<string, unknown> => ({}))) as PickDirectoryBody;
		} catch {
			body = {};
		}

		const result = await pickFiles(body.title ?? "Choose files", pickerPlatform, pickerExecFile);
		if (result.ok === false) return c.json({ error: result.error }, 501);
		return c.json({ paths: result.paths });
	});

	app.post("/api/sources/obsidian", async (c) => {
		let body: AddObsidianSourceBody = {};
		try {
			body = (await jsonBody(c)()) as AddObsidianSourceBody;
		} catch {
			recordSourceConnectionFailure("obsidian", "invalid configuration");
			return c.json({ error: "Invalid JSON body" }, 400);
		}

		const root = body.root ?? body.path ?? "";
		if (typeof root === "string" && root.trim()) {
			const refusal = await privatePathRefusal(
				root,
				agentsDir,
				{ skipsHiddenPaths: true },
				{ provider: "obsidian", agentId: resolveSourceAgentId(c).agentId || null },
			);
			if (refusal) {
				recordSourceConnectionFailure("obsidian", refusal.reason);
				return c.json({ error: refusal.error }, 400);
			}
		}
		const excludeGlobs = Array.isArray(body.excludeGlobs)
			? body.excludeGlobs.filter((entry) => typeof entry === "string")
			: undefined;
		const releaseSourceMutation = await beginSourceMutationLease(c, agentsDir, sourceIdForObsidian(root));
		if (typeof releaseSourceMutation !== "function") return releaseSourceMutation;
		try {
			const writeScope = resolveSourceWriteIdentity(c);
			if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
			const result = upsertObsidianSource(
				{ root, name: body.name, excludeGlobs, writeIdentity: writeScope.identity },
				agentsDir,
			);
			if (result.ok === false) {
				recordSourceConnectionFailure("obsidian", result.error);
				return c.json({ error: result.error }, 400);
			}
			await recordSourceConnected(result.source, writeScope.identity.agentId);

			const job = index(result.source);

			return c.json(
				{
					source: publicSource(result.source, Boolean(c.get("organization"))),
					created: result.created,
					indexed: 0,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			releaseSourceMutation();
		}
	});

	app.post("/api/sources/discord", async (c) => {
		let body: AddDiscordSourceBody = {};
		try {
			body = (await jsonBody(c)()) as AddDiscordSourceBody;
		} catch {
			recordSourceConnectionFailure("discord", "invalid configuration");
			return c.json({ error: "Invalid JSON body" }, 400);
		}

		const desktopCachePath =
			typeof body.desktopCachePath === "string" && body.desktopCachePath.trim() ? body.desktopCachePath : undefined;
		if (body.syncMode === "desktop-cache" || desktopCachePath !== undefined) {
			const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
			if (denied) return denied;
		}
		if (desktopCachePath !== undefined) {
			const refusal = await privatePathRefusal(
				desktopCachePath,
				agentsDir,
				{ skipsHiddenPaths: false },
				{ provider: "discord", agentId: resolveSourceAgentId(c).agentId || null },
			);
			if (refusal) {
				recordSourceConnectionFailure("discord", refusal.reason);
				return c.json({ error: refusal.error }, 400);
			}
		}
		const guildIds = Array.isArray(body.guildIds)
			? body.guildIds.filter((entry): entry is string => typeof entry === "string")
			: typeof body.guildId === "string"
				? [body.guildId]
				: [];
		const channelFilter = Array.isArray(body.channelFilter)
			? body.channelFilter.filter((entry): entry is string => typeof entry === "string")
			: Array.isArray(body.channels)
				? body.channels.filter((entry): entry is string => typeof entry === "string")
				: undefined;
		const releaseSourceMutation = await beginSourceMutationLease(c, agentsDir, sourceIdForDiscord(body, guildIds));
		if (typeof releaseSourceMutation !== "function") return releaseSourceMutation;
		try {
			const writeScope = resolveSourceWriteIdentity(c);
			if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
			const result = upsertDiscordSource(
				{
					writeIdentity: writeScope.identity,
					guildIds,
					tokenRef: typeof body.tokenRef === "string" ? body.tokenRef : undefined,
					name: body.name,
					desktopCachePath,
					desktopCacheFullScan: body.desktopCacheFullScan,
					channelFilter,
					maxMessagesPerChannel: body.maxMessagesPerChannel,
					includeThreads: body.includeThreads,
					includeArchivedThreads: body.includeArchivedThreads,
					includePrivateArchivedThreads: body.includePrivateArchivedThreads,
					includeMembers: body.includeMembers,
					includeAttachments: body.includeAttachments,
					includeAttachmentText: body.includeAttachmentText,
					maxAttachmentTextBytes: body.maxAttachmentTextBytes,
					includeEmbeds: body.includeEmbeds,
					includePolls: body.includePolls,
					includeThreadMembers: body.includeThreadMembers,
					since: body.since,
					syncMode: body.syncMode,
				},
				agentsDir,
			);
			if (result.ok === false) {
				recordSourceConnectionFailure("discord", result.error);
				return c.json({ error: result.error }, 400);
			}
			await recordSourceConnected(result.source, writeScope.identity.agentId);

			const job = index(result.source);

			return c.json(
				{
					source: publicSource(result.source, Boolean(c.get("organization"))),
					created: result.created,
					indexed: 0,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			releaseSourceMutation();
		}
	});

	app.get("/api/sources/:sourceId/snapshot", async (c) => {
		const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
		if (resolved instanceof Response) return resolved;
		const source = loadSourcesConfig(agentsDir).sources.find(
			(entry) =>
				entry.id === c.req.param("sourceId") &&
				!isSourceGenerationTombstoned(
					entry,
					loadTombstonedSourceGenerations(
						agentsDir,
						typeof entry.providerSettings?.agentId === "string"
							? entry.providerSettings.agentId
							: resolveDaemonAgentId(),
					),
				),
		);
		if (
			!source ||
			legacySourceMutationDenied(c, source) ||
			!(await sourceReadable(source, resolved.agentId, resolved.scope))
		)
			return c.json({ error: "Source not found" }, 404);
		const snapshot = await contentRead(
			scopeReader(resolved.scope),
			{
				op: "source_snapshot",
				source: { id: source.id, kind: source.kind, name: source.name, root: source.root },
				agentId: resolved.agentId,
				includeLocalDiscord: c.req.query("includeLocalDiscord") === "true",
				now: new Date().toISOString(),
			},
			c.req.raw.signal,
		);
		return c.json(snapshot.result);
	});

	app.get("/api/sources/:sourceId/health", async (c) => {
		const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
		if (resolved instanceof Response) return resolved;
		const source = loadSourcesConfig(agentsDir).sources.find(
			(entry) =>
				entry.id === c.req.param("sourceId") &&
				!isSourceGenerationTombstoned(
					entry,
					loadTombstonedSourceGenerations(
						agentsDir,
						typeof entry.providerSettings?.agentId === "string"
							? entry.providerSettings.agentId
							: resolveDaemonAgentId(),
					),
				),
		);
		if (
			!source ||
			legacySourceMutationDenied(c, source) ||
			!(await sourceReadable(source, resolved.agentId, resolved.scope))
		)
			return c.json({ error: "Source not found" }, 404);
		const stats = await sourceStats(source, resolved.agentId, resolved.scope);
		const health = await sourceHealth(source, resolved.agentId, stats, resolved.scope);
		return c.json({
			source: {
				...publicSource(source, Boolean(c.get("organization"))),
				...(c.get("organization") ? { lastIndexedAt: health.latestArtifactAt ?? undefined } : {}),
			},
			stats,
			health,
		});
	});

	app.post("/api/sources/:sourceId/snapshot/import", async (c) => {
		const startedAt = Date.now();
		const writeScope = resolveSourceWriteIdentity(c);
		if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
		const sourceId = c.req.param("sourceId");
		const source = findConfiguredSource(sourceId, agentsDir, writeScope.identity.agentId, { includeTombstoned: true });
		if (!source || (source.writeIdentity && source.writeIdentity.agentId !== writeScope.identity.agentId))
			return c.json({ error: "Source not found" }, 404);
		if (legacySourceMutationDenied(c, source)) return c.json({ error: "permission", required: "admin" }, 403);
		const job = runs.job(sourceRunAgent(source), source.id);
		if (job?.status === "queued" || job?.status === "running") {
			return c.json({ error: "Source snapshot import cannot run while source indexing is queued or running" }, 409);
		}
		const releaseSourceMutation = leaseSourceMutation(source.id, agentsDir);
		if (typeof releaseSourceMutation !== "function") return c.json(releaseSourceMutation, 409);
		const hold = runs.hold(sourceRunAgent(source), source.id);
		try {
			if (!(await hold.drained(deps.runDrainMs ?? SOURCE_RUN_DRAIN_MS)))
				return c.json({ error: SOURCE_OPERATION_IN_PROGRESS_ERROR }, 409);
			let body: unknown;
			try {
				body = await jsonBody(c)();
			} catch {
				await recordSourceIndexOperation({
					source,
					agentId: writeScope.identity.agentId,
					discovered: 0,
					accepted: 0,
					failed: 1,
					durationMs: Date.now() - startedAt,
					outcome: "failed",
					failureClass: "parse",
					updateFreshness: false,
					searchable: false,
				});
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const result = await importSnapshot({
				author: writeScope.author,
				source,
				agentId: writeScope.identity.agentId,
				snapshot: body,
				includeLocalDiscord: c.req.query("includeLocalDiscord") === "true",
			});
			if (result.ok === false) {
				await recordSourceIndexOperation({
					source,
					agentId: writeScope.identity.agentId,
					discovered: 0,
					accepted: 0,
					failed: 1,
					durationMs: Date.now() - startedAt,
					outcome: "failed",
					failureClass: sourceFailureClass(result.error),
					updateFreshness: false,
					searchable: false,
				});
				return c.json({ error: result.error }, 400);
			}
			markSourceIndexed(source.id, undefined, agentsDir);
			await recordSourceIndexOperation({
				source,
				agentId: writeScope.identity.agentId,
				discovered: result.imported + result.skipped.localDiscordArtifacts,
				accepted: result.imported,
				skipped: result.skipped.localDiscordArtifacts,
				durationMs: Date.now() - startedAt,
				outcome: "success",
				updateFreshness: false,
				searchable: await sourceHasSearchableArtifacts(source, writeScope.identity.agentId),
			});
			return c.json(result);
		} finally {
			hold.release();
			releaseSourceMutation();
		}
	});

	app.post("/api/sources/github", async (c) => {
		let body: AddGitHubSourceBody = {};
		try {
			body = (await jsonBody(c)()) as AddGitHubSourceBody;
		} catch {
			recordSourceConnectionFailure("github", "invalid configuration");
			return c.json({ error: "Invalid JSON body" }, 400);
		}

		const repos = Array.isArray(body.repos)
			? body.repos.filter((entry): entry is string => typeof entry === "string")
			: typeof body.repo === "string"
				? [body.repo]
				: [];
		const releaseSourceMutation = await beginSourceMutationLease(c, agentsDir, sourceIdForGitHub(repos));
		if (typeof releaseSourceMutation !== "function") return releaseSourceMutation;
		try {
			const writeScope = resolveSourceWriteIdentity(c);
			if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
			const result = upsertGitHubSource(
				{
					writeIdentity: writeScope.identity,
					repos,
					tokenRef: typeof body.tokenRef === "string" ? body.tokenRef : undefined,
					name: body.name,
					resourceTypes: body.resourceTypes,
					state: body.state,
					includeComments: body.includeComments,
					labels: Array.isArray(body.labels)
						? body.labels.filter((entry): entry is string => typeof entry === "string")
						: undefined,
					docPaths: Array.isArray(body.docPaths)
						? body.docPaths.filter((entry): entry is string => typeof entry === "string")
						: undefined,
					maxItemsPerRepo: body.maxItemsPerRepo,
				},
				agentsDir,
			);
			if (result.ok === false) {
				recordSourceConnectionFailure("github", result.error);
				return c.json({ error: result.error }, 400);
			}
			await recordSourceConnected(result.source, writeScope.identity.agentId);

			const job = index(result.source);

			return c.json(
				{
					source: publicSource(result.source, Boolean(c.get("organization"))),
					created: result.created,
					indexed: 0,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			releaseSourceMutation();
		}
	});

	app.post("/api/sources/notion", async (c) => {
		let parsed: unknown;
		try {
			parsed = await jsonBody(c)();
		} catch {
			recordSourceConnectionFailure("notion", "invalid configuration");
			return c.json({ error: "Invalid JSON body" }, 400);
		}
		const body = parseAddNotionSourceBody(parsed);
		if ("error" in body) {
			recordSourceConnectionFailure("notion", "invalid configuration");
			return c.json({ error: body.error }, 400);
		}
		const releaseSourceMutation = await beginSourceMutationLease(c, agentsDir, notionSourceId(body.tokenRef));
		if (typeof releaseSourceMutation !== "function") return releaseSourceMutation;
		try {
			const writeScope = resolveSourceWriteIdentity(c);
			if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
			const result = upsertNotionSource({ ...body, writeIdentity: writeScope.identity }, agentsDir);
			if (result.ok === false) {
				recordSourceConnectionFailure("notion", result.error);
				return c.json({ error: result.error }, 400);
			}
			await recordSourceConnected(result.source, writeScope.identity.agentId);
			const job = index(result.source);
			return c.json(
				{
					source: publicSource(result.source, Boolean(c.get("organization"))),
					created: result.created,
					indexed: 0,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			releaseSourceMutation();
		}
	});

	app.post("/api/sources/web", async (c) => {
		let body: AddWebSourceBody = {};
		try {
			const parsed = (await jsonBody(c)()) as unknown;
			body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AddWebSourceBody) : {};
		} catch {
			recordSourceConnectionFailure("web", "invalid configuration");
			return c.json({ error: "Invalid JSON body" }, 400);
		}
		const releaseSourceMutation = await beginSourceMutationLease(c, agentsDir, sourceIdForWeb(body.url));
		if (typeof releaseSourceMutation !== "function") return releaseSourceMutation;
		try {
			const writeScope = resolveSourceWriteIdentity(c);
			if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
			const result = upsertWebSource(
				{
					writeIdentity: writeScope.identity,
					url: typeof body.url === "string" ? body.url : "",
					name: typeof body.name === "string" ? body.name : undefined,
				},
				agentsDir,
			);
			if (result.ok === false) {
				recordSourceConnectionFailure("web", result.error);
				return c.json({ error: result.error }, 400);
			}
			await recordSourceConnected(result.source, writeScope.identity.agentId);
			const job = index(result.source);
			return c.json(
				{
					source: publicSource(result.source, Boolean(c.get("organization"))),
					created: result.created,
					indexed: 0,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			releaseSourceMutation();
		}
	});

	const removeSourceRoute = async (c: Context): Promise<Response> => {
		const sourceId = c.req.param("sourceId") ?? "";
		const writeScope = resolveSourceWriteIdentity(c);
		if (!writeScope.ok) return c.json({ error: writeScope.error }, 403);
		let source = findConfiguredSource(sourceId, agentsDir, writeScope.identity.agentId, { includeTombstoned: true });
		if (source === undefined) {
			const unreadable = await failureOf(() => {
				source = loadSourceRemovals(agentsDir).find(
					(removal) => removal.source.id === sourceId && removal.agentId === writeScope.identity.agentId,
				)?.source;
			});
			if (unreadable !== undefined) return c.json({ error: unreadable }, 500);
		}
		if (source === undefined || (source.writeIdentity && source.writeIdentity.agentId !== writeScope.identity.agentId))
			return c.json({ error: "Source not found" }, 404);
		if (legacySourceMutationDenied(c, source)) return c.json({ error: "permission", required: "admin" }, 403);
		const sourceAgentId = writeScope.identity.agentId;
		if (source.kind === "import" && source.providerSettings?.agentId !== sourceAgentId)
			return c.json({ error: "Source not found" }, 404);
		const principal = c.get("principal");
		if (!principal || principal.allowedProjects !== null) return c.json({ error: "permission" }, 403);
		const removal = await removeConfiguredSource({
			source,
			principal: isolationPrincipal(principal),
			agentId: sourceAgentId,
			agentsDir,
			runs,
			purgeNativeSource: deps.purgeNativeSource,
			drainMs: deps.runDrainMs,
		});
		if ("error" in removal) return c.json({ error: removal.error }, removal.status === "busy" ? 409 : 500);
		const body = {
			source: publicSource(source, Boolean(c.get("organization"))),
			purged: removal.purged,
			removal: removal.status,
		};
		if (removal.status === "pending") return c.json({ ...body, pending: true }, 202);
		return c.json(removal.status === "cleanup_pending" ? { ...body, cleanupPending: true } : body);
	};
	app.delete("/api/sources/:sourceId", removeSourceRoute);
	registerSourceChangeRoutes(app, {
		agentsDir,
		writer: resolveSourceWriteIdentity,
		find: (sourceId, agentId) => findConfiguredSource(sourceId, agentsDir, agentId, { includeTombstoned: true }),
		denied: legacySourceMutationDenied,
		remove: removeSourceRoute,
		lease: (c, sourceId) => beginSourceMutationLease(c, agentsDir, sourceId),
		refusal: async (path, kind, agentId) =>
			(
				await privatePathRefusal(
					path,
					agentsDir,
					{ skipsHiddenPaths: kind === "obsidian" },
					{ provider: kind, agentId },
				)
			)?.error,
		index,
		present: (c, source) => publicSource(source, Boolean(c.get("organization"))),
	});
}

function legacySourceMutationDenied(c: Context, source: SignetSourceEntry): boolean {
	return Boolean(c.get("organization")) && !source.writeIdentity && c.get("principal")?.role !== "admin";
}

function publicSource(source: SignetSourceEntry, organizationMode = true) {
	return {
		...(organizationMode ? {} : { generation: source.generation }),
		id: source.id,
		kind: source.kind,
		name: source.name,
		root: source.root,
		enabled: source.enabled,
		mode: source.mode,
		createdAt: source.createdAt,
		updatedAt: source.updatedAt,
		lastIndexedAt: source.lastIndexedAt,
		excludeGlobs: source.excludeGlobs,
		providerSettings: publicSourceSettings(source.providerSettings),
		capabilities: sourceCapabilities(source),
		...(source.writeIdentity
			? { agentId: source.writeIdentity.agentId, authorUserId: source.writeIdentity.authorUserId }
			: {}),
	};
}

function publicSourceSettings(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(publicSourceSettings);
	if (typeof value !== "object" || value === null) return value;
	const internal = new Set([
		"writeidentity",
		"authorcredential",
		"authoruserid",
		"agentid",
		"generation",
		"contenthash",
		"importkey",
		"compartmentid",
		"normalizedcontent",
		"vectorclock",
		"idempotencykey",
		"rowid",
	]);
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !internal.has(key.replaceAll("_", "").toLowerCase()))
			.map(([key, entry]) => [key, publicSourceSettings(entry)]),
	);
}

async function beginSourceMutationLease(
	c: Context,
	agentsDir: string,
	sourceId: string | undefined,
): Promise<(() => void) | Response> {
	if (sourceId === undefined) return () => {};
	const source = loadSourcesConfig(agentsDir).sources.find((entry) => entry.id === sourceId);
	if (source && legacySourceMutationDenied(c, source)) return c.json({ error: "permission", required: "admin" }, 403);
	if (currentWritePrincipal()) {
		const principal = c.get("principal");
		if (!principal) return c.json({ error: "principal_required" }, 401);
		const writeScope = resolveSourceWriteIdentity(c);
		if (writeScope.ok === false) return c.json({ error: writeScope.error }, 401);
		await admitWriteDestination(principal, writeScope.identity.agentId, { sourceId }, c.req.path, undefined);
	}
	const release = leaseSourceMutation(sourceId, agentsDir);
	return typeof release === "function" ? release : c.json(release, 409);
}

function sourceIdForObsidian(root: string): string | undefined {
	if (typeof root !== "string") return undefined;
	const trimmed = root.trim();
	const normalized = trimmed ? resolve(trimmed) : root;
	return `obsidian:${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

function sourceIdForWeb(url: string | undefined): string | undefined {
	if (url === undefined) return undefined;
	const normalized = normalizePublicWebUrl(url);
	return normalized === null ? undefined : `web:${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

function sourceIdForDiscord(body: AddDiscordSourceBody, guildIds: readonly string[]): string {
	const settings = parseDiscordSettings({
		guildIds,
		desktopCachePath: body.desktopCachePath,
		syncMode: body.syncMode,
	});
	const root =
		settings.syncMode === "desktop-cache"
			? (settings.desktopCachePath ?? DEFAULT_DISCORD_DESKTOP_CACHE_PATH)
			: `discord://guilds/${settings.guildIds.slice().sort().join(",")}`;
	return settings.syncMode === "desktop-cache"
		? `discord-cache:${createHash("sha256").update(root).digest("hex").slice(0, 16)}`
		: `discord:${createHash("sha256").update(settings.guildIds.slice().sort().join(",")).digest("hex").slice(0, 16)}`;
}

function parseAddNotionSourceBody(
	value: unknown,
): { readonly tokenRef: string; readonly name?: string; readonly maxPages?: number } | { readonly error: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Request body must be an object" };
	const body = value as Record<string, unknown>;
	if (typeof body.tokenRef !== "string") return { error: "Notion tokenRef is required" };
	if (body.name !== undefined && typeof body.name !== "string") return { error: "Notion name must be a string" };
	if (body.maxPages !== undefined && typeof body.maxPages !== "number")
		return { error: "Notion maxPages must be a number" };
	return {
		tokenRef: body.tokenRef,
		...(typeof body.name === "string" ? { name: body.name } : {}),
		...(typeof body.maxPages === "number" ? { maxPages: body.maxPages } : {}),
	};
}

function sourceIdForGitHub(repos: readonly string[]): string {
	const settings = parseGitHubSettings({ repos });
	return `github:${createHash("sha256").update(settings.repos.slice().sort().join(",")).digest("hex").slice(0, 16)}`;
}

function findConfiguredSource(
	sourceId: string,
	agentsDir: string,
	agentId: string,
	options: { readonly includeTombstoned?: boolean } = {},
): SignetSourceEntry | undefined {
	const tombstonedSourceGenerations = loadTombstonedSourceGenerations(agentsDir, agentId);
	return loadSourcesConfig(agentsDir).sources.find(
		(source: SignetSourceEntry) =>
			source.id === sourceId &&
			isSourceVisibleToAgent(source, agentId) &&
			(options.includeTombstoned === true || !isSourceGenerationTombstoned(source, tombstonedSourceGenerations)),
	);
}

function isSourceVisibleToAgent(source: SignetSourceEntry, agentId: string): boolean {
	return source.writeIdentity
		? source.writeIdentity.agentId === agentId
		: source.kind !== "import" || source.providerSettings?.agentId === agentId;
}

interface SourceStats {
	readonly artifacts: number;
	readonly chunks: number;
	readonly indexed: number;
	readonly hasEligibleUnconsumedEvidence: boolean;
	readonly error?: string;
}

interface SourceHealth {
	readonly status: "healthy" | "degraded" | "unhealthy" | "empty" | "unknown";
	readonly generatedAt: string;
	readonly error?: string;
	readonly latestArtifactAt: string | null;
	readonly latestCheckpointAt: string | null;
	readonly chunkCoverage: number;
	readonly failures: {
		readonly total: number;
		readonly recoverable: number;
	};
	readonly checkpoints: {
		readonly total: number;
		readonly partial: number;
		readonly stale: number;
	};
	readonly purge: {
		readonly deletedArtifacts: number;
		readonly retainedArtifacts: number;
		readonly orphanChunks: number;
		readonly orphanChunksIsMinimum: boolean;
	};
	readonly semantic: {
		readonly entities: number;
		readonly aspects: number;
		readonly attributes: number;
		readonly dependencies: number;
		readonly communities: number;
		readonly total: number;
		readonly documentEntityId: string | null;
	};
	readonly importExtraction?: ImportExtractionOutcome;
	readonly importedConversations?: number;
	readonly permission: {
		readonly status: "clear" | "denied";
		readonly issues: readonly { readonly path: string; readonly guidance: string }[];
	};
}

async function sourceStats(source: SignetSourceEntry, agentId: string, scope?: ReadScope): Promise<SourceStats> {
	try {
		const [artifactRow, chunkRow, hasEligibleUnconsumedEvidence] = await Promise.all([
			sourceRead(
				scope,
				{ op: "sources.stats_artifacts", agentId, sourceId: source.id, obsidianPaths: obsidianPaths(source) },
				3_000,
			),
			sourceRead(scope, { op: "sources.stats_chunks", agentId, chunks: sourceChunks(source) }, 3_000),
			dbOwnerSourceEvidenceEligibility(
				{
					agentId,
					sourceEntryId: source.id,
					legacyObsidianRoot: source.kind === "obsidian" ? source.root : undefined,
					...(scope ? { scope } : {}),
				},
				{ operation: "sources.stats_evidence", deadlineMs: 3_000 },
			),
		]);
		const artifacts = artifactRow.result.count;
		const chunks = chunkRow.result.count;
		return { artifacts, chunks, indexed: artifacts, hasEligibleUnconsumedEvidence };
	} catch (error) {
		rethrowCoreIsolationError(error);
		const reason = error instanceof Error ? error.message : String(error);
		return { artifacts: 0, chunks: 0, indexed: 0, hasEligibleUnconsumedEvidence: false, error: reason };
	}
}

async function sourceHealth(
	source: SignetSourceEntry,
	agentId: string,
	stats: SourceStats,
	scope?: ReadScope,
): Promise<SourceHealth> {
	const generatedAt = new Date().toISOString();
	try {
		const permission =
			source.kind === "obsidian" || source.kind === "discord"
				? nativeMemorySourcePermissionHealth(
						{ harness: source.kind === "discord" ? "discord" : "obsidian", root: source.root },
						agentId,
					)
				: { status: "clear" as const, issues: [] };
		const [artifactSummary, discordSummary, semantic, orphans] = await Promise.all([
			artifactHealthSummary(source, agentId, scope),
			discordHealthSummary(source, agentId, scope),
			semanticHealthSummary(source, agentId, scope),
			sourceOrphanChunks(source, agentId, scope),
		]);
		const fullScope = !scope || scope.compartments === "all";
		const importExtraction =
			fullScope && source.kind === "import" ? readImportedSourceOutcome(source.id, agentId) : undefined;
		const conversations =
			source.kind !== "import"
				? undefined
				: fullScope
					? await countImportedConversations(source.id, agentId)
					: ({ ok: false, error: "imported conversations are outside this read scope" } as const);
		const projected = projectSourceHealth({
			permission: permission.status,
			evidence: [countedSourceStats(stats), ...(conversations ? [conversations] : [])],
			failures: artifactSummary.failures.total,
			checkpoints: discordSummary.checkpoints,
			retainedArtifacts: artifactSummary.retainedArtifacts,
			orphanChunks: orphans.count,
		});
		return {
			...projected,
			...(conversations?.ok ? { importedConversations: conversations.value } : {}),
			generatedAt,
			latestArtifactAt: artifactSummary.latestArtifactAt,
			latestCheckpointAt: discordSummary.latestCheckpointAt,
			chunkCoverage: stats.artifacts > 0 ? Math.min(1, stats.chunks / stats.artifacts) : stats.chunks > 0 ? 1 : 0,
			failures: artifactSummary.failures,
			checkpoints: discordSummary.checkpoints,
			purge: {
				deletedArtifacts: artifactSummary.deletedArtifacts,
				retainedArtifacts: artifactSummary.retainedArtifacts,
				orphanChunks: orphans.count,
				orphanChunksIsMinimum: orphans.isMinimum,
			},
			semantic,
			...(importExtraction ? { importExtraction } : {}),
			permission,
		};
	} catch (err) {
		rethrowCoreIsolationError(err);
		return {
			status: "unknown",
			error: `Source health diagnostics failed: ${err instanceof Error ? err.message : String(err)}`,
			generatedAt,
			latestArtifactAt: null,
			latestCheckpointAt: null,
			chunkCoverage: stats.artifacts > 0 ? Math.min(1, stats.chunks / stats.artifacts) : stats.chunks > 0 ? 1 : 0,
			failures: { total: 0, recoverable: 0 },
			checkpoints: { total: 0, partial: 0, stale: 0 },
			purge: {
				deletedArtifacts: 0,
				retainedArtifacts: 0,
				orphanChunks: stats.artifacts === 0 ? stats.chunks : 0,
				orphanChunksIsMinimum: true,
			},
			semantic: {
				entities: 0,
				aspects: 0,
				attributes: 0,
				dependencies: 0,
				communities: 0,
				total: 0,
				documentEntityId: null,
			},
			permission: { status: "clear", issues: [] },
		};
	}
}
const SOURCE_HEALTH_PAGE_ROWS = 500;
const SOURCE_HEALTH_PAGES = 20;

async function pagedSourceHealthRows<Row extends { readonly rowid: number }>(
	read: (afterRowid: number, limit: number) => Promise<readonly Row[]>,
	visit: (rows: readonly Row[]) => void,
): Promise<{ readonly complete: boolean }> {
	let cursor = 0;
	for (let page = 0; page < SOURCE_HEALTH_PAGES; page++) {
		const rows = await read(cursor, SOURCE_HEALTH_PAGE_ROWS);
		visit(rows);
		const last = rows.at(-1);
		if (!last || rows.length < SOURCE_HEALTH_PAGE_ROWS) return { complete: true };
		cursor = last.rowid;
	}
	return { complete: (await read(cursor, 1)).length === 0 };
}

async function sourceOrphanChunks(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<{ readonly count: number; readonly isMinimum: boolean }> {
	const livePaths = await liveSourceArtifactPaths(source, agentId, scope);
	if (livePaths === null) return { count: 0, isMinimum: true };
	let orphans = 0;
	const { complete } = await pagedSourceHealthRows(
		async (afterRowid, limit) =>
			(
				await sourceRead(
					scope,
					{ op: "sources.health_orphan_chunks", agentId, chunks: sourceChunks(source), afterRowid, limit },
					5_000,
				)
			).result,
		(rows) => {
			for (const chunk of rows) if (!sourceChunkMatchesLiveArtifact(source, chunk, livePaths)) orphans++;
		},
	);
	return { count: orphans, isMinimum: !complete };
}

async function liveSourceArtifactPaths(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<ReadonlySet<string> | null> {
	const paths = new Set<string>();
	const { complete } = await pagedSourceHealthRows(
		async (afterRowid, limit) =>
			(
				await sourceRead(
					scope,
					{
						op: "sources.health_live_paths",
						agentId,
						sourceId: source.id,
						obsidianPaths: obsidianPaths(source),
						afterRowid,
						limit,
					},
					5_000,
				)
			).result,
		(rows) => {
			for (const row of rows) paths.add(normalizeSourcePath(row.sourcePath));
		},
	);
	return complete ? paths : null;
}

function sourceChunkMatchesLiveArtifact(
	source: SignetSourceEntry,
	chunk: SourceChunkHealthRow,
	livePaths: ReadonlySet<string>,
): boolean {
	const explicitPath = sourcePathFromChunkText(chunk.chunkText);
	if (explicitPath && livePaths.has(normalizeSourcePath(explicitPath))) return true;
	const localPath = sourceLocalPathFromChunkId(source.id, chunk.sourceId);
	if (!localPath) return false;
	return sourcePathCandidates(source, localPath).some((candidate) => livePaths.has(candidate));
}

function sourcePathFromChunkText(chunkText: string | null): string | null {
	if (!chunkText) return null;
	const line = chunkText.split("\n").find((part) => part.trimStart().toLowerCase().startsWith("source_path:"));
	return line ? normalizeSourcePath(line.trimStart().slice("source_path:".length).trim()) : null;
}

function sourceLocalPathFromChunkId(sourceId: string, chunkSourceId: string): string | null {
	const prefix = `${sourceId}:`;
	if (!chunkSourceId.startsWith(prefix)) return null;
	const localWithAnchor = chunkSourceId.slice(prefix.length);
	const anchorIndex = localWithAnchor.indexOf("#");
	const localPath = anchorIndex >= 0 ? localWithAnchor.slice(0, anchorIndex) : localWithAnchor;
	return localPath ? normalizeSourcePath(localPath) : null;
}

function sourcePathCandidates(source: SignetSourceEntry, localPath: string): readonly string[] {
	const normalized = normalizeSourcePath(localPath);
	const root = normalizeSourcePath(source.root).replace(/\/$/, "");
	return [normalized, `${root}/${normalized}`, `discord://${normalized}`, `discord-cache://${normalized}`].map(
		normalizeSourcePath,
	);
}

function normalizeSourcePath(value: string): string {
	return value.replace(/\\/g, "/").replace(/([^:])\/{2,}/g, "$1/");
}

async function artifactHealthSummary(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<{
	readonly latestArtifactAt: string | null;
	readonly deletedArtifacts: number;
	readonly retainedArtifacts: number;
	readonly failures: {
		readonly total: number;
		readonly recoverable: number;
	};
}> {
	const [row, failures] = await Promise.all([
		sourceRead(
			scope,
			{ op: "sources.health_artifacts", agentId, sourceId: source.id, obsidianPaths: obsidianPaths(source) },
			3_000,
		),
		sourceFailureHealthFromDb(source, agentId, scope),
	]);
	return {
		latestArtifactAt: stringOrNull(row.result.latestArtifactAt),
		deletedArtifacts: row.result.deletedArtifacts ?? 0,
		retainedArtifacts: row.result.retainedArtifacts ?? 0,
		failures,
	};
}

async function sourceFailureHealthFromDb(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<{ readonly total: number; readonly recoverable: number }> {
	const { result: rows } = await sourceRead(
		scope,
		{ op: "sources.health_failures", agentId, sourceId: source.id, sourceKind: `source_${source.kind}_failure` },
		3_000,
	);
	let recoverable = 0;
	for (const row of rows) if (parseJsonObject(row.sourceMetaJson)?.recoverable === true) recoverable++;
	return { total: rows.length, recoverable };
}

interface DiscordHealthSummary {
	readonly latestCheckpointAt: string | null;
	readonly checkpoints: {
		readonly total: number;
		readonly partial: number;
		readonly stale: number;
	};
}

async function discordHealthSummary(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<DiscordHealthSummary> {
	if (source.kind !== "discord") {
		return {
			latestCheckpointAt: null,
			checkpoints: { total: 0, partial: 0, stale: 0 },
		};
	}
	const { result: rows } = await sourceRead(
		scope,
		{ op: "sources.health_discord", agentId, sourceId: source.id },
		5_000,
	);
	let checkpoints = 0;
	let partial = 0;
	let stale = 0;
	let latestCheckpointAt: string | null = null;
	for (const row of rows) {
		if (row.sourceKind === "source_discord_failure") continue;
		const meta = parseJsonObject(row.sourceMetaJson);
		checkpoints++;
		if (meta?.status === "partial") partial++;
		if (isStaleCheckpoint(row.updatedAt, source.lastIndexedAt)) stale++;
		latestCheckpointAt = maxIsoTimestamp(latestCheckpointAt, stringOrNull(row.updatedAt));
	}
	return {
		latestCheckpointAt,
		checkpoints: { total: checkpoints, partial, stale },
	};
}

async function semanticHealthSummary(
	source: SignetSourceEntry,
	agentId: string,
	scope?: ReadScope,
): Promise<SourceHealth["semantic"]> {
	const [entityRow, documentEntity, aspectsRow, attributesRow, dependenciesRow, communitiesRow] = await Promise.all([
		sourceRead(scope, { op: "sources.health_entities", agentId, sourceId: source.id }, 3_000),
		sourceRead(scope, { op: "sources.health_document_entity", agentId, sourceId: source.id }, 3_000),
		sourceRead(scope, { op: "sources.health_aspects", agentId, sourceId: source.id }, 3_000),
		sourceRead(scope, { op: "sources.health_attributes", agentId, sourceId: source.id }, 3_000),
		sourceRead(scope, { op: "sources.health_dependencies", agentId, sourceId: source.id }, 3_000),
		sourceRead(scope, { op: "sources.health_communities", agentId, sourceId: source.id }, 3_000),
	]);
	const entities = entityRow.result.count;
	const aspects = aspectsRow.result.count;
	const attributes = attributesRow.result.count;
	const dependencies = dependenciesRow.result.count;
	const communities = communitiesRow.result.count;
	return {
		entities,
		aspects,
		attributes,
		dependencies,
		communities,
		total: entities + aspects + attributes + dependencies + communities,
		documentEntityId: documentEntity.result?.id ?? null,
	};
}

function parseJsonObject(value: string | null): Readonly<Record<string, unknown>> | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Readonly<Record<string, unknown>>)
			: null;
	} catch {
		return null;
	}
}

function isStaleCheckpoint(updatedAt: string | null, lastIndexedAt: string | undefined): boolean {
	if (!updatedAt || !lastIndexedAt) return false;
	const updatedMs = Date.parse(updatedAt);
	const indexedMs = Date.parse(lastIndexedAt);
	if (!Number.isFinite(updatedMs) || !Number.isFinite(indexedMs)) return false;
	return indexedMs - updatedMs > 60_000;
}

function maxIsoTimestamp(left: string | null, right: string | null): string | null {
	if (!right) return left;
	if (!left) return right;
	return Date.parse(right) > Date.parse(left) ? right : left;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

async function pickFiles(
	title: string,
	platform: NodeJS.Platform,
	execFileForPicker: PickerExecFile,
): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
	const trimmedTitle = title.trim() || "Choose files";
	const errors: string[] = [];
	const preflightError = await osascriptPickerPreflight(platform, execFileForPicker, "file");
	if (preflightError) return { ok: false, error: preflightError };

	for (const candidate of filePickerCommands(trimmedTitle, platform)) {
		try {
			const { stdout } = await execFileForPicker(candidate.command, candidate.args, { timeout: 120_000 });
			const paths = stdout
				.split(/\r?\n|\|/)
				.map((path) => path.trim())
				.filter((path) => path.length > 0);
			if (paths.length > 0) return { ok: true, paths };
		} catch (err) {
			errors.push(`${candidate.command}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return {
		ok: false,
		error: `No native file picker is available for this daemon environment. Tried: ${errors.join("; ")}`,
	};
}

function isLoopbackRequest(c: Context): boolean {
	const peer = getPeerAddress(c);
	if (peer === null) return false;
	const normalized = peer
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return (
		normalized === "localhost" ||
		normalized === "127.0.0.1" ||
		normalized === "::1" ||
		normalized === "::ffff:127.0.0.1"
	);
}

function filePickerCommands(title: string, platform: NodeJS.Platform): Array<{ command: string; args: string[] }> {
	if (process.env.SIGNET_FILE_PICKER) {
		return [{ command: process.env.SIGNET_FILE_PICKER, args: [] }];
	}

	if (platform === "darwin") {
		return [
			{
				command: "osascript",
				args: [
					"-e",
					`set picked to choose file with prompt ${JSON.stringify(title)} with multiple selections allowed\nset output to ""\nrepeat with itemRef in picked\nset output to output & POSIX path of itemRef & linefeed\nend repeat\nreturn output`,
				],
			},
		];
	}

	if (platform === "win32") {
		return [
			{
				command: "powershell.exe",
				args: [
					"-NoProfile",
					"-Command",
					`Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Multiselect = $true; $d.Title = ${JSON.stringify(title)}; if ($d.ShowDialog() -eq 'OK') { $d.FileNames -join [Environment]::NewLine }`,
				],
			},
		];
	}

	return [
		{ command: "zenity", args: ["--file-selection", "--multiple", "--separator=|", "--title", title] },
		{
			command: "kdialog",
			args: ["--getopenfilename", homedir(), "*", "--multiple", "--separate-output", "--title", title],
		},
	];
}

async function pickDirectory(
	title: string,
	platform: NodeJS.Platform,
	execFileForPicker: PickerExecFile,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
	const trimmedTitle = title.trim() || "Choose folder";
	const preflightError = await osascriptPickerPreflight(platform, execFileForPicker, "folder");
	if (preflightError) return { ok: false, error: preflightError };
	const candidates = pickerCommands(trimmedTitle, platform);
	const errors: string[] = [];

	for (const candidate of candidates) {
		try {
			const { stdout } = await execFileForPicker(candidate.command, candidate.args, { timeout: 120_000 });
			const path = stdout.trim();
			if (path) return { ok: true, path };
		} catch (err) {
			errors.push(`${candidate.command}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return {
		ok: false,
		error: `No native folder picker is available for this daemon environment. Tried: ${errors.join("; ")}`,
	};
}

function pickerCommands(title: string, platform: NodeJS.Platform): Array<{ command: string; args: string[] }> {
	if (process.env.SIGNET_DIRECTORY_PICKER) {
		return [{ command: process.env.SIGNET_DIRECTORY_PICKER, args: [] }];
	}

	if (platform === "darwin") {
		return [
			{
				command: "osascript",
				args: ["-e", `POSIX path of (choose folder with prompt ${JSON.stringify(title)})`],
			},
		];
	}

	if (platform === "win32") {
		return [
			{
				command: "powershell.exe",
				args: [
					"-NoProfile",
					"-Command",
					`Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = ${JSON.stringify(title)}; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }`,
				],
			},
		];
	}

	return [
		{ command: "zenity", args: ["--file-selection", "--directory", "--title", title] },
		{ command: "kdialog", args: ["--title", title, "--getexistingdirectory", homedir()] },
	];
}

async function osascriptPickerPreflight(
	platform: NodeJS.Platform,
	execFileForPicker: PickerExecFile,
	kind: "file" | "folder",
): Promise<string | null> {
	if (platform !== "darwin") return null;
	const override = kind === "file" ? process.env.SIGNET_FILE_PICKER : process.env.SIGNET_DIRECTORY_PICKER;
	if (override) return null;

	const guiError = `Native macOS ${kind} picking requires an active GUI session (Aqua). Run the desktop app in a logged-in macOS session, or configure a non-interactive picker override.`;
	try {
		const { stdout } = await execFileForPicker("launchctl", ["managername"], { timeout: 3_000 });
		if (stdout.trim() !== "Aqua") return guiError;
	} catch {
		return guiError;
	}

	try {
		await execFileForPicker("osascript", ["-e", 'tell application "System Events" to return name'], { timeout: 5_000 });
		return null;
	} catch {
		return `Native macOS ${kind} picking requires Automation permission for osascript. Grant access in System Settings → Privacy & Security → Automation, or configure a non-interactive picker override.`;
	}
}
