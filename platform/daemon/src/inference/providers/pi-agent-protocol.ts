import type { Model, Api, ThinkingBudgets, ThinkingLevel, Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, SessionStats, SettingsManager, ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface PiAgentTool
	extends Pick<ToolDefinition, "name" | "label" | "description" | "parameters" | "exposure"> {
	execute(
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<Awaited<ReturnType<ToolDefinition["execute"]>>>;
}

export interface PiAgentRetryPolicy {
	readonly maxRetries: number;
	readonly baseDelayMs: number;
	readonly maxAgentDelayMs: number;
}

export interface PiAgentWorkerInput {
	readonly model: Model<Api>;
	readonly apiKey: string;
	readonly systemPrompt: string;
	readonly tools: ReadonlyArray<Pick<ToolDefinition, "name" | "label" | "description" | "parameters" | "exposure">>;
	readonly retry?: PiAgentRetryPolicy;
	readonly thinkingLevel?: ThinkingLevel;
	readonly thinkingBudgets?: ThinkingBudgets;
}

export type PiAgentWorkerRequest =
	| { readonly type: "prompt"; readonly text: string }
	| { readonly type: "abort" }
	| { readonly type: "cancel"; readonly id: number }
	| { readonly type: "configure"; readonly model: Model<Api>; readonly apiKey: string }
	| {
			readonly type: "tool-result";
			readonly id: number;
			readonly result?: Awaited<ReturnType<ToolDefinition["execute"]>>;
			readonly error?: string;
	  };

export type PiAgentWorkerResponse =
	| { readonly type: "ready"; readonly sessionId: string; readonly threadId: number }
	| { readonly type: "event"; readonly event: AgentSessionEvent }
	| {
			readonly type: "tool";
			readonly id: number;
			readonly name: string;
			readonly toolCallId: string;
			readonly params: unknown;
	  }
	| {
			readonly type: "usage";
			readonly stats: SessionStats;
			readonly usages: readonly Usage[];
	  }
	| {
			readonly type: "complete";
			readonly stats: SessionStats;
			readonly usages: readonly Usage[];
			readonly failure?: string;
	  }
	| { readonly type: "error"; readonly message: string }
	| { readonly type: "aborted"; readonly id?: number }
	| { readonly type: "configured" };

export const PI_CHAT_MAX_PERSISTENT_SESSIONS = 3;
export const PI_AGENT_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const PI_AGENT_RUN_START_TIMEOUT_MS = 5_000;
export const PI_AGENT_CANCEL_ACK_TIMEOUT_MS = PI_AGENT_RUN_START_TIMEOUT_MS + 2_000;

type PiAgentWorkerSettingsInput = Parameters<typeof SettingsManager.inMemory>[0];

export const piAgentWorkerSettings = (input: PiAgentWorkerInput): PiAgentWorkerSettingsInput => ({
	...(input.retry ? { retry: { enabled: true, ...input.retry } } : {}),
	cacheWarming: "streaming",
	...(input.thinkingBudgets ? { thinkingBudgets: input.thinkingBudgets } : {}),
});
