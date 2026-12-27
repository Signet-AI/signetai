import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { RoutingAccountConfig, RoutingTargetConfig } from "@signet/core";

const CUSTOM_EXECUTORS: ReadonlySet<string> = new Set([
	"anthropic",
	"openrouter",
	"ollama",
	"llama-cpp",
	"openai-compatible",
]);

export interface TargetTransport {
	readonly executor: string;
	readonly providerFamily: string;
	readonly baseUrl: string | undefined;
	readonly catalog: Model<Api> | undefined;
}

export function normalizeOpenAiBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	for (const suffix of ["/chat/completions", "/responses"]) {
		if (trimmed.endsWith(suffix)) return trimmed.slice(0, -suffix.length);
	}
	try {
		const url = new URL(trimmed);
		return url.pathname === "" || url.pathname === "/" ? `${trimmed}/v1` : trimmed;
	} catch {
		return trimmed;
	}
}

function catalogModel(providerFamily: string, modelId: string): Model<Api> | undefined {
	if (!(getBuiltinProviders() as readonly string[]).includes(providerFamily)) return undefined;
	const models = getBuiltinModels(providerFamily as Parameters<typeof getBuiltinModels>[0]) as Model<Api>[];
	return models.find((candidate) => candidate.id === modelId);
}

export function resolveTargetTransport(
	targetId: string,
	target: Pick<RoutingTargetConfig, "executor" | "endpoint">,
	modelId: string,
	account: Pick<RoutingAccountConfig, "providerFamily"> | undefined,
): TargetTransport {
	const providerFamily = account?.providerFamily ?? target.executor;
	const builtin = (getBuiltinProviders() as readonly string[]).includes(providerFamily);
	if (!CUSTOM_EXECUTORS.has(target.executor) && !builtin) {
		throw new Error(`Unsupported routing executor "${target.executor}" for target ${targetId}`);
	}
	const catalog = catalogModel(providerFamily, modelId);
	if (catalog || CUSTOM_EXECUTORS.has(target.executor)) {
		return { executor: target.executor, providerFamily, baseUrl: target.endpoint, catalog };
	}
	if (!target.endpoint) {
		throw new Error(
			`Unknown pi-ai model "${modelId}" for provider "${providerFamily}"; set an endpoint on target ${targetId} to call it directly`,
		);
	}
	return { executor: "openai-compatible", providerFamily, baseUrl: target.endpoint, catalog: undefined };
}
