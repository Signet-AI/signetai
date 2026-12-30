import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { attempt } from "./attempt";
import { resolveWorkspacePath } from "./workspace";
import { resolveWorkspaceLayout } from "./workspace-layout";

export type SignetSourceKind = "obsidian" | "web" | (string & {});
export type SignetSourceMode = "read-only";
export type SignetSourceProviderSettings = Readonly<Record<string, unknown>>;

export interface SourceWriteIdentity {
	readonly agentId: string;
	readonly authorUserId: string | null;
	readonly authorCredential: string;
}
interface SourceWriteIdentityInput {
	readonly writeIdentity?: SourceWriteIdentity;
}
function sourceWriteIdentity(
	input: SourceWriteIdentityInput,
	existing: SignetSourceEntry | undefined,
): { readonly writeIdentity?: SourceWriteIdentity } {
	if (input.writeIdentity && existing?.writeIdentity && existing.writeIdentity.agentId !== input.writeIdentity.agentId)
		throw new Error("source_agent_conflict");
	const identity = existing?.writeIdentity ?? input.writeIdentity;
	if (identity && (!identity.agentId || !identity.authorCredential)) throw new Error("source_identity_required");
	return identity ? { writeIdentity: identity } : {};
}

export interface SignetSourceEntry {
	readonly writeIdentity?: SourceWriteIdentity;
	readonly id: string;
	readonly generation?: string;
	readonly kind: SignetSourceKind;
	readonly name: string;
	readonly root: string;
	readonly enabled: boolean;
	readonly mode: SignetSourceMode;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastIndexedAt?: string;
	readonly excludeGlobs?: readonly string[];
	readonly providerSettings?: SignetSourceProviderSettings;
}

export const DEFAULT_OBSIDIAN_EXCLUDE_GLOBS = [
	"**/.obsidian/**",
	"**/.trash/**",
	"**/.hermes/**",
	"**/.*/**",
	"**/.*",
] as const;

export interface SignetSourcesConfig {
	readonly version: 1;
	readonly sources: readonly SignetSourceEntry[];
}

export interface AddObsidianSourceInput extends SourceWriteIdentityInput {
	readonly root: string;
	readonly name?: string;
	readonly excludeGlobs?: readonly string[];
	readonly now?: string;
}

export interface WebSourceSettings {
	readonly url: string;
}

export interface AddWebSourceInput extends SourceWriteIdentityInput {
	readonly url: string;
	readonly name?: string;
	readonly now?: string;
}

export type DiscordSourceSyncMode = "rest" | "gateway-tail" | "desktop-cache";
export type GitHubSourceResourceType = "issues" | "pulls" | "discussions" | "docs";
export type GitHubSourceState = "open" | "closed" | "all";

export interface DiscordSourceSettings {
	readonly guildIds: readonly string[];
	readonly tokenRef: string;
	readonly desktopCachePath?: string;
	readonly desktopCacheFullScan: boolean;
	readonly channelFilter?: readonly string[];
	readonly maxMessagesPerChannel: number;
	readonly includeThreads: boolean;
	readonly includeArchivedThreads: boolean;
	readonly includePrivateArchivedThreads: boolean;
	readonly includeMembers: boolean;
	readonly includeAttachments: boolean;
	readonly includeAttachmentText: boolean;
	readonly maxAttachmentTextBytes: number;
	readonly includeEmbeds: boolean;
	readonly includePolls: boolean;
	readonly includeThreadMembers: boolean;
	readonly since?: string;
	readonly syncMode: DiscordSourceSyncMode;
}

export interface AddDiscordSourceInput extends SourceWriteIdentityInput {
	readonly guildIds?: readonly string[];
	readonly tokenRef?: string;
	readonly desktopCachePath?: string;
	readonly desktopCacheFullScan?: boolean;
	readonly name?: string;
	readonly channelFilter?: readonly string[];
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
	readonly syncMode?: DiscordSourceSyncMode;
	readonly now?: string;
}

export interface GitHubSourceSettings {
	readonly repos: readonly string[];
	readonly tokenRef?: string;
	readonly resourceTypes: readonly GitHubSourceResourceType[];
	readonly state: GitHubSourceState;
	readonly includeComments: boolean;
	readonly labels?: readonly string[];
	readonly docPaths: readonly string[];
	readonly maxItemsPerRepo: number;
}

export interface AddGitHubSourceInput extends SourceWriteIdentityInput {
	readonly repos: readonly string[];
	readonly tokenRef?: string;
	readonly name?: string;
	readonly resourceTypes?: readonly GitHubSourceResourceType[];
	readonly state?: GitHubSourceState;
	readonly includeComments?: boolean;
	readonly labels?: readonly string[];
	readonly docPaths?: readonly string[];
	readonly maxItemsPerRepo?: number;
	readonly now?: string;
}

export interface NotionSourceSettings {
	readonly tokenRef: string;
	readonly maxPages: number;
}

export interface AddNotionSourceInput extends SourceWriteIdentityInput {
	readonly tokenRef: string;
	readonly name?: string;
	readonly maxPages?: number;
	readonly now?: string;
}

export type ImportedSourceDuplicateMode = "skip" | "replace" | "reimport";

export interface AddImportedSourceInput extends SourceWriteIdentityInput {
	readonly duplicateSourceId?: string | null;
	readonly contentRegistry?: boolean;
	readonly classificationKey?: string;
	readonly importKey?: string;
	readonly fileName: string;
	readonly contentHash: string;
	readonly format: string;
	readonly agentId?: string;
	readonly duplicateMode?: ImportedSourceDuplicateMode;
	readonly sourceId?: string;
	readonly now?: string;
}

export type AddImportedSourceResult =
	| { readonly ok: true; readonly source: SignetSourceEntry; readonly created: boolean; readonly duplicate: boolean }
	| { readonly ok: false; readonly error: string };

export type AddSourceResult =
	| { readonly ok: true; readonly source: SignetSourceEntry; readonly created: boolean }
	| { readonly ok: false; readonly error: string };

export type RemoveSourceResult =
	| { readonly ok: true; readonly source: SignetSourceEntry }
	| { readonly ok: false; readonly error: string };

export interface SourceRemovalMarker {
	readonly principal?: unknown;
	readonly id: string;
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly deletedAt: string;
}

export type SourceRemoval = "removed" | "pending" | "cleanup_pending";

export interface SourceRemovalResponse {
	readonly source: Pick<SignetSourceEntry, "id" | "kind" | "name" | "root">;
	readonly purged: number;
	readonly removal: SourceRemoval;
}

export interface SourceImportStatusResponse {
	readonly job: { readonly id: string; readonly state: string };
	readonly files: readonly unknown[];
}

export type RemoveSourceIfGenerationResult =
	| { readonly ok: true; readonly removed: true; readonly source: SignetSourceEntry }
	| { readonly ok: true; readonly removed: false; readonly source: SignetSourceEntry | undefined }
	| { readonly ok: false; readonly error: string };

const SOURCES_CONFIG_VERSION = 1;
export const DEFAULT_DISCORD_MAX_MESSAGES_PER_CHANNEL = 1000;
export const MAX_DISCORD_MAX_MESSAGES_PER_CHANNEL = 10_000;
export const DEFAULT_DISCORD_MAX_ATTACHMENT_TEXT_BYTES = 262_144;
export const MAX_DISCORD_MAX_ATTACHMENT_TEXT_BYTES = 1_048_576;
export const DEFAULT_DISCORD_DESKTOP_CACHE_PATH = defaultDiscordDesktopCachePath();
export const DEFAULT_GITHUB_RESOURCE_TYPES = ["issues", "pulls", "discussions", "docs"] as const;
export const DEFAULT_GITHUB_RESOURCE_TYPES_NO_TOKEN = ["issues", "pulls", "docs"] as const;
export const DEFAULT_GITHUB_DOC_PATHS = ["README.md", "CHANGELOG.md"] as const;
export const DEFAULT_GITHUB_MAX_ITEMS_PER_REPO = 500;
export const MAX_GITHUB_MAX_ITEMS_PER_REPO = 10_000;
const VALID_GITHUB_RESOURCE_TYPES = new Set<string>(DEFAULT_GITHUB_RESOURCE_TYPES);
export const DEFAULT_NOTION_MAX_PAGES = 500;
export const MAX_NOTION_MAX_PAGES = 10_000;

export function getAgentsDir(): string {
	return resolveWorkspacePath().path;
}

export function getSourcesConfigPath(agentsDir = getAgentsDir()): string {
	return `${agentsDir.replace(/\/$/, "")}/sources.json`;
}

export function loadSourcesConfig(agentsDir = getAgentsDir()): SignetSourcesConfig {
	return loadSourcesConfigForWrite(agentsDir);
}

export function saveSourcesConfig(config: SignetSourcesConfig, agentsDir = getAgentsDir()): void {
	const path = getSourcesConfigPath(agentsDir);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

function loadSourcesConfigForWrite(agentsDir = getAgentsDir()): SignetSourcesConfig {
	const path = getSourcesConfigPath(agentsDir);
	if (!existsSync(path)) return emptyConfig();
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`Sources config is not readable JSON; refusing to overwrite ${path}: ${detail}`);
	}
	if (!isRecord(parsed) || parsed.version !== SOURCES_CONFIG_VERSION || !Array.isArray(parsed.sources)) {
		throw new Error(`Sources config is invalid; refusing to overwrite ${path}`);
	}
	if (!parsed.sources.every(isSourceEntry)) {
		throw new Error(`Sources config contains invalid source entries; refusing to overwrite ${path}`);
	}
	return { version: SOURCES_CONFIG_VERSION, sources: parsed.sources.map(normalizeSourceEntry) };
}

function loadSourcesConfigForAdd(agentsDir: string): SignetSourcesConfig {
	const config = loadSourcesConfigForWrite(agentsDir);
	const removals = attempt(() => loadSourceRemovals(agentsDir)) ?? [];
	const sources = config.sources.filter(
		(source) =>
			!removals.some((entry) => entry.source.id === source.id && entry.source.generation === source.generation),
	);
	return { ...config, sources };
}

function newSourceGeneration(): string {
	return randomUUID();
}

function normalizeSourceEntry(source: SignetSourceEntry): SignetSourceEntry {
	return source.generation
		? source
		: { ...source, generation: `legacy:${source.id}:${source.createdAt}:${source.updatedAt}` };
}

export function addObsidianSource(input: AddObsidianSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	return withSourcesConfigLock(agentsDir, () => addObsidianSourceUnlocked(input, agentsDir));
}

export function addWebSource(input: AddWebSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	return withSourcesConfigLock(agentsDir, () => addWebSourceUnlocked(input, agentsDir));
}

export function addDiscordSource(input: AddDiscordSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	return withSourcesConfigLock(agentsDir, () => addDiscordSourceUnlocked(input, agentsDir));
}

export function addGitHubSource(input: AddGitHubSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	return withSourcesConfigLock(agentsDir, () => addGitHubSourceUnlocked(input, agentsDir));
}

export function addNotionSource(input: AddNotionSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	return withSourcesConfigLock(agentsDir, () => addNotionSourceUnlocked(input, agentsDir));
}

export function notionSourceId(tokenRef: string): string {
	return `notion:${createHash("sha256").update(tokenRef.trim()).digest("hex").slice(0, 16)}`;
}

function addWebSourceUnlocked(input: AddWebSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	try {
		const url = normalizePublicWebUrl(input.url);
		if (!url) return { ok: false, error: "Web page URL must be a public http(s) URL" };
		const now = input.now ?? new Date().toISOString();
		const config = loadSourcesConfigForAdd(agentsDir);
		const sourceId = `web:${createHash("sha256").update(url).digest("hex").slice(0, 16)}`;
		const existing = config.sources.find((source) => source.id === sourceId);
		const source: SignetSourceEntry = {
			...sourceWriteIdentity(input, existing),
			id: sourceId,
			generation: existing?.generation ?? newSourceGeneration(),
			kind: "web",
			name: cleanName(input.name) ?? existing?.name ?? new URL(url).hostname,
			root: url,
			enabled: true,
			mode: "read-only",
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			providerSettings: { url },
		};
		saveSourcesConfig(
			{
				version: SOURCES_CONFIG_VERSION,
				sources: existing
					? config.sources.map((entry) => (entry.id === existing.id ? source : entry))
					: [...config.sources, source],
			},
			agentsDir,
		);
		return { ok: true, source, created: !existing };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

export function addImportedSource(input: AddImportedSourceInput, agentsDir = getAgentsDir()): AddImportedSourceResult {
	return withSourcesConfigLock(agentsDir, () => {
		const fileName = input.fileName.trim();
		const contentHash = input.contentHash.trim().toLowerCase();
		const format = input.format.trim().toLowerCase();
		const agentId = input.agentId?.trim() || undefined;
		if (!fileName) return { ok: false, error: "Imported file name is required" };
		if (!/^[a-f0-9]{64}$/.test(contentHash)) return { ok: false, error: "Imported content hash is invalid" };
		if (!format) return { ok: false, error: "Imported file format is required" };

		const now = input.now ?? new Date().toISOString();
		const config = loadSourcesConfigForAdd(agentsDir);
		const mode = input.duplicateMode ?? "skip";
		const adopt = (existing: SignetSourceEntry): SignetSourceEntry => {
			const identity = sourceWriteIdentity(input, existing);
			const registryChanged = input.contentRegistry === true && existing.providerSettings?.contentRegistry !== true;
			if ((existing.writeIdentity || !identity.writeIdentity) && !registryChanged) return existing;
			const adopted = {
				...existing,
				...identity,
				...(registryChanged ? { providerSettings: { ...existing.providerSettings, contentRegistry: true } } : {}),
				updatedAt: now,
			};
			saveSourcesConfig(
				{ ...config, sources: config.sources.map((entry) => (entry.id === existing.id ? adopted : entry)) },
				agentsDir,
			);
			return adopted;
		};
		const replay =
			input.importKey === undefined
				? undefined
				: config.sources.find(
						(source) =>
							source.kind === "import" &&
							source.providerSettings?.agentId === agentId &&
							source.providerSettings?.importKey === input.importKey,
					);
		if (replay) {
			if (replay.providerSettings?.contentHash !== contentHash)
				return { ok: false, error: "Import identity content mismatch" };
			return { ok: true, source: adopt(replay), created: false, duplicate: true };
		}
		const duplicate = config.sources.find(
			(source) =>
				source.kind === "import" &&
				source.providerSettings?.contentHash === contentHash &&
				(input.duplicateSourceId === undefined
					? source.providerSettings?.classificationKey === input.classificationKey
					: source.id === input.duplicateSourceId) &&
				(agentId === undefined || source.providerSettings?.agentId === agentId),
		);
		if (duplicate && mode === "skip") {
			return { ok: true, source: adopt(duplicate), created: false, duplicate: true };
		}

		const sourceId = duplicate && mode === "replace" ? duplicate.id : input.sourceId?.trim() || `imp_${randomUUID()}`;
		const source: SignetSourceEntry = {
			...sourceWriteIdentity(input, duplicate && mode === "replace" ? duplicate : undefined),
			id: sourceId,
			generation: newSourceGeneration(),
			kind: "import",
			name: basename(fileName),
			root: basename(fileName),
			enabled: true,
			mode: "read-only",
			createdAt: duplicate?.createdAt ?? now,
			updatedAt: now,
			providerSettings: {
				fileName: basename(fileName),
				contentHash,
				format,
				...(input.classificationKey === undefined ? {} : { classificationKey: input.classificationKey }),
				...(input.contentRegistry ? { contentRegistry: true } : {}),
				...(input.importKey === undefined ? {} : { importKey: input.importKey }),
				...(agentId === undefined ? {} : { agentId }),
			},
		};
		const sources =
			duplicate && mode === "replace"
				? config.sources.map((entry) => (entry.id === duplicate.id ? source : entry))
				: [...config.sources, source];
		saveSourcesConfig({ version: SOURCES_CONFIG_VERSION, sources }, agentsDir);
		return { ok: true, source, created: !duplicate || mode === "reimport", duplicate: Boolean(duplicate) };
	});
}

function addDiscordSourceUnlocked(input: AddDiscordSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	try {
		return addDiscordSourceChecked(input, agentsDir);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

function addDiscordSourceChecked(input: AddDiscordSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	const settings = buildDiscordSettings(input);
	if ("error" in settings) return { ok: false, error: settings.error };

	const now = input.now ?? new Date().toISOString();
	const cfg = loadSourcesConfigForAdd(agentsDir);
	const root =
		settings.syncMode === "desktop-cache"
			? (settings.desktopCachePath ?? DEFAULT_DISCORD_DESKTOP_CACHE_PATH)
			: `discord://guilds/${settings.guildIds.slice().sort().join(",")}`;
	const sourceId =
		settings.syncMode === "desktop-cache"
			? `discord-cache:${createHash("sha256").update(root).digest("hex").slice(0, 16)}`
			: `discord:${createHash("sha256").update(settings.guildIds.slice().sort().join(",")).digest("hex").slice(0, 16)}`;
	const existing = cfg.sources.find((source) => source.id === sourceId);
	if (existing) {
		const updated: SignetSourceEntry = {
			...sourceWriteIdentity(input, existing),
			...existing,
			name: cleanName(input.name) ?? existing.name,
			root,
			enabled: true,
			providerSettings: discordSettingsProviderSettings(settings),
			generation: newSourceGeneration(),
			updatedAt: now,
		};
		saveSourcesConfig(
			{
				version: SOURCES_CONFIG_VERSION,
				sources: cfg.sources.map((source) => (source.id === existing.id ? updated : source)),
			},
			agentsDir,
		);
		return { ok: true, source: updated, created: false };
	}

	const source: SignetSourceEntry = {
		...sourceWriteIdentity(input, existing),
		id: sourceId,
		generation: newSourceGeneration(),
		kind: "discord",
		name: cleanName(input.name) ?? "Discord Source",
		root,
		enabled: true,
		mode: "read-only",
		createdAt: now,
		updatedAt: now,
		providerSettings: discordSettingsProviderSettings(settings),
	};
	saveSourcesConfig({ version: SOURCES_CONFIG_VERSION, sources: [...cfg.sources, source] }, agentsDir);
	return { ok: true, source, created: true };
}

function addGitHubSourceUnlocked(input: AddGitHubSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	try {
		return addGitHubSourceChecked(input, agentsDir);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

function addGitHubSourceChecked(input: AddGitHubSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	const settings = buildGitHubSettings(input);
	if ("error" in settings) return { ok: false, error: settings.error };

	const now = input.now ?? new Date().toISOString();
	const cfg = loadSourcesConfigForAdd(agentsDir);
	const settingsKey = settings.repos.slice().sort().join(",");
	const sourceId = `github:${createHash("sha256").update(settingsKey).digest("hex").slice(0, 16)}`;
	const root = `github://repos/${settings.repos.slice().sort().join(",")}`;
	const existing = cfg.sources.find((source) => source.id === sourceId);
	if (existing) {
		const existingSettings = parseGitHubSettings(existing.providerSettings);
		const updatedSettings = buildGitHubSettings(input, existingSettings);
		if ("error" in updatedSettings) return { ok: false, error: updatedSettings.error };
		const updated: SignetSourceEntry = {
			...sourceWriteIdentity(input, existing),
			...existing,
			name: cleanName(input.name) ?? existing.name,
			root,
			enabled: true,
			providerSettings: githubSettingsProviderSettings(updatedSettings),
			generation: newSourceGeneration(),
			updatedAt: now,
		};
		saveSourcesConfig(
			{
				version: SOURCES_CONFIG_VERSION,
				sources: cfg.sources.map((source) => (source.id === existing.id ? updated : source)),
			},
			agentsDir,
		);
		return { ok: true, source: updated, created: false };
	}

	const source: SignetSourceEntry = {
		...sourceWriteIdentity(input, existing),
		id: sourceId,
		generation: newSourceGeneration(),
		kind: "github",
		name: cleanName(input.name) ?? settings.repos[0] ?? "GitHub Source",
		root,
		enabled: true,
		mode: "read-only",
		createdAt: now,
		updatedAt: now,
		providerSettings: githubSettingsProviderSettings(settings),
	};
	saveSourcesConfig({ version: SOURCES_CONFIG_VERSION, sources: [...cfg.sources, source] }, agentsDir);
	return { ok: true, source, created: true };
}

function addNotionSourceUnlocked(input: AddNotionSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	try {
		return addNotionSourceChecked(input, agentsDir);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

function addNotionSourceChecked(input: AddNotionSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	const now = input.now ?? new Date().toISOString();
	const cfg = loadSourcesConfigForAdd(agentsDir);
	const tokenRef = typeof input.tokenRef === "string" ? input.tokenRef.trim() : "";
	const sourceId = notionSourceId(tokenRef);
	const existing = cfg.sources.find((source) => source.id === sourceId);
	const settings = buildNotionSettings(input, existing ? parseNotionSettings(existing.providerSettings) : undefined);
	if ("error" in settings) return { ok: false, error: settings.error };
	const root = `notion://integrations/${settings.tokenRef}`;
	if (existing) {
		const updated: SignetSourceEntry = {
			...sourceWriteIdentity(input, existing),
			...existing,
			name: cleanName(input.name) ?? existing.name,
			root,
			enabled: true,
			providerSettings: notionSettingsProviderSettings(settings),
			generation: newSourceGeneration(),
			updatedAt: now,
		};
		saveSourcesConfig(
			{
				version: SOURCES_CONFIG_VERSION,
				sources: cfg.sources.map((source) => (source.id === existing.id ? updated : source)),
			},
			agentsDir,
		);
		return { ok: true, source: updated, created: false };
	}

	const source: SignetSourceEntry = {
		...sourceWriteIdentity(input, existing),
		id: sourceId,
		generation: newSourceGeneration(),
		kind: "notion",
		name: cleanName(input.name) ?? "Notion",
		root,
		enabled: true,
		mode: "read-only",
		createdAt: now,
		updatedAt: now,
		providerSettings: notionSettingsProviderSettings(settings),
	};
	saveSourcesConfig({ version: SOURCES_CONFIG_VERSION, sources: [...cfg.sources, source] }, agentsDir);
	return { ok: true, source, created: true };
}

export function parseNotionSettings(raw?: SignetSourceProviderSettings): NotionSourceSettings {
	const tokenRef = typeof raw?.tokenRef === "string" ? raw.tokenRef.trim() : "";
	if (!tokenRef) throw new Error("Notion source has no tokenRef");
	return {
		tokenRef,
		maxPages: cleanPositiveInteger(raw?.maxPages, MAX_NOTION_MAX_PAGES) ?? DEFAULT_NOTION_MAX_PAGES,
	};
}

export function parseDiscordSettings(raw?: SignetSourceProviderSettings): DiscordSourceSettings {
	const guildIds = Array.isArray(raw?.guildIds) ? cleanDiscordIds(raw.guildIds) : [];
	const tokenRef = typeof raw?.tokenRef === "string" ? raw.tokenRef.trim() : "";
	const desktopCachePath = typeof raw?.desktopCachePath === "string" ? cleanLocalPath(raw.desktopCachePath) : undefined;
	const channelFilter = Array.isArray(raw?.channelFilter) ? cleanDiscordChannelFilter(raw.channelFilter) : undefined;
	const maxMessagesPerChannel =
		cleanPositiveInteger(raw?.maxMessagesPerChannel, MAX_DISCORD_MAX_MESSAGES_PER_CHANNEL) ??
		DEFAULT_DISCORD_MAX_MESSAGES_PER_CHANNEL;
	const since = typeof raw?.since === "string" ? cleanIsoDate(raw.since) : undefined;
	return {
		guildIds,
		tokenRef,
		...(desktopCachePath ? { desktopCachePath } : {}),
		desktopCacheFullScan: raw?.desktopCacheFullScan === true,
		...(channelFilter ? { channelFilter } : {}),
		maxMessagesPerChannel,
		includeThreads: raw?.includeThreads !== false,
		includeArchivedThreads: raw?.includeArchivedThreads !== false,
		includePrivateArchivedThreads: raw?.includePrivateArchivedThreads === true,
		includeMembers: raw?.includeMembers !== false,
		includeAttachments: raw?.includeAttachments !== false,
		includeAttachmentText: raw?.includeAttachmentText === true,
		maxAttachmentTextBytes:
			cleanPositiveInteger(raw?.maxAttachmentTextBytes, MAX_DISCORD_MAX_ATTACHMENT_TEXT_BYTES) ??
			DEFAULT_DISCORD_MAX_ATTACHMENT_TEXT_BYTES,
		includeEmbeds: raw?.includeEmbeds !== false,
		includePolls: raw?.includePolls !== false,
		includeThreadMembers: raw?.includeThreadMembers !== false,
		...(since ? { since } : {}),
		syncMode: isDiscordSyncMode(raw?.syncMode) ? raw.syncMode : "rest",
	};
}

export function parseGitHubSettings(raw?: SignetSourceProviderSettings): GitHubSourceSettings {
	const repos = Array.isArray(raw?.repos) ? cleanGitHubRepos(raw.repos) : [];
	const tokenRef = typeof raw?.tokenRef === "string" ? raw.tokenRef.trim() || undefined : undefined;
	const resourceTypes =
		Array.isArray(raw?.resourceTypes) && raw.resourceTypes.every((type) => typeof type === "string")
			? raw.resourceTypes.filter((type): type is GitHubSourceResourceType => isGitHubResourceType(type))
			: tokenRef
				? [...DEFAULT_GITHUB_RESOURCE_TYPES]
				: [...DEFAULT_GITHUB_RESOURCE_TYPES_NO_TOKEN];
	const labels = Array.isArray(raw?.labels) ? cleanStringArray(raw.labels) : undefined;
	const docPaths = Array.isArray(raw?.docPaths)
		? cleanStringArray(raw.docPaths).filter(isSafeGitHubDocPath)
		: [...DEFAULT_GITHUB_DOC_PATHS];
	return {
		repos,
		...(tokenRef ? { tokenRef } : {}),
		resourceTypes: resourceTypes.length > 0 ? resourceTypes : [...DEFAULT_GITHUB_RESOURCE_TYPES_NO_TOKEN],
		state: isGitHubState(raw?.state) ? raw.state : "all",
		includeComments: raw?.includeComments !== false,
		...(labels && labels.length > 0 ? { labels } : {}),
		docPaths: docPaths.length > 0 ? docPaths : [...DEFAULT_GITHUB_DOC_PATHS],
		maxItemsPerRepo:
			cleanPositiveInteger(raw?.maxItemsPerRepo, MAX_GITHUB_MAX_ITEMS_PER_REPO) ?? DEFAULT_GITHUB_MAX_ITEMS_PER_REPO,
	};
}

export function parseWebSettings(raw?: SignetSourceProviderSettings): WebSourceSettings {
	const value = raw?.url;
	if (typeof value !== "string") throw new Error("Web source has no URL");
	const url = normalizePublicWebUrl(value);
	if (!url) throw new Error("Web source URL must be a public http(s) URL");
	return { url };
}

function buildDiscordSettings(input: AddDiscordSourceInput): DiscordSourceSettings | { readonly error: string } {
	if (input.syncMode && !isDiscordSyncMode(input.syncMode))
		return { error: `Unsupported Discord sync mode: ${input.syncMode}` };
	const syncMode = input.syncMode ?? "rest";
	const guildIds = cleanDiscordIds(input.guildIds ?? []);
	if (syncMode !== "desktop-cache" && guildIds.length === 0)
		return { error: "At least one Discord guild ID is required" };
	for (const guildId of guildIds) {
		if (!isDiscordSnowflake(guildId)) return { error: `Invalid Discord guild ID: ${guildId}` };
	}
	const tokenRef = input.tokenRef?.trim() ?? "";
	if (syncMode !== "desktop-cache" && !tokenRef) return { error: "Discord tokenRef is required" };
	if (looksLikeRawDiscordToken(tokenRef))
		return { error: "Discord tokenRef must be a secret reference, not a raw token" };
	const desktopCachePath = cleanLocalPath(input.desktopCachePath) ?? DEFAULT_DISCORD_DESKTOP_CACHE_PATH;
	if (syncMode === "desktop-cache" && !looksLikeDiscordDesktopCacheRoot(desktopCachePath)) {
		return { error: "Discord desktopCachePath must point at a Discord Desktop data directory" };
	}
	const channelFilter = cleanDiscordChannelFilter(input.channelFilter ?? []);
	const maxMessagesPerChannel =
		cleanPositiveInteger(input.maxMessagesPerChannel, MAX_DISCORD_MAX_MESSAGES_PER_CHANNEL) ??
		DEFAULT_DISCORD_MAX_MESSAGES_PER_CHANNEL;
	if (input.maxMessagesPerChannel !== undefined && maxMessagesPerChannel !== input.maxMessagesPerChannel) {
		return {
			error: `Discord maxMessagesPerChannel must be an integer between 1 and ${MAX_DISCORD_MAX_MESSAGES_PER_CHANNEL}`,
		};
	}
	const maxAttachmentTextBytes =
		cleanPositiveInteger(input.maxAttachmentTextBytes, MAX_DISCORD_MAX_ATTACHMENT_TEXT_BYTES) ??
		DEFAULT_DISCORD_MAX_ATTACHMENT_TEXT_BYTES;
	if (input.maxAttachmentTextBytes !== undefined && maxAttachmentTextBytes !== input.maxAttachmentTextBytes) {
		return {
			error: `Discord maxAttachmentTextBytes must be an integer between 1 and ${MAX_DISCORD_MAX_ATTACHMENT_TEXT_BYTES}`,
		};
	}
	if (input.includeAttachmentText === true && input.includeAttachments === false)
		return { error: "Discord includeAttachmentText requires includeAttachments" };
	const since = cleanIsoDate(input.since);
	if (input.since !== undefined && since === undefined) return { error: "Discord since must be a valid ISO date" };

	return {
		guildIds,
		tokenRef,
		...(syncMode === "desktop-cache" ? { desktopCachePath } : {}),
		desktopCacheFullScan: input.desktopCacheFullScan === true,
		...(channelFilter.length > 0 ? { channelFilter } : {}),
		maxMessagesPerChannel,
		includeThreads: input.includeThreads ?? true,
		includeArchivedThreads: input.includeArchivedThreads ?? true,
		includePrivateArchivedThreads: input.includePrivateArchivedThreads ?? false,
		includeMembers: input.includeMembers ?? true,
		includeAttachments: input.includeAttachments ?? true,
		includeAttachmentText: input.includeAttachmentText ?? false,
		maxAttachmentTextBytes,
		includeEmbeds: input.includeEmbeds ?? true,
		includePolls: input.includePolls ?? true,
		includeThreadMembers: input.includeThreadMembers ?? true,
		...(since ? { since } : {}),
		syncMode,
	};
}

function buildGitHubSettings(
	input: AddGitHubSourceInput,
	existing?: GitHubSourceSettings,
): GitHubSourceSettings | { readonly error: string } {
	const repos = input.repos !== undefined ? cleanGitHubRepos(input.repos) : (existing?.repos ?? []);
	if (repos.length === 0) return { error: "At least one GitHub repo pattern is required" };
	for (const repo of repos) {
		if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_*.-]+$/.test(repo)) {
			return { error: `Invalid GitHub repo pattern: ${repo}. Expected owner/repo or owner/*` };
		}
	}
	const tokenRef = input.tokenRef !== undefined ? input.tokenRef.trim() || undefined : existing?.tokenRef;
	if (tokenRef && looksLikeRawGitHubToken(tokenRef)) {
		return { error: "GitHub tokenRef must be a secret reference, not a raw token" };
	}
	const resourceTypes = input.resourceTypes
		? [...input.resourceTypes]
		: existing?.resourceTypes?.length
			? [...existing.resourceTypes]
			: tokenRef
				? [...DEFAULT_GITHUB_RESOURCE_TYPES]
				: [...DEFAULT_GITHUB_RESOURCE_TYPES_NO_TOKEN];
	if (resourceTypes.length === 0) return { error: "GitHub resourceTypes must include at least one resource type" };
	const invalidTypes = resourceTypes.filter((type) => !isGitHubResourceType(type));
	if (invalidTypes.length > 0) {
		return {
			error: `Invalid GitHub resource types: ${invalidTypes.join(", ")}. Must be one of: ${[...DEFAULT_GITHUB_RESOURCE_TYPES].join(", ")}`,
		};
	}
	if (!tokenRef && resourceTypes.includes("discussions")) {
		return { error: "GitHub discussions require tokenRef because they use the GitHub GraphQL API" };
	}
	if (input.state !== undefined && !isGitHubState(input.state)) {
		return { error: "GitHub state must be one of: open, closed, all" };
	}
	if (input.includeComments !== undefined && typeof input.includeComments !== "boolean") {
		return { error: "GitHub includeComments must be a boolean" };
	}
	if (input.labels !== undefined && !isStringArray(input.labels)) {
		return { error: "GitHub labels must be an array of strings" };
	}
	if (input.docPaths !== undefined) {
		if (!isStringArray(input.docPaths)) return { error: "GitHub docPaths must be an array of strings" };
		const invalid = cleanStringArray(input.docPaths).filter((path) => !isSafeGitHubDocPath(path));
		if (invalid.length > 0) return { error: `Invalid GitHub docPaths: ${invalid.join(", ")}` };
	}
	if (input.maxItemsPerRepo !== undefined) {
		const maxItemsPerRepo = cleanPositiveInteger(input.maxItemsPerRepo, MAX_GITHUB_MAX_ITEMS_PER_REPO);
		if (maxItemsPerRepo !== input.maxItemsPerRepo) {
			return {
				error: `GitHub maxItemsPerRepo must be an integer between 1 and ${MAX_GITHUB_MAX_ITEMS_PER_REPO}`,
			};
		}
	}
	const labels = input.labels !== undefined ? cleanStringArray(input.labels) : existing?.labels;
	const docPaths =
		input.docPaths !== undefined
			? cleanStringArray(input.docPaths)
			: (existing?.docPaths ?? [...DEFAULT_GITHUB_DOC_PATHS]);
	return {
		repos,
		...(tokenRef ? { tokenRef } : {}),
		resourceTypes,
		state: input.state ?? existing?.state ?? "all",
		includeComments: input.includeComments ?? existing?.includeComments ?? true,
		...(labels && labels.length > 0 ? { labels } : {}),
		docPaths,
		maxItemsPerRepo: input.maxItemsPerRepo ?? existing?.maxItemsPerRepo ?? DEFAULT_GITHUB_MAX_ITEMS_PER_REPO,
	};
}

function buildNotionSettings(
	input: AddNotionSourceInput,
	existing?: NotionSourceSettings,
): NotionSourceSettings | { readonly error: string } {
	const tokenRef = typeof input.tokenRef === "string" ? input.tokenRef.trim() : "";
	if (!tokenRef) return { error: "Notion tokenRef is required" };
	if (looksLikeRawNotionToken(tokenRef))
		return { error: "Notion tokenRef must be a secret reference, not a raw token" };
	if (input.maxPages !== undefined && cleanPositiveInteger(input.maxPages, MAX_NOTION_MAX_PAGES) !== input.maxPages) {
		return { error: `Notion maxPages must be an integer between 1 and ${MAX_NOTION_MAX_PAGES}` };
	}
	return { tokenRef, maxPages: input.maxPages ?? existing?.maxPages ?? DEFAULT_NOTION_MAX_PAGES };
}

function notionSettingsProviderSettings(settings: NotionSourceSettings): SignetSourceProviderSettings {
	return { tokenRef: settings.tokenRef, maxPages: settings.maxPages };
}

function discordSettingsProviderSettings(settings: DiscordSourceSettings): SignetSourceProviderSettings {
	return {
		guildIds: settings.guildIds,
		tokenRef: settings.tokenRef,
		...(settings.desktopCachePath ? { desktopCachePath: settings.desktopCachePath } : {}),
		...(settings.syncMode === "desktop-cache" || settings.desktopCacheFullScan
			? { desktopCacheFullScan: settings.desktopCacheFullScan }
			: {}),
		...(settings.channelFilter ? { channelFilter: settings.channelFilter } : {}),
		maxMessagesPerChannel: settings.maxMessagesPerChannel,
		includeThreads: settings.includeThreads,
		includeArchivedThreads: settings.includeArchivedThreads,
		includePrivateArchivedThreads: settings.includePrivateArchivedThreads,
		includeMembers: settings.includeMembers,
		includeAttachments: settings.includeAttachments,
		includeAttachmentText: settings.includeAttachmentText,
		maxAttachmentTextBytes: settings.maxAttachmentTextBytes,
		includeEmbeds: settings.includeEmbeds,
		includePolls: settings.includePolls,
		includeThreadMembers: settings.includeThreadMembers,
		...(settings.since ? { since: settings.since } : {}),
		syncMode: settings.syncMode,
	};
}

function githubSettingsProviderSettings(settings: GitHubSourceSettings): SignetSourceProviderSettings {
	return {
		repos: settings.repos,
		...(settings.tokenRef ? { tokenRef: settings.tokenRef } : {}),
		resourceTypes: settings.resourceTypes,
		state: settings.state,
		includeComments: settings.includeComments,
		...(settings.labels ? { labels: settings.labels } : {}),
		docPaths: settings.docPaths,
		maxItemsPerRepo: settings.maxItemsPerRepo,
	};
}

function addObsidianSourceUnlocked(input: AddObsidianSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	try {
		return addObsidianSourceChecked(input, agentsDir);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

function addObsidianSourceChecked(input: AddObsidianSourceInput, agentsDir = getAgentsDir()): AddSourceResult {
	const trimmedRoot = input.root.trim();
	if (!trimmedRoot) return { ok: false, error: "Obsidian vault path is required" };
	const root = resolve(trimmedRoot);
	if (!existsSync(root)) return { ok: false, error: `Obsidian vault path does not exist: ${root}` };
	try {
		if (!statSync(root).isDirectory()) return { ok: false, error: `Obsidian vault path must be a directory: ${root}` };
	} catch {
		return { ok: false, error: `Obsidian vault path is not accessible: ${root}` };
	}

	const now = input.now ?? new Date().toISOString();
	const cfg = loadSourcesConfigForAdd(agentsDir);
	const existing = cfg.sources.find((source) => source.kind === "obsidian" && source.root === root);
	const identity = sourceWriteIdentity(input, existing);
	if (existing) {
		const updated = {
			...existing,
			...identity,
			name: cleanName(input.name) ?? existing.name,
			excludeGlobs: input.excludeGlobs
				? mergeDefaultObsidianExcludeGlobs(input.excludeGlobs)
				: (existing.excludeGlobs ?? [...DEFAULT_OBSIDIAN_EXCLUDE_GLOBS]),
			enabled: true,
			updatedAt: now,
		};
		saveSourcesConfig(
			{
				version: SOURCES_CONFIG_VERSION,
				sources: cfg.sources.map((source) => (source.id === existing.id ? updated : source)),
			},
			agentsDir,
		);
		return { ok: true, source: updated, created: false };
	}

	const source: SignetSourceEntry = {
		...sourceWriteIdentity(input, existing),
		id: `obsidian:${createHash("sha256").update(root).digest("hex").slice(0, 16)}`,
		generation: newSourceGeneration(),
		kind: "obsidian",
		name: cleanName(input.name) ?? "Obsidian Vault",
		root,
		enabled: true,
		mode: "read-only",
		createdAt: now,
		updatedAt: now,
		excludeGlobs: mergeDefaultObsidianExcludeGlobs(input.excludeGlobs),
	};
	saveSourcesConfig({ version: SOURCES_CONFIG_VERSION, sources: [...cfg.sources, source] }, agentsDir);
	return { ok: true, source, created: true };
}

export function markSourceIndexed(
	sourceId: string,
	indexedAt = new Date().toISOString(),
	agentsDir = getAgentsDir(),
): void {
	withSourcesConfigLock(agentsDir, () => markSourceIndexedUnlocked(sourceId, indexedAt, agentsDir));
}

function markSourceIndexedUnlocked(
	sourceId: string,
	indexedAt = new Date().toISOString(),
	agentsDir = getAgentsDir(),
): void {
	const cfg = loadSourcesConfigForWrite(agentsDir);
	saveSourcesConfig(
		{
			version: SOURCES_CONFIG_VERSION,
			sources: cfg.sources.map((source) =>
				source.id === sourceId ? { ...source, lastIndexedAt: indexedAt, updatedAt: indexedAt } : source,
			),
		},
		agentsDir,
	);
}

export function removeSource(sourceId: string, agentsDir = getAgentsDir()): RemoveSourceResult {
	return withSourcesConfigLock(agentsDir, () => removeSourceUnlocked(sourceId, agentsDir));
}
export function removeSourceIfGeneration(
	sourceId: string,
	generation: string | undefined,
	agentsDir = getAgentsDir(),
	options: { readonly wait?: boolean } = {},
): RemoveSourceIfGenerationResult {
	const remove = (): RemoveSourceIfGenerationResult => {
		try {
			const id = sourceId.trim();
			if (!id) return { ok: false, error: "Source id is required" };
			const cfg = loadSourcesConfigForWrite(agentsDir);
			const source = cfg.sources.find((entry) => entry.id === id);
			if (!source || source.generation !== generation) return { ok: true, removed: false, source };
			saveSourcesConfig(
				{ version: SOURCES_CONFIG_VERSION, sources: cfg.sources.filter((entry) => entry !== source) },
				agentsDir,
			);
			return { ok: true, removed: true, source };
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			return { ok: false, error: detail };
		}
	};
	return withSourcesConfigLock(agentsDir, remove, options.wait === false ? 1 : undefined);
}

export function getSourceRemovalsPath(agentsDir = getAgentsDir()): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "source-deletion-tombstones.json");
}

export function loadSourceRemovals(agentsDir = getAgentsDir()): readonly SourceRemovalMarker[] {
	const path = getSourceRemovalsPath(agentsDir);
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (Array.isArray(parsed) && parsed.every(isSourceRemovalMarker)) return parsed;
		throw new Error("not a list of source removals");
	} catch (error) {
		if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return [];
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Source removal markers cannot be read; repair or restore ${path}: ${detail}`);
	}
}

function isSourceRemovalMarker(value: unknown): value is SourceRemovalMarker {
	if (!isRecord(value) || !isRecord(value.source)) return false;
	return [value.id, value.agentId, value.deletedAt, value.source.id, value.source.kind].every(
		(field) => typeof field === "string",
	);
}

function removeSourceUnlocked(sourceId: string, agentsDir = getAgentsDir()): RemoveSourceResult {
	try {
		return removeSourceChecked(sourceId, agentsDir);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: detail };
	}
}

function removeSourceChecked(sourceId: string, agentsDir = getAgentsDir()): RemoveSourceResult {
	const id = sourceId.trim();
	if (!id) return { ok: false, error: "Source id is required" };
	const cfg = loadSourcesConfigForWrite(agentsDir);
	const source = cfg.sources.find((entry) => entry.id === id);
	if (!source) return { ok: false, error: `Source not found: ${id}` };
	saveSourcesConfig(
		{
			version: SOURCES_CONFIG_VERSION,
			sources: cfg.sources.filter((entry) => entry.id !== id),
		},
		agentsDir,
	);
	return { ok: true, source };
}

function emptyConfig(): SignetSourcesConfig {
	return { version: SOURCES_CONFIG_VERSION, sources: [] };
}

function withSourcesConfigLock<T>(agentsDir: string, fn: () => T, attempts = 500): T {
	const configPath = getSourcesConfigPath(agentsDir);
	mkdirSync(dirname(configPath), { recursive: true });
	const lockDir = `${configPath}.lock`;
	let locked = false;
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			mkdirSync(lockDir);
			locked = true;
			break;
		} catch (err) {
			if (!isFileExistsError(err)) throw err;
			if (attempt + 1 < attempts) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	if (!locked) throw new Error(`Timed out waiting for Sources config lock: ${lockDir}`);
	try {
		return fn();
	} finally {
		rmSync(lockDir, { recursive: true, force: true });
	}
}

function isFileExistsError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "EEXIST";
}

function cleanName(value: string | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : null;
}
export function normalizePublicWebUrl(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 2048) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password || !parsed.hostname) return null;
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "local" ||
		host === "broadcasthost" ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.endsWith(".home.arpa") ||
		host.endsWith(".test") ||
		host.endsWith(".invalid") ||
		host === "metadata.google.internal" ||
		host === "metadata.google.com" ||
		isUnsafeWebIp(host)
	)
		return null;
	parsed.hostname = host;
	parsed.hash = "";
	return parsed.toString();
}

const NON_GLOBAL_IPV4_RANGES: readonly (readonly [number, number])[] = [
	[0x00000000, 0x00ffffff],
	[0x0a000000, 0x0affffff],
	[0x64400000, 0x647fffff],
	[0x7f000000, 0x7fffffff],
	[0xa9fe0000, 0xa9feffff],
	[0xac100000, 0xac1fffff],
	[0xc0000000, 0xc00000ff],
	[0xc0000200, 0xc00002ff],
	[0xc01fc400, 0xc01fc4ff],
	[0xc034c100, 0xc034c1ff],
	[0xc0586300, 0xc05863ff],
	[0xc0a80000, 0xc0a8ffff],
	[0xc0af3000, 0xc0af30ff],
	[0xc6120000, 0xc613ffff],
	[0xc6336400, 0xc63364ff],
	[0xcb007100, 0xcb0071ff],
	[0xe0000000, 0xffffffff],
];

const NON_GLOBAL_IPV6_RANGES: readonly (readonly [string, number])[] = [
	["::", 96],
	["::ffff:0:0", 96],
	["100::", 64],
	["100:0:0:1::", 64],
	["2001::", 23],
	["2001:0::", 32],
	["2001:1::", 32],
	["2001:2::", 48],
	["2001:3::", 32],
	["2001:4:112::", 48],
	["2001:8::", 32],
	["2001:10::", 28],
	["2001:20::", 28],
	["2001:30::", 28],
	["2001:db8::", 32],
	["3fff::", 20],
	["64:ff9b::", 96],
	["64:ff9b:1::", 48],
	["2620:4f:8000::", 48],
	["fc00::", 7],
	["fe80::", 10],
	["fec0::", 10],
	["ff00::", 8],
];

function isUnsafeWebIp(host: string): boolean {
	if (/^[0-9.]+$/.test(host)) {
		const address = parseIpv4Address(host);
		return address === null || isNonGlobalIpv4(address);
	}
	if (host.includes(":")) {
		const address = parseIpv6Address(host);
		return address === null || isNonGlobalIpv6(address);
	}
	return false;
}

function parseIpv4Address(host: string): number | null {
	const octets = host.split(".");
	if (octets.length !== 4) return null;
	let address = 0;
	for (const octet of octets) {
		if (!/^\d{1,3}$/.test(octet)) return null;
		const value = Number(octet);
		if (value > 255) return null;
		address = address * 256 + value;
	}
	return address;
}

function isNonGlobalIpv4(address: number): boolean {
	return NON_GLOBAL_IPV4_RANGES.some(([start, end]) => address >= start && address <= end);
}

function parseIpv6Address(host: string): bigint | null {
	const normalized = host.toLowerCase();
	if (normalized.includes("%")) return null;
	const sections = normalized.split("::");
	if (sections.length > 2) return null;
	const head = sections[0] ? parseIpv6Sections(sections[0].split(":"), sections.length === 1) : [];
	const tail = sections.length === 2 && sections[1] ? parseIpv6Sections(sections[1].split(":"), true) : [];
	if (head === null || tail === null) return null;
	const words =
		sections.length === 2
			? [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail]
			: [...head];
	if (words.length !== 8) return null;
	return words.reduce((address, word) => address * 0x10000n + BigInt(word), 0n);
}

function parseIpv6Sections(sections: readonly string[], allowIpv4Tail: boolean): number[] | null {
	const words: number[] = [];
	for (const [index, section] of sections.entries()) {
		if (section.includes(".")) {
			if (!allowIpv4Tail || index !== sections.length - 1) return null;
			const ipv4 = parseIpv4Address(section);
			if (ipv4 === null) return null;
			words.push(Math.floor(ipv4 / 0x10000), ipv4 % 0x10000);
			continue;
		}
		if (!/^[0-9a-f]{1,4}$/.test(section)) return null;
		words.push(Number.parseInt(section, 16));
	}
	return words;
}

function isNonGlobalIpv6(address: bigint): boolean {
	const globalUnicastStart = 0x20000000000000000000000000000000n;
	const globalUnicastEnd = 0x3fffffffffffffffffffffffffffffffn;
	if (address < globalUnicastStart || address > globalUnicastEnd) return true;
	if (NON_GLOBAL_IPV6_RANGES.some(([network, prefix]) => matchesIpv6Cidr(address, network, prefix))) return true;
	if (matchesIpv6Cidr(address, "2002::", 16)) {
		const embeddedIpv4 = Number((address >> 80n) & 0xffffffffn);
		if (isNonGlobalIpv4(embeddedIpv4)) return true;
	}
	return false;
}

function matchesIpv6Cidr(address: bigint, network: string, prefix: number): boolean {
	const parsedNetwork = parseIpv6Address(network);
	if (parsedNetwork === null) return false;
	const hostBits = 128 - prefix;
	const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(hostBits)) - 1n);
	return (address & mask) === (parsedNetwork & mask);
}

function cleanExcludeGlobs(values: readonly string[] | undefined): readonly string[] | null {
	if (!values) return null;
	const cleaned = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
	return cleaned.length > 0 ? cleaned : [];
}

function cleanDiscordIds(values: readonly unknown[]): readonly string[] {
	return Array.from(
		new Set(
			values
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean),
		),
	);
}

function cleanDiscordChannelFilter(values: readonly unknown[]): readonly string[] {
	return Array.from(
		new Set(
			values
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean),
		),
	);
}

function cleanLocalPath(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? resolve(trimmed.replace(/^~(?=$|\/|\\)/, homedir())) : undefined;
}

function cleanGitHubRepos(values: readonly unknown[]): readonly string[] {
	return Array.from(
		new Set(
			values
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean),
		),
	);
}

function cleanStringArray(values: readonly unknown[]): readonly string[] {
	return Array.from(
		new Set(
			values
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean),
		),
	);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isDiscordSnowflake(value: string): boolean {
	return /^\d{17,20}$/.test(value);
}

function looksLikeRawDiscordToken(value: string): boolean {
	const trimmed = value.trim();
	const withoutHeaderPrefix = trimmed.replace(/^authorization:\s*/i, "").trim();
	const withoutAuthScheme = withoutHeaderPrefix.replace(/^(bot|bearer)\s+/i, "").trim();
	if (withoutAuthScheme !== trimmed) return true;
	return (
		/^mfa\.[A-Za-z0-9_-]{20,}$/.test(withoutAuthScheme) ||
		/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}$/.test(withoutAuthScheme)
	);
}

function looksLikeRawGitHubToken(value: string): boolean {
	const trimmed = value.trim();
	const withoutHeaderPrefix = trimmed.replace(/^authorization:\s*/i, "").trim();
	const withoutAuthScheme = withoutHeaderPrefix.replace(/^(bearer|token)\s+/i, "").trim();
	if (withoutAuthScheme !== trimmed) return true;
	return (
		/^github_pat_[A-Za-z0-9_]{20,}$/.test(withoutAuthScheme) || /^gh[opsru]_[A-Za-z0-9_]{20,}$/.test(withoutAuthScheme)
	);
}

function looksLikeRawNotionToken(value: string): boolean {
	const trimmed = value.trim();
	const withoutHeaderPrefix = trimmed.replace(/^authorization:\s*/i, "").trim();
	const withoutAuthScheme = withoutHeaderPrefix.replace(/^bearer\s+/i, "").trim();
	if (withoutAuthScheme !== trimmed) return true;
	return /^(ntn|secret)_[A-Za-z0-9]{20,}$/.test(withoutAuthScheme);
}

function cleanPositiveInteger(value: unknown, max: number): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) return undefined;
	return value;
}

function cleanIsoDate(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const ms = Date.parse(trimmed);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function isDiscordSyncMode(value: unknown): value is DiscordSourceSyncMode {
	return value === "rest" || value === "gateway-tail" || value === "desktop-cache";
}

function defaultDiscordDesktopCachePath(): string {
	switch (platform()) {
		case "darwin":
			return resolve(homedir(), "Library", "Application Support", "discord");
		case "win32":
			return resolve(process.env.APPDATA || resolve(homedir(), "AppData", "Roaming"), "discord");
		default:
			return resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config"), "discord");
	}
}

function looksLikeDiscordDesktopCacheRoot(value: string): boolean {
	const base = basename(value)
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
	return ["discord", "discordcanary", "discordptb", "discorddevelopment", "vesktop"].includes(base);
}

function isGitHubResourceType(value: unknown): value is GitHubSourceResourceType {
	return typeof value === "string" && VALID_GITHUB_RESOURCE_TYPES.has(value);
}

function isGitHubState(value: unknown): value is GitHubSourceState {
	return value === "open" || value === "closed" || value === "all";
}

function isMarkdownDocPath(path: string): boolean {
	return path.toLowerCase().endsWith(".md");
}

function isMarkdownDocGlob(path: string): boolean {
	const lowered = path.toLowerCase();
	return lowered.endsWith("/*.md") || lowered.endsWith("/**/*.md");
}

function isSafeGitHubDocPath(value: string): boolean {
	const path = value.trim();
	if (!path) return false;
	if (path.startsWith("/") || path.includes("\\") || path.includes("?") || path.includes("#")) return false;
	if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return false;
	return isMarkdownDocPath(path) || isMarkdownDocGlob(path);
}

function mergeDefaultObsidianExcludeGlobs(values: readonly string[] | undefined): readonly string[] {
	return [...DEFAULT_OBSIDIAN_EXCLUDE_GLOBS, ...(cleanExcludeGlobs(values) ?? [])].filter(
		(value, index, all) => all.indexOf(value) === index,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSourceEntry(value: unknown): value is SignetSourceEntry {
	return (
		isRecord(value) &&
		typeof value.kind === "string" &&
		value.kind.trim().length > 0 &&
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		typeof value.root === "string" &&
		typeof value.enabled === "boolean" &&
		value.mode === "read-only" &&
		typeof value.createdAt === "string" &&
		typeof value.updatedAt === "string" &&
		(value.lastIndexedAt === undefined || typeof value.lastIndexedAt === "string") &&
		(value.excludeGlobs === undefined ||
			(Array.isArray(value.excludeGlobs) && value.excludeGlobs.every((entry) => typeof entry === "string"))) &&
		(value.providerSettings === undefined || isJsonRecord(value.providerSettings)) &&
		(value.writeIdentity === undefined ||
			(isRecord(value.writeIdentity) &&
				typeof value.writeIdentity.agentId === "string" &&
				value.writeIdentity.agentId.length > 0 &&
				(value.writeIdentity.authorUserId === null || typeof value.writeIdentity.authorUserId === "string") &&
				typeof value.writeIdentity.authorCredential === "string" &&
				value.writeIdentity.authorCredential.length > 0))
	);
}

function isJsonRecord(value: unknown): value is SignetSourceProviderSettings {
	if (!isRecord(value)) return false;
	return Object.values(value).every(isJsonValue);
}

function isJsonValue(value: unknown): boolean {
	if (value === null) return true;
	if (typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonValue);
	return isJsonRecord(value);
}
