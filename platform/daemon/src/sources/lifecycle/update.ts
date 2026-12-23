import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
	type AddDiscordSourceInput,
	type AddGitHubSourceInput,
	type AddNotionSourceInput,
	type AddObsidianSourceInput,
	type AddSourceResult,
	type AddWebSourceInput,
	addDiscordSource,
	addGitHubSource,
	addNotionSource,
	addObsidianSource,
	addWebSource,
	DEFAULT_DISCORD_DESKTOP_CACHE_PATH,
	type DiscordSourceSyncMode,
	type GitHubSourceResourceType,
	type GitHubSourceState,
	loadSourcesConfig,
	normalizePublicWebUrl,
	notionSourceId,
	parseDiscordSettings,
	parseGitHubSettings,
	parseNotionSettings,
	parseWebSettings,
	type SignetSourceEntry,
} from "@signet/core";

type SourceWriteIdentity = NonNullable<SignetSourceEntry["writeIdentity"]>;

export type SourceChange =
	| { readonly kind: "obsidian"; readonly input: Partial<AddObsidianSourceInput> }
	| { readonly kind: "web"; readonly input: Partial<AddWebSourceInput> }
	| { readonly kind: "discord"; readonly input: Partial<AddDiscordSourceInput> }
	| { readonly kind: "github"; readonly input: Partial<AddGitHubSourceInput> }
	| { readonly kind: "notion"; readonly input: Partial<AddNotionSourceInput> };

export interface SourceCapabilities {
	readonly reindex: boolean;
	readonly move: boolean;
}

export const SOURCE_IDENTITY_CHANGED_ERROR = "This change would create a different source; add it as a new source";

export function sourceCapabilities(source: SignetSourceEntry): SourceCapabilities {
	const updatable = ["obsidian", "web", "discord", "github", "notion"].includes(source.kind);
	return { reindex: updatable, move: source.kind === "obsidian" };
}

export function updateSource(
	source: SignetSourceEntry,
	change: SourceChange,
	writeIdentity: SourceWriteIdentity,
	agentsDir: string,
): AddSourceResult {
	if (source.kind !== change.kind) return { ok: false, error: `Source ${source.id} is not a ${change.kind} source` };
	return applyChange(source, change, writeIdentity, agentsDir, true);
}

export function moveSource(
	source: SignetSourceEntry,
	change: SourceChange,
	writeIdentity: SourceWriteIdentity,
	agentsDir: string,
): AddSourceResult {
	return applyChange(source, change, writeIdentity, agentsDir, false);
}

export function upsertObsidianSource(input: AddObsidianSourceInput, agentsDir: string): AddSourceResult {
	return upsertSource({ kind: "obsidian", input }, input.writeIdentity, agentsDir);
}

export function upsertWebSource(input: AddWebSourceInput, agentsDir: string): AddSourceResult {
	return upsertSource({ kind: "web", input }, input.writeIdentity, agentsDir);
}

export function upsertDiscordSource(input: AddDiscordSourceInput, agentsDir: string): AddSourceResult {
	return upsertSource({ kind: "discord", input }, input.writeIdentity, agentsDir);
}

export function upsertGitHubSource(input: AddGitHubSourceInput, agentsDir: string): AddSourceResult {
	return upsertSource({ kind: "github", input }, input.writeIdentity, agentsDir);
}

export function upsertNotionSource(input: AddNotionSourceInput, agentsDir: string): AddSourceResult {
	return upsertSource({ kind: "notion", input }, input.writeIdentity, agentsDir);
}

export function upsertSource(
	change: SourceChange,
	writeIdentity: SourceWriteIdentity | undefined,
	agentsDir: string,
): AddSourceResult {
	const id = sourceIdFor(change);
	const existing = loadSourcesConfig(agentsDir).sources.find(
		(source) => source.id === id && source.kind === change.kind,
	);
	return applyChange(existing, change, writeIdentity, agentsDir, true);
}

export function movesSource(source: SignetSourceEntry, change: SourceChange): boolean {
	return change.kind === "obsidian" && change.input.root !== undefined && sourceIdFor(change) !== source.id;
}

export type SourceMoveTarget =
	| { readonly ok: true; readonly id: string }
	| { readonly ok: false; readonly status: 400 | 409; readonly error: string };

function canonicalRoot(root: string): string | undefined {
	try {
		return realpathSync(resolve(root));
	} catch (error) {
		const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return undefined;
		throw error;
	}
}

export function validateSourceMove(
	source: SignetSourceEntry,
	change: SourceChange,
	agentsDir: string,
): SourceMoveTarget {
	if (change.kind !== "obsidian" || source.kind !== "obsidian")
		return { ok: false, status: 400, error: `${source.kind} sources cannot be moved` };
	const root = change.input.root?.trim();
	if (!root) return { ok: false, status: 400, error: "Obsidian vault path is required" };
	const resolved = resolve(root);
	let canonical: string;
	try {
		canonical = realpathSync(resolved);
		if (!statSync(canonical).isDirectory())
			return { ok: false, status: 400, error: `Obsidian vault path must be a directory: ${resolved}` };
	} catch (error) {
		const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
		const reason = code === "ENOENT" ? "does not exist" : "is not accessible";
		return { ok: false, status: 400, error: `Obsidian vault path ${reason}: ${resolved}` };
	}
	const id = sourceIdFor({ kind: "obsidian", input: { root: resolved } });
	if (id === undefined) return { ok: false, status: 400, error: "Obsidian vault path is required" };
	const occupied = loadSourcesConfig(agentsDir).sources.some(
		(entry) =>
			entry.id === id ||
			(entry.kind === "obsidian" && entry.id !== source.id && canonicalRoot(entry.root) === canonical),
	);
	if (occupied) return { ok: false, status: 409, error: "Another source already indexes that folder" };
	return { ok: true, id };
}

export function sourceChangeHostPath(change: SourceChange): string | undefined {
	if (change.kind === "obsidian") return change.input.root;
	return change.kind === "discord" ? change.input.desktopCachePath : undefined;
}

function applyChange(
	source: SignetSourceEntry | undefined,
	change: SourceChange,
	writeIdentity: SourceWriteIdentity | undefined,
	agentsDir: string,
	fixed: boolean,
): AddSourceResult {
	try {
		const extra = { ...(writeIdentity ? { writeIdentity } : {}), ...(source ? { name: source.name } : {}) };
		if (change.kind === "obsidian") {
			const stored = source && { root: source.root, excludeGlobs: source.excludeGlobs };
			const input = merged<AddObsidianSourceInput>(stored, change.input, extra);
			if (fixed && source && sourceIdFor({ kind: "obsidian", input }) !== source.id) return identityChanged();
			return addObsidianSource({ root: "", ...input }, agentsDir);
		}
		if (change.kind === "web") {
			const stored = source && parseWebSettings(source.providerSettings);
			const input = merged<AddWebSourceInput>(stored, change.input, extra);
			if (fixed && source && sourceIdFor({ kind: "web", input }) !== source.id) return identityChanged();
			return addWebSource({ url: "", ...input }, agentsDir);
		}
		if (change.kind === "discord") {
			const stored = source && parseDiscordSettings(source.providerSettings);
			const input = merged<AddDiscordSourceInput>(stored, change.input, extra);
			if (fixed && source && sourceIdFor({ kind: "discord", input }) !== source.id) return identityChanged();
			return addDiscordSource(input, agentsDir);
		}
		if (change.kind === "github") {
			const stored = source && parseGitHubSettings(source.providerSettings);
			const input = merged<AddGitHubSourceInput>(stored, change.input, extra);
			if (fixed && source && sourceIdFor({ kind: "github", input }) !== source.id) return identityChanged();
			return addGitHubSource({ repos: [], ...input }, agentsDir);
		}
		const stored = source && parseNotionSettings(source.providerSettings);
		const input = merged<AddNotionSourceInput>(stored, change.input, extra);
		if (fixed && source && sourceIdFor({ kind: "notion", input }) !== source.id) return identityChanged();
		return addNotionSource({ tokenRef: "", ...input }, agentsDir);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function identityChanged(): AddSourceResult {
	return { ok: false, error: SOURCE_IDENTITY_CHANGED_ERROR };
}

function merged<T extends object>(stored: Partial<T> | undefined, patch: Partial<T>, extra: Partial<T>): Partial<T> {
	const defined: Partial<T> = {};
	for (const key in patch) {
		const value = patch[key];
		if (value !== undefined) defined[key] = value;
	}
	return { ...extra, ...stored, ...defined };
}

export function sourceIdFor(change: SourceChange): string | undefined {
	if (change.kind === "obsidian") {
		const root = change.input.root?.trim();
		return root ? `obsidian:${hash(resolve(root))}` : undefined;
	}
	if (change.kind === "web") {
		const url = change.input.url === undefined ? null : normalizePublicWebUrl(change.input.url);
		return url === null ? undefined : `web:${hash(url)}`;
	}
	if (change.kind === "discord") {
		const settings = parseDiscordSettings({
			guildIds: change.input.guildIds,
			desktopCachePath: change.input.desktopCachePath,
			syncMode: change.input.syncMode,
		});
		return settings.syncMode === "desktop-cache"
			? `discord-cache:${hash(settings.desktopCachePath ?? DEFAULT_DISCORD_DESKTOP_CACHE_PATH)}`
			: `discord:${hash(settings.guildIds.slice().sort().join(","))}`;
	}
	if (change.kind === "github")
		return `github:${hash(parseGitHubSettings({ repos: change.input.repos }).repos.slice().sort().join(","))}`;
	return change.input.tokenRef === undefined ? undefined : notionSourceId(change.input.tokenRef);
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

const FIELDS: Readonly<Record<SourceChange["kind"], readonly string[]>> = {
	obsidian: ["name", "root", "excludeGlobs"],
	web: ["name", "url"],
	discord: [
		"name",
		"guildIds",
		"tokenRef",
		"desktopCachePath",
		"desktopCacheFullScan",
		"channelFilter",
		"maxMessagesPerChannel",
		"includeThreads",
		"includeArchivedThreads",
		"includePrivateArchivedThreads",
		"includeMembers",
		"includeAttachments",
		"includeAttachmentText",
		"maxAttachmentTextBytes",
		"includeEmbeds",
		"includePolls",
		"includeThreadMembers",
		"since",
		"syncMode",
	],
	github: [
		"name",
		"repos",
		"tokenRef",
		"resourceTypes",
		"state",
		"includeComments",
		"labels",
		"docPaths",
		"maxItemsPerRepo",
	],
	notion: ["name", "tokenRef", "maxPages"],
};

export function decodeSourceChange(kind: string, body: unknown): SourceChange | { readonly error: string } {
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return { error: "Request body must be an object" };
	if (!isChangeKind(kind)) return { error: `${kind} sources cannot be updated` };
	const allowed = FIELDS[kind];
	const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
	if (unknown.length > 0) return { error: `Unknown ${kind} source field: ${unknown.join(", ")}` };
	const read = new FieldReader(body);
	const name = read.string("name");
	const change = decodeKind(kind, read, name);
	return read.error === undefined ? change : { error: read.error };
}

function decodeKind(kind: SourceChange["kind"], read: FieldReader, name: string | undefined): SourceChange {
	if (kind === "obsidian")
		return { kind, input: { name, root: read.string("root"), excludeGlobs: read.strings("excludeGlobs") } };
	if (kind === "web") return { kind, input: { name, url: read.string("url") } };
	if (kind === "notion")
		return { kind, input: { name, tokenRef: read.string("tokenRef"), maxPages: read.number("maxPages") } };
	if (kind === "github")
		return {
			kind,
			input: {
				name,
				repos: read.strings("repos"),
				tokenRef: read.string("tokenRef"),
				resourceTypes: read.oneOfMany("resourceTypes", isGitHubResourceType),
				state: read.oneOf("state", isGitHubState),
				includeComments: read.boolean("includeComments"),
				labels: read.strings("labels"),
				docPaths: read.strings("docPaths"),
				maxItemsPerRepo: read.number("maxItemsPerRepo"),
			},
		};
	return {
		kind,
		input: {
			name,
			guildIds: read.strings("guildIds"),
			tokenRef: read.string("tokenRef"),
			desktopCachePath: read.string("desktopCachePath"),
			desktopCacheFullScan: read.boolean("desktopCacheFullScan"),
			channelFilter: read.strings("channelFilter"),
			maxMessagesPerChannel: read.number("maxMessagesPerChannel"),
			includeThreads: read.boolean("includeThreads"),
			includeArchivedThreads: read.boolean("includeArchivedThreads"),
			includePrivateArchivedThreads: read.boolean("includePrivateArchivedThreads"),
			includeMembers: read.boolean("includeMembers"),
			includeAttachments: read.boolean("includeAttachments"),
			includeAttachmentText: read.boolean("includeAttachmentText"),
			maxAttachmentTextBytes: read.number("maxAttachmentTextBytes"),
			includeEmbeds: read.boolean("includeEmbeds"),
			includePolls: read.boolean("includePolls"),
			includeThreadMembers: read.boolean("includeThreadMembers"),
			since: read.string("since"),
			syncMode: read.oneOf("syncMode", isDiscordSyncMode),
		},
	};
}

class FieldReader {
	error: string | undefined;
	constructor(private readonly body: object) {}

	private value(key: string): unknown {
		return Reflect.get(this.body, key);
	}

	private fail(key: string, expected: string): undefined {
		this.error ??= `${key} must be ${expected}`;
		return undefined;
	}

	string(key: string): string | undefined {
		const value = this.value(key);
		if (value === undefined || typeof value === "string") return value;
		return this.fail(key, "a string");
	}

	number(key: string): number | undefined {
		const value = this.value(key);
		if (value === undefined || typeof value === "number") return value;
		return this.fail(key, "a number");
	}

	boolean(key: string): boolean | undefined {
		const value = this.value(key);
		if (value === undefined || typeof value === "boolean") return value;
		return this.fail(key, "a boolean");
	}

	strings(key: string): readonly string[] | undefined {
		return this.oneOfMany(key, (entry): entry is string => typeof entry === "string");
	}

	oneOf<T>(key: string, guard: (value: unknown) => value is T): T | undefined {
		const value = this.value(key);
		if (value === undefined || guard(value)) return value;
		return this.fail(key, "a supported value");
	}

	oneOfMany<T>(key: string, guard: (value: unknown) => value is T): readonly T[] | undefined {
		const value = this.value(key);
		if (value === undefined) return undefined;
		if (Array.isArray(value) && value.every(guard)) return value.filter(guard);
		return this.fail(key, "an array of supported values");
	}
}

function isChangeKind(kind: string): kind is SourceChange["kind"] {
	return Object.hasOwn(FIELDS, kind);
}

function isDiscordSyncMode(value: unknown): value is DiscordSourceSyncMode {
	return value === "rest" || value === "gateway-tail" || value === "desktop-cache";
}

function isGitHubState(value: unknown): value is GitHubSourceState {
	return value === "open" || value === "closed" || value === "all";
}

function isGitHubResourceType(value: unknown): value is GitHubSourceResourceType {
	return value === "issues" || value === "pulls" || value === "discussions" || value === "docs";
}
