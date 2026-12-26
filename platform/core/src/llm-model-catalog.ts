export interface PipelineModelPreset {
	readonly value: string;
	readonly label: string;
	readonly tier: "low" | "mid" | "high";
	readonly source: "provider" | "harness" | "local";
}

export type ModelCatalogProvider =
	| "none"
	| "acpx"
	| "llama-cpp"
	| "ollama"
	| "claude-code"
	| "codex"
	| "opencode"
	| "anthropic"
	| "openrouter"
	| "openai-compatible"
	| "command";
export const PIPELINE_MODEL_CATALOG = {
	none: [],
	command: [],
	acpx: [
		{ value: "haiku", label: "Claude Code · haiku", tier: "low", source: "harness" },
		{ value: "gpt-5.4-mini", label: "Codex CLI · gpt-5.4-mini", tier: "low", source: "harness" },
		{
			value: "opencode/gemini-3.8-flash",
			label: "OpenCode · opencode/gemini-3.8-flash",
			tier: "low",
			source: "harness",
		},
	],
	"llama-cpp": [
		{ value: "qwen3:4b", label: "qwen3:4b", tier: "low", source: "local" },
		{ value: "qwen3:8b", label: "qwen3:8b", tier: "low", source: "local" },
	],
	ollama: [
		{ value: "qwen3:4b", label: "qwen3:4b", tier: "low", source: "local" },
		{ value: "llama3", label: "llama3", tier: "low", source: "local" },
	],
	"claude-code": [
		{ value: "haiku", label: "Haiku", tier: "low", source: "harness" },
		{ value: "sonnet", label: "Sonnet", tier: "mid", source: "harness" },
		{ value: "opus", label: "Opus", tier: "high", source: "harness" },
	],
	codex: [
		{ value: "gpt-5.3-codex-spark", label: "gpt-5.3-codex-spark", tier: "low", source: "harness" },
		{ value: "gpt-6-luna", label: "gpt-6-luna", tier: "low", source: "harness" },
		{ value: "gpt-6.1-terra", label: "gpt-6.1-terra", tier: "mid", source: "harness" },
		{ value: "gpt-6.2-sol", label: "gpt-6.2-sol", tier: "mid", source: "harness" },
		{ value: "gpt-5.5", label: "gpt-5.5", tier: "high", source: "harness" },
		{ value: "gpt-6.3-astra", label: "gpt-6.3-astra", tier: "high", source: "harness" },
	],
	opencode: [
		{ value: "opencode/gemini-3.8-flash", label: "opencode/gemini-3.8-flash", tier: "low", source: "harness" },
		{ value: "opencode/gpt-5.4-mini", label: "opencode/gpt-5.4-mini", tier: "low", source: "harness" },
		{ value: "opencode/gpt-5.5", label: "opencode/gpt-5.5", tier: "mid", source: "harness" },
		{ value: "opencode/gpt-6.2-sol", label: "opencode/gpt-6.2-sol", tier: "mid", source: "harness" },
	],
	anthropic: [
		{ value: "claude-haiku-5-5", label: "Claude Haiku 5.5", tier: "low", source: "provider" },
		{ value: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", tier: "mid", source: "provider" },
		{ value: "claude-opus-5-6", label: "Claude Opus 5.6", tier: "high", source: "provider" },
		{ value: "claude-fable-5-2", label: "Claude Fable 5.2", tier: "high", source: "provider" },
	],
	openrouter: [
		{ value: "~openai/gpt-luna-latest", label: "OpenAI: GPT Luna Latest", tier: "low", source: "provider" },
		{ value: "anthropic/claude-haiku-5.5", label: "Anthropic: Claude Haiku 5.5", tier: "low", source: "provider" },
		{ value: "deepseek/deepseek-v4.1-flash", label: "DeepSeek: DeepSeek V4.1 Flash", tier: "low", source: "provider" },
		{ value: "openai/gpt-6.2-sol", label: "OpenAI: GPT-6.2 Sol", tier: "mid", source: "provider" },
		{ value: "anthropic/claude-sonnet-5.6", label: "Anthropic: Claude Sonnet 5.6", tier: "mid", source: "provider" },
		{ value: "google/gemini-helium", label: "Google: Gemini Helium", tier: "mid", source: "provider" },
		{ value: "openai/gpt-6.3-astra", label: "OpenAI: GPT-6.3 Astra", tier: "high", source: "provider" },
		{ value: "anthropic/claude-fable-5.2", label: "Anthropic: Claude Fable 5.2", tier: "high", source: "provider" },
		{ value: "google/gemini-4-neon", label: "Google: Gemini 4 Neon", tier: "high", source: "provider" },
		{ value: "deepseek/deepseek-v4-pro", label: "DeepSeek: DeepSeek V4 Pro", tier: "high", source: "provider" },
	],
	"openai-compatible": [
		{ value: "gpt-4o-mini", label: "gpt-4o-mini", tier: "low", source: "provider" },
		{ value: "gpt-4.1-mini", label: "gpt-4.1-mini", tier: "low", source: "provider" },
		{ value: "gpt-6-luna", label: "gpt-6-luna", tier: "low", source: "provider" },
		{ value: "gpt-6.2-sol", label: "gpt-6.2-sol", tier: "mid", source: "provider" },
		{ value: "local-model", label: "local-model", tier: "low", source: "provider" },
	],
} as const satisfies Record<ModelCatalogProvider, readonly PipelineModelPreset[]>;

export const MODEL_DEFAULTS = {
	none: "",
	acpx: "haiku",
	"llama-cpp": "qwen3:4b",
	ollama: "qwen3:4b",
	"claude-code": "haiku",
	codex: "gpt-6-luna",
	opencode: "opencode/gemini-3.8-flash",
	anthropic: "claude-haiku-5-5",
	openrouter: "~openai/gpt-luna-latest",
	"openai-compatible": "gpt-4o-mini",
	command: "",
} as const satisfies Record<ModelCatalogProvider, string>;

export function modelPresetsForProvider(provider: string): readonly PipelineModelPreset[] {
	return Object.hasOwn(PIPELINE_MODEL_CATALOG, provider)
		? PIPELINE_MODEL_CATALOG[provider as ModelCatalogProvider]
		: [];
}

export function modelDefaultForProvider(provider: ModelCatalogProvider): string {
	return MODEL_DEFAULTS[provider];
}
