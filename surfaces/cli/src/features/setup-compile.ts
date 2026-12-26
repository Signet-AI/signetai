import { OpenClawConnector } from "@signet/connector-openclaw";
import { IDENTITY_PRESETS } from "@signet/core";
import type { SetupFlags } from "./setup-flags.js";
import { defaultAcpxModel, defaultExtractionModel } from "./setup-pipeline.js";
import { type SetupPlan, parseSetupPlan } from "./setup-plan.js";
import type { CorePlugins } from "./setup-plugins.js";
import { hasCommand, hasLlamaCppServer, resolveCommandPath } from "./setup-providers.js";
import {
	type EmbeddingProviderChoice,
	type ExtractionProviderChoice,
	type HarnessChoice,
	defaultExtractionProviderForDeployment,
	detectExtractionProviderFromAvailable,
	failSetupValidation,
	getEmbeddingDimensions,
	readErr,
} from "./setup-shared.js";

export const DEFAULT_OPENAI_COMPATIBLE_ENDPOINT = "http://127.0.0.1:1234/v1";

const DEFAULT_EMBEDDING_MODELS: Record<EmbeddingProviderChoice, string> = {
	native: "nomic-embed-text-v1.5",
	"llama-cpp": "nomic-embed-text-v1.5",
	ollama: "nomic-embed-text",
	openai: "text-embedding-3-small",
	none: "nomic-embed-text",
};
const FIXED_EMBEDDING_MODELS: Partial<Record<EmbeddingProviderChoice, readonly string[]>> = {
	native: ["nomic-embed-text-v1.5"],
	openai: ["text-embedding-3-small", "text-embedding-3-large"],
	none: [],
};

export interface ExtractionEnvironment {
	readonly availableProviders: readonly ExtractionProviderChoice[];
	readonly acpxBin?: string;
}

export async function probeExtractionEnvironment(): Promise<ExtractionEnvironment> {
	const claude = hasCommand("claude");
	const codex = hasCommand("codex");
	const opencode = hasCommand("opencode");
	const acpxBin = resolveCommandPath("bunx") ?? resolveCommandPath("npx");
	const availableProviders: ExtractionProviderChoice[] = [];
	if (acpxBin && (claude || codex || opencode || hasCommand("kimi"))) availableProviders.push("acpx");
	if (await hasLlamaCppServer()) availableProviders.push("llama-cpp");
	if (claude) availableProviders.push("claude-code");
	if (codex) availableProviders.push("codex");
	if (hasCommand("ollama")) availableProviders.push("ollama");
	if (opencode) availableProviders.push("opencode");
	return { availableProviders, acpxBin };
}

export function inferExtractionProvider(
	flags: SetupFlags,
	environment: ExtractionEnvironment,
): ExtractionProviderChoice {
	return defaultExtractionProviderForDeployment(
		flags.deploymentType ?? "local",
		detectExtractionProviderFromAvailable(environment.availableProviders),
		environment.availableProviders,
		flags.harnesses,
	);
}

export function resolveEmbedding(
	provider: EmbeddingProviderChoice,
	given: string | undefined,
): { readonly provider: EmbeddingProviderChoice; readonly model: string; readonly dimensions: number } {
	const fixed = FIXED_EMBEDDING_MODELS[provider];
	if (given && fixed && !fixed.includes(given)) {
		const choices = fixed.length > 0 ? ` Valid choices: ${fixed.join(", ")}.` : "";
		failSetupValidation(
			`--embedding-model ${given} cannot be used with embedding provider ${provider}.${choices}`,
			"Nothing was changed.",
		);
	}
	const model = given ?? DEFAULT_EMBEDDING_MODELS[provider];
	return { provider, model, dimensions: getEmbeddingDimensions(model) };
}

export function resolveExtraction(
	provider: ExtractionProviderChoice,
	flags: Pick<SetupFlags, "extractionModel" | "extractionEndpoint">,
	harnesses: readonly HarnessChoice[],
	environment: ExtractionEnvironment,
): { readonly model: string; readonly endpoint?: string } {
	if (flags.extractionModel && provider === "none")
		failSetupValidation(
			"--extraction-model has no effect without an extraction provider. Add --extraction-provider.",
			"Nothing was changed.",
		);
	if (flags.extractionEndpoint && provider !== "openai-compatible")
		failSetupValidation(
			"--extraction-endpoint requires --extraction-provider openai-compatible.",
			"Nothing was changed.",
		);
	const model =
		flags.extractionModel ??
		(provider === "acpx"
			? defaultAcpxModel(harnesses, environment.availableProviders)
			: defaultExtractionModel(provider));
	const endpoint =
		provider === "openai-compatible" ? (flags.extractionEndpoint ?? DEFAULT_OPENAI_COMPATIBLE_ENDPOINT) : undefined;
	return { model, endpoint };
}

export function compileFreshPlan(
	flags: SetupFlags,
	environment: ExtractionEnvironment,
	workspace: { readonly plugins: CorePlugins; readonly gitEnabled: boolean },
): SetupPlan {
	const harnesses = [...(flags.harnesses ?? [])];
	const embedding = resolveEmbedding(flags.embeddingProvider ?? "native", flags.embeddingModel);
	const extractionProvider = flags.extractionProvider ?? inferExtractionProvider(flags, environment);
	const extraction = resolveExtraction(extractionProvider, flags, harnesses, environment);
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
			configureOpenClawWs:
				flags.configureOpenclawWorkspace === true && new OpenClawConnector().getDiscoveredConfigPaths().length > 0,
			embeddingProvider: embedding.provider,
			embeddingModel: embedding.model,
			embeddingDimensions: embedding.dimensions,
			extractionProvider,
			extractionModel: extraction.model,
			extractionEndpoint: extraction.endpoint,
			aggregateRecallProvider: flags.aggregateRecallProvider,
			aggregateRecallModel: flags.aggregateRecallModel,
			aggregateRecallEndpoint:
				flags.aggregateRecallEndpoint ??
				(flags.aggregateRecallProvider === "openai-compatible" ? DEFAULT_OPENAI_COMPATIBLE_ENDPOINT : undefined),
			searchTopK: 20,
			searchMinScore: 0.3,
			memorySessionBudget: 2000,
			memoryDecayRate: 0.95,
			gitEnabled: workspace.gitEnabled,
			...workspace.plugins,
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
