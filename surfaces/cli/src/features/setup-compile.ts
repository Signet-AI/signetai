import { existsSync } from "node:fs";
import { IDENTITY_PRESETS, type IdentityPresetName } from "@signet/core";
import type { SetupFlags } from "./setup-flags.js";
import { defaultAcpxModel, defaultExtractionModel } from "./setup-pipeline.js";
import { type SetupPlan, parseSetupPlan } from "./setup-plan.js";
import type { CorePlugins } from "./setup-plugins.js";
import { hasCommand, hasLlamaCppServer, resolveCommandPath } from "./setup-providers.js";
import {
	type ExtractionProviderChoice,
	type HarnessChoice,
	defaultExtractionProviderForDeployment,
	detectExtractionProviderFromAvailable,
	failSetupValidation,
	getEmbeddingDimensions,
	readErr,
	readHarnesses,
	readRecord,
} from "./setup-shared.js";

const DEFAULT_OPENAI_COMPATIBLE_ENDPOINT = "http://127.0.0.1:1234/v1";

const FALLBACK_EMBEDDING_MODEL = "nomic-embed-text";
const DEFAULT_EMBEDDING_MODELS: Readonly<Record<string, string>> = {
	native: "nomic-embed-text-v1.5",
	"llama-cpp": "nomic-embed-text-v1.5",
	openai: "text-embedding-3-small",
};
const FIXED_EMBEDDING_MODELS: Readonly<Record<string, readonly string[] | undefined>> = {
	native: ["nomic-embed-text-v1.5"],
	openai: ["text-embedding-3-small", "text-embedding-3-large"],
	none: [],
};

export interface ExtractionEnvironment {
	readonly availableProviders: readonly ExtractionProviderChoice[];
	readonly acpxBin?: string;
}

export async function probeExtractionEnvironment(dryRun = false): Promise<ExtractionEnvironment> {
	const probe = dryRun ? existsSync : undefined;
	const has = dryRun ? (command: string) => resolveCommandPath(command, { probe }) !== undefined : hasCommand;
	const claude = has("claude");
	const codex = has("codex");
	const opencode = has("opencode");
	const acpxBin = resolveCommandPath("bunx", { probe }) ?? resolveCommandPath("npx", { probe });
	const availableProviders: ExtractionProviderChoice[] = [];
	if (acpxBin && (claude || codex || opencode || has("kimi"))) availableProviders.push("acpx");
	if (await hasLlamaCppServer()) availableProviders.push("llama-cpp");
	if (claude) availableProviders.push("claude-code");
	if (codex) availableProviders.push("codex");
	if (has("ollama")) availableProviders.push("ollama");
	if (opencode) availableProviders.push("opencode");
	return { availableProviders, acpxBin };
}

export function resolveExtraction(
	flags: SetupFlags,
	harnesses: readonly HarnessChoice[],
	environment: ExtractionEnvironment,
): {
	readonly extractionProvider: ExtractionProviderChoice;
	readonly extractionModel: string;
	readonly extractionEndpoint?: string;
} {
	const { availableProviders } = environment;
	const provider =
		flags.extractionProvider ??
		defaultExtractionProviderForDeployment(
			flags.deploymentType ?? "local",
			detectExtractionProviderFromAvailable(availableProviders),
			availableProviders,
			flags.harnesses,
		);
	return {
		extractionProvider: provider,
		extractionModel:
			flags.extractionModel ??
			(provider === "acpx" ? defaultAcpxModel(harnesses, availableProviders) : defaultExtractionModel(provider)),
		extractionEndpoint:
			provider === "openai-compatible" ? (flags.extractionEndpoint ?? DEFAULT_OPENAI_COMPATIBLE_ENDPOINT) : undefined,
	};
}

function resolveEmbedding(flags: SetupFlags): Record<string, unknown> {
	const provider = flags.embeddingProvider ?? "native";
	const given = flags.embeddingModel;
	const fixed = FIXED_EMBEDDING_MODELS[provider];
	if (given && fixed && !fixed.includes(given)) {
		const choices = fixed.length > 0 ? ` Valid choices: ${fixed.join(", ")}.` : "";
		failSetupValidation(
			`--embedding-model ${given} cannot be used with embedding provider ${provider}.${choices}`,
			"Nothing was changed.",
		);
	}
	if (provider === "none") return { provider };
	const model = given ?? DEFAULT_EMBEDDING_MODELS[provider] ?? FALLBACK_EMBEDDING_MODEL;
	return { provider, model, dimensions: getEmbeddingDimensions(model) };
}

export function identitySection(preset: IdentityPresetName): Record<string, unknown> {
	const { startup, special } = IDENTITY_PRESETS[preset];
	return { preset, startup: { load: startup }, special };
}

export function compileSettingsPatch(existing: Record<string, unknown>, flags: SetupFlags): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const key of ["name", "description"] as const) {
		const value = flags[key];
		if (value === undefined) continue;
		patch.agent = { ...readRecord(patch.agent), [key]: value };
	}
	if (flags.networkMode) patch.network = { mode: flags.networkMode };
	if (flags.remoteUrl) patch.daemon = { url: flags.remoteUrl };
	if (flags.harnesses) patch.harnesses = [...new Set([...readHarnesses(existing.harnesses), ...flags.harnesses])];
	if (flags.identityPreset) patch.identity = identitySection(flags.identityPreset);
	if (flags.embeddingProvider || flags.embeddingModel) patch.embedding = resolveEmbedding(flags);
	if (flags.dreamingEnabled) {
		const memory = readRecord(existing.memory);
		patch.memory = {
			...memory,
			dreaming: { ...readRecord(memory.dreaming), enabled: true },
			pipelineV2: { ...readRecord(memory.pipelineV2), enabled: true },
		};
	}
	const capabilities = readRecord(existing.capabilities);
	const secrets = flags.signetSecretsEnabled === false && { ...readRecord(capabilities.secrets), enabled: false };
	const identity = flags.identityMode && { ...readRecord(capabilities.identity), mode: flags.identityMode };
	if (secrets || identity)
		patch.capabilities = { ...capabilities, ...(secrets && { secrets }), ...(identity && { identity }) };
	return patch;
}

export function compileFreshPlan(flags: SetupFlags, plugins: CorePlugins): SetupPlan {
	const harnesses = [...(flags.harnesses ?? [])];
	const embedding = resolveEmbedding(flags);
	const identityMode = flags.identityMode ?? "managed";
	const identityPreset = flags.identityPreset ?? "minimal";
	const identityFiles = identityMode === "managed" ? IDENTITY_PRESETS[identityPreset] : { startup: [], special: [] };
	try {
		return parseSetupPlan({
			agentName: flags.name ?? "My Agent",
			agentDescription: flags.description ?? "Personal AI assistant",
			networkMode: flags.networkMode ?? "localhost",
			harnesses,
			openclawRuntimePath: flags.openclawRuntimePath ?? "plugin",
			configureOpenClawWs: flags.configureOpenclawWorkspace === true,
			embeddingProvider: embedding.provider,
			embeddingModel: embedding.model ?? FALLBACK_EMBEDDING_MODEL,
			embeddingDimensions: embedding.dimensions ?? 768,
			...resolveExtraction(flags, harnesses, { availableProviders: [] }),
			aggregateRecallProvider: flags.aggregateRecallProvider,
			aggregateRecallModel: flags.aggregateRecallModel,
			aggregateRecallEndpoint:
				flags.aggregateRecallEndpoint ??
				(flags.aggregateRecallProvider === "openai-compatible" ? DEFAULT_OPENAI_COMPATIBLE_ENDPOINT : undefined),
			searchTopK: 20,
			searchMinScore: 0.3,
			memorySessionBudget: 2000,
			memoryDecayRate: 0.95,
			gitEnabled: !flags.skipGit,
			...plugins,
			identityMode,
			identityPreset,
			startupIdentityFiles: [...identityFiles.startup],
			specialIdentityFiles: [...identityFiles.special],
			dreamingEnabled: true,
			daemonUrl: flags.remoteUrl,
			agents: flags.agents,
			sources: flags.sources,
		});
	} catch (error) {
		failSetupValidation(readErr(error), "Nothing was changed.");
	}
}
