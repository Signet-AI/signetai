import {
	type Api,
	type Model,
	type OAuthCredentials,
	type ThinkingLevel,
	getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { type RoutingAccountConfig, type RoutingConfig, routingTelemetryAttribution } from "@signet/core";
import { discoverLocalContextWindow } from "./local-context-window";
import { logger } from "../../runtime/logging/logger";
import { type PiExecutorKind, createPiModelProvider } from "../providers/pi-provider";
import type { AcpxHooksMode, StreamCapableLlmProvider } from "./provider";
import { createAcpxProvider } from "./provider";
import { resolveTargetTransport } from "./target-transport";

export interface CreateRoutingProviderOptions {
	readonly config: RoutingConfig;
	readonly targetId: string;
	readonly modelId: string;
	readonly acpxHooks?: AcpxHooksMode;
	readonly acpxExtraArgs?: readonly string[];
	resolveCredential(account: RoutingAccountConfig | undefined): Promise<ResolvedInferenceCredential | undefined>;
}

export interface ResolvedInferenceCredential {
	readonly apiKey: string;
	readonly oauthCredentials?: OAuthCredentials;
}
const FOLDED_EXECUTORS = new Set(["claude-code", "codex", "opencode", "kimi", "command"]);

const LOCAL_SERVER_EXECUTORS = new Set(["ollama", "llama-cpp", "openai-compatible"]);

function resolveProviderReasoning(
	target: RoutingConfig["targets"][string],
	model: NonNullable<RoutingConfig["targets"][string]>["models"][string],
	piModel: Model<Api> | undefined,
): ThinkingLevel | undefined {
	if (target.openrouter?.reasoning?.enabled || target.openrouter?.reasoning?.maxTokens) return "medium";
	if (model.reasoning === "high") return "high";
	if (model.reasoning !== "low") return target.thinking ? "medium" : undefined;
	return piModel && !getSupportedThinkingLevels(piModel).includes("low") ? undefined : "low";
}

export async function createRoutingProvider(opts: CreateRoutingProviderOptions): Promise<StreamCapableLlmProvider> {
	const target = opts.config.targets[opts.targetId];
	const model = target?.models[opts.modelId];
	if (!target || !model) {
		throw new Error(`Unknown routing target ${opts.targetId}/${opts.modelId}`);
	}

	if (target.executor === "acpx") {
		if (!target.acpx) throw new Error(`Missing ACPX config for target ${opts.targetId}`);
		return {
			...createAcpxProvider({
				...target.acpx,
				...(opts.acpxHooks ? { hooks: opts.acpxHooks } : {}),
				extraArgs: [...(target.acpx.extraArgs ?? []), ...(opts.acpxExtraArgs ?? [])],
				model: model.model,
			}),
			telemetryAttribution: routingTelemetryAttribution(target, model),
		};
	}

	if (FOLDED_EXECUTORS.has(target.executor)) {
		throw new Error(
			`Routing executor "${target.executor}" has been folded into the Pi + ACPX backends (#947). Reconfigure target "${opts.targetId}" to use one of: anthropic, openrouter, ollama, llama-cpp, openai-compatible, acpx. For claude-code/codex/opencode/kimi use 'executor: acpx' with an 'acpx: { agent: <name> }' block; see https://docs.signetai.sh/upgrading/.`,
		);
	}

	const account = target.account ? opts.config.accounts[target.account] : undefined;
	const transport = resolveTargetTransport(opts.targetId, target, model.model, account);
	const { providerFamily, catalog: piModel } = transport;
	const credential = await opts.resolveCredential(account);
	if (!piModel && (getBuiltinProviders() as readonly string[]).includes(providerFamily)) {
		logger.warn(
			"inference",
			`Catalog model "${model.model}" is missing from provider "${providerFamily}"; catalog thinking and reasoning metadata will not be applied`,
			{ target: opts.targetId, model: model.model },
		);
	}
	const discoverWindow =
		model.contextWindow === undefined && !piModel && LOCAL_SERVER_EXECUTORS.has(transport.executor);

	return {
		...createPiModelProvider({
			executor: transport.executor as PiExecutorKind,
			providerFamily,
			model: model.model,
			piModel,
			skipAvailabilityProbe: piModel !== undefined && !transport.baseUrl,
			baseUrl: transport.baseUrl,
			apiKey: credential?.apiKey,
			reasoning: resolveProviderReasoning(target, model, piModel),
			...(target.openrouter?.reasoning?.maxTokens ? { reasoningMaxTokens: target.openrouter.reasoning.maxTokens } : {}),
			contextWindow: model.contextWindow,
			...(discoverWindow
				? {
						resolveContextWindow: () =>
							discoverLocalContextWindow(target.executor, target.endpoint, model.model, credential?.apiKey),
					}
				: {}),
			...(target.thinking ? { thinking: target.thinking } : {}),
			...(target.openrouter?.provider ? { openRouterRouting: target.openrouter.provider } : {}),
			name: `${target.executor}:${model.model}`,
			defaultTimeoutMs: 60_000,
		}),
		telemetryAttribution: routingTelemetryAttribution(target, model, account),
	};
}
