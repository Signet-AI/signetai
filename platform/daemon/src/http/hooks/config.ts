import { isWorkspacePrivatePath } from "@signet/core";
import { readRuntimeConfig, warnIgnoredKeys } from "../../config/memory-config";
import { logger } from "../../runtime/logging/logger";

export const DEFAULT_SESSION_START_MAX_INJECT_TOKENS = 12_000;
export const DEFAULT_SESSION_CONTINUITY_MAX_ENTRIES = 15;
export const DEFAULT_SESSION_CONTINUITY_MAX_TOKENS = 3_000;
export const DEFAULT_SESSION_CONTINUITY_ENTRY_MAX_TOKENS = 250;

export interface SessionStartHooksConfig {
	readonly recallLimit: number;
	readonly candidatePoolLimit: number;
	readonly includeIdentity: boolean;
	readonly includeRecentContext: boolean;
	readonly maxInjectTokens: number;
	readonly sessionContinuityMaxEntries: number;
	readonly sessionContinuityMaxTokens: number;
	readonly sessionContinuityEntryMaxTokens: number;
}

export interface UserPromptSubmitHooksConfig {
	readonly enabled: boolean;
	readonly recallLimit: number;
	readonly maxInjectChars: number;
	readonly minScore: number;
}

export interface PreCompactionHooksConfig {
	readonly summaryGuidelines: string;
	readonly includeRecentMemories: boolean;
	readonly memoryLimit: number;
}

export interface HooksConfig {
	readonly sessionStart: SessionStartHooksConfig;
	readonly userPromptSubmit: UserPromptSubmitHooksConfig;
	readonly preCompaction: PreCompactionHooksConfig;
	readonly contextProfiles: Readonly<Record<string, ContextBudgetProfileConfig>>;
	readonly harnessProfiles: Readonly<Record<string, string>>;
	readonly defaultContextProfile?: string;
}

export interface ContextIdentityFileConfig {
	path: string;
	header?: string;
	role?: string;
	maxTokens?: number;
	budget?: number;
	maxChars?: number;
	enabled?: boolean;
}

export interface ContextIdentityConfig {
	include?: boolean;
	files?: readonly ContextIdentityFileConfig[];
}

export interface ContextBudgetProfileConfig {
	readonly sessionStart: SessionStartHooksConfig;
	readonly userPromptSubmit: UserPromptSubmitHooksConfig;
	readonly identity?: ContextIdentityConfig;
}

export interface ResolvedHooksConfig {
	readonly profileName?: string;
	readonly sessionStart: SessionStartHooksConfig;
	readonly userPromptSubmit: UserPromptSubmitHooksConfig;
	readonly preCompaction: PreCompactionHooksConfig;
	readonly identity?: ContextIdentityConfig;
}

export const DEFAULT_HOOKS_CONFIG: HooksConfig = {
	sessionStart: {
		recallLimit: 50,
		candidatePoolLimit: 100,
		includeIdentity: true,
		includeRecentContext: true,
		maxInjectTokens: DEFAULT_SESSION_START_MAX_INJECT_TOKENS,
		sessionContinuityMaxEntries: DEFAULT_SESSION_CONTINUITY_MAX_ENTRIES,
		sessionContinuityMaxTokens: DEFAULT_SESSION_CONTINUITY_MAX_TOKENS,
		sessionContinuityEntryMaxTokens: DEFAULT_SESSION_CONTINUITY_ENTRY_MAX_TOKENS,
	},
	userPromptSubmit: {
		enabled: true,
		recallLimit: 10,
		maxInjectChars: 500,
		minScore: 0.8,
	},
	preCompaction: {
		summaryGuidelines: `Summarize this session focusing on:
- Key decisions made
- Important information learned
- User preferences discovered
- Open threads or todos
- Any errors or issues encountered

Keep the summary concise but complete. Use first person from the agent's perspective.`,
		includeRecentMemories: true,
		memoryLimit: 5,
	},
	contextProfiles: {},
	harnessProfiles: {},
};

const IGNORED_HOOKS_KEYS = [
	["sessionStart", "recencyBias"],
	["sessionStart", "query"],
	["preCompaction", "maxSummaryChars"],
] as const;
const KNOWN_HOOKS_KEYS: ReadonlySet<keyof HooksConfig> = new Set<keyof HooksConfig>([
	"sessionStart",
	"userPromptSubmit",
	"preCompaction",
	"contextProfiles",
	"harnessProfiles",
	"defaultContextProfile",
]);

function readRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function readBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

function readSessionStartConfig(value: unknown, base: SessionStartHooksConfig): SessionStartHooksConfig {
	const record = readRecord(value);
	const maxInjectChars = readNumber(record.maxInjectChars);
	const maxInjectTokens = readNumber(record.maxInjectTokens);
	if (maxInjectChars !== undefined && maxInjectTokens === undefined) {
		logger.warn(
			"hooks",
			"hooks.sessionStart.maxInjectChars is deprecated — migrating to maxInjectTokens automatically. Rename it in agent.yaml to silence this warning.",
			{ maxInjectChars, derivedTokens: Math.round(maxInjectChars / 4) },
		);
	}
	const tokens = maxInjectTokens ?? (maxInjectChars === undefined ? undefined : Math.round(maxInjectChars / 4));
	return {
		recallLimit: readNumber(record.recallLimit) ?? base.recallLimit,
		candidatePoolLimit: readNumber(record.candidatePoolLimit) ?? base.candidatePoolLimit,
		includeIdentity: readBoolean(record.includeIdentity) ?? base.includeIdentity,
		includeRecentContext: readBoolean(record.includeRecentContext) ?? base.includeRecentContext,
		maxInjectTokens: tokens === undefined ? base.maxInjectTokens : Math.max(1, tokens),
		sessionContinuityMaxEntries: readNumber(record.sessionContinuityMaxEntries) ?? base.sessionContinuityMaxEntries,
		sessionContinuityMaxTokens: readNumber(record.sessionContinuityMaxTokens) ?? base.sessionContinuityMaxTokens,
		sessionContinuityEntryMaxTokens:
			readNumber(record.sessionContinuityEntryMaxTokens) ?? base.sessionContinuityEntryMaxTokens,
	};
}

function readUserPromptSubmitConfig(value: unknown, base: UserPromptSubmitHooksConfig): UserPromptSubmitHooksConfig {
	const record = readRecord(value);
	const minScore = readNumber(record.minScore);
	return {
		enabled: readBoolean(record.enabled) ?? base.enabled,
		recallLimit: readNumber(record.recallLimit) ?? base.recallLimit,
		maxInjectChars: readNumber(record.maxInjectChars) ?? base.maxInjectChars,
		minScore: minScore === undefined ? base.minScore : Math.max(0, Math.min(1, minScore)),
	};
}

function readPreCompactionConfig(value: unknown, base: PreCompactionHooksConfig): PreCompactionHooksConfig {
	const record = readRecord(value);
	const memoryLimit = readNumber(record.memoryLimit);
	return {
		summaryGuidelines: readString(record.summaryGuidelines) ?? base.summaryGuidelines,
		includeRecentMemories: readBoolean(record.includeRecentMemories) ?? base.includeRecentMemories,
		memoryLimit: memoryLimit === undefined ? base.memoryLimit : Math.max(0, Math.min(50, Math.trunc(memoryLimit))),
	};
}

function isSafeRelativeIdentityPath(path: string): boolean {
	const trimmed = path.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith("/") || trimmed.startsWith("~")) return false;
	if (!trimmed.toLowerCase().endsWith(".md")) return false;
	const parts = trimmed.split(/[\\/]/);
	if (isWorkspacePrivatePath(trimmed)) return false;
	return parts.every((part) => {
		const normalized = part.toLowerCase();
		return normalized !== ".." && !normalized.startsWith(".");
	});
}

function readPositiveBudget(value: unknown): number | undefined | null {
	const parsed = readNumber(value);
	if (parsed === undefined) return undefined;
	return parsed > 0 ? parsed : null;
}

function readIdentityFileEntry(value: unknown): ContextIdentityFileConfig | null {
	if (typeof value === "string") {
		const path = value.trim();
		return isSafeRelativeIdentityPath(path) ? { path } : null;
	}
	const record = readRecord(value);
	const path = readString(record.path);
	if (!path || !isSafeRelativeIdentityPath(path)) return null;
	const enabled = readBoolean(record.enabled);
	if (enabled === false) return null;
	const maxTokens = readPositiveBudget(record.maxTokens);
	const budget = readPositiveBudget(record.budget);
	const maxChars = readPositiveBudget(record.maxChars);
	if (maxTokens === null || budget === null || maxChars === null) return null;
	return {
		path,
		header: readString(record.header),
		role: readString(record.role),
		maxTokens,
		budget,
		maxChars,
		enabled,
	};
}

function readIdentityFileList(value: unknown): ContextIdentityFileConfig[] {
	if (Array.isArray(value)) {
		const files: ContextIdentityFileConfig[] = [];
		for (const item of value) {
			const entry = readIdentityFileEntry(item);
			if (entry) files.push(entry);
		}
		return files;
	}

	const record = readRecord(value);
	const files: ContextIdentityFileConfig[] = [];
	for (const [path, budget] of Object.entries(record)) {
		if (!isSafeRelativeIdentityPath(path)) continue;
		const numericBudget = readNumber(budget);
		if (numericBudget !== undefined && numericBudget <= 0) continue;
		const entry: ContextIdentityFileConfig = { path };
		if (numericBudget !== undefined) entry.maxTokens = numericBudget;
		files.push(entry);
	}
	return files;
}

function readIdentityConfig(value: unknown): ContextIdentityConfig | undefined {
	const record = readRecord(value);
	if (Object.keys(record).length === 0) return undefined;
	return {
		include: readBoolean(record.include),
		files: Object.hasOwn(record, "files") ? readIdentityFileList(record.files) : undefined,
	};
}

function readContextProfileConfig(value: unknown, base: HooksConfig): ContextBudgetProfileConfig | undefined {
	const record = readRecord(value);
	if (Object.keys(record).length === 0) return undefined;
	warnIgnoredKeys(record, "hooks.contextProfiles", IGNORED_HOOKS_KEYS);
	return {
		sessionStart: readSessionStartConfig(record.sessionStart, base.sessionStart),
		userPromptSubmit: readUserPromptSubmitConfig(record.userPromptSubmit, base.userPromptSubmit),
		identity: readIdentityConfig(record.identity),
	};
}

function readContextProfiles(value: unknown, base: HooksConfig): Record<string, ContextBudgetProfileConfig> {
	const record = readRecord(value);
	const profiles: Record<string, ContextBudgetProfileConfig> = {};
	for (const [name, profileValue] of Object.entries(record)) {
		const safeName = name.trim();
		const profile = readContextProfileConfig(profileValue, base);
		if (!safeName || !profile) continue;
		profiles[safeName] = profile;
	}
	return profiles;
}

function normalizeHarnessName(value: string): string {
	return value.trim().toLowerCase();
}

function readHarnessProfiles(value: unknown): Record<string, string> {
	const record = readRecord(value);
	const profiles: Record<string, string> = {};
	for (const [harness, profile] of Object.entries(record)) {
		const profileName = readString(profile);
		if (!profileName) continue;
		profiles[normalizeHarnessName(harness)] = profileName;
	}
	return profiles;
}

export function normalizeHooksConfig(yaml: Record<string, unknown>): HooksConfig {
	const record = readRecord(yaml.hooks);
	for (const key of Object.keys(record)) {
		if (!KNOWN_HOOKS_KEYS.has(key as keyof HooksConfig)) {
			logger.warn("hooks", `Unknown hooks config key: ${key} — check agent.yaml`);
		}
	}
	warnIgnoredKeys(record, "hooks", IGNORED_HOOKS_KEYS);
	const d = DEFAULT_HOOKS_CONFIG;
	const defaultContextProfile = readString(record.defaultContextProfile);
	const global: HooksConfig = {
		sessionStart: readSessionStartConfig(record.sessionStart, d.sessionStart),
		userPromptSubmit: readUserPromptSubmitConfig(record.userPromptSubmit, d.userPromptSubmit),
		preCompaction: readPreCompactionConfig(record.preCompaction, d.preCompaction),
		contextProfiles: {},
		harnessProfiles: readHarnessProfiles(record.harnessProfiles),
		...(defaultContextProfile ? { defaultContextProfile } : {}),
	};
	return { ...global, contextProfiles: readContextProfiles(record.contextProfiles, global) };
}

export function loadHooksConfig(agentsDir: string): HooksConfig {
	return normalizeHooksConfig(readRuntimeConfig(agentsDir).yaml);
}

export function resolveHooksConfigForHarness(config: HooksConfig, harness: string): ResolvedHooksConfig {
	const normalizedHarness = normalizeHarnessName(harness);
	const profileName = config.harnessProfiles[normalizedHarness] ?? config.defaultContextProfile;
	const profile = profileName ? config.contextProfiles[profileName] : undefined;
	if (profileName && !profile) {
		logger.warn("hooks", `Context profile '${profileName}' for harness '${harness}' was not found`);
	}
	return {
		profileName: profile ? profileName : undefined,
		sessionStart: profile?.sessionStart ?? config.sessionStart,
		userPromptSubmit: profile?.userPromptSubmit ?? config.userPromptSubmit,
		preCompaction: config.preCompaction,
		identity: profile?.identity,
	};
}
