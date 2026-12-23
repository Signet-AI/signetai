import type {
	BaseAgentEndEvent,
	BaseAgentMessage,
	BaseReadonlySessionManager,
	BaseSessionEntry,
	BaseSessionHeader,
} from "@signet/pi-extension-base";

export const DAEMON_URL_DEFAULT = "http://127.0.0.1:3850";
export const HARNESS = "pi" as const;
export const RUNTIME_PATH = "plugin" as const;

export const READ_TIMEOUT = 5_000;
export const WRITE_TIMEOUT = 10_000;
export const PROMPT_SUBMIT_TIMEOUT_ENV = "SIGNET_PROMPT_SUBMIT_TIMEOUT";

export const HIDDEN_RECALL_CUSTOM_TYPE = "signet-pi-hidden-recall";
export const HIDDEN_SESSION_CONTEXT_CUSTOM_TYPE = "signet-pi-session-context";
export const HIDDEN_CLOCK_CUSTOM_TYPE = "signet-pi-clock-context";
export const HIDDEN_CONTEXT_CUSTOM_TYPE = "signet-pi-context";

export interface PreCompactionResult {
	readonly guidelines?: string;
	readonly summaryPrompt?: string;
}
export type PiAgentMessage = BaseAgentMessage;
export type PiSessionEntry = BaseSessionEntry;
export type PiSessionHeader = BaseSessionHeader;
export interface ReadonlySessionManager extends BaseReadonlySessionManager {
	buildSessionContext(): { readonly messages: ReadonlyArray<PiAgentMessage> };
}

export interface PiInputEvent {
	readonly text: string;
}

export interface PiBeforeAgentStartUserEvent {
	readonly messageType: "user";
	readonly prompt: string;
	readonly systemPrompt: string;
}

export interface PiCustomMessage {
	readonly customType: string;
	readonly content: string;
	readonly display: boolean;
	readonly details?: unknown;
}

export interface PiBeforeAgentStartCustomEvent {
	readonly messageType: "custom";
	readonly message: unknown;
}

export type PiBeforeAgentStartEvent = PiBeforeAgentStartUserEvent | PiBeforeAgentStartCustomEvent;

export interface PiBeforeAgentStartResult {
	readonly message?: PiCustomMessage;
	readonly systemPrompt?: string;
}

export interface PiContextEvent {
	readonly messages: ReadonlyArray<PiAgentMessage>;
}

export interface PiContextEventResult {
	readonly messages?: ReadonlyArray<PiAgentMessage>;
}

export interface PiSessionBeforeCompactEvent {
	readonly type: "session_before_compact";
	readonly preparation?: {
		messagesToSummarize?: ReadonlyArray<PiAgentMessage>;
		turnPrefixMessages?: ReadonlyArray<PiAgentMessage>;
		readonly tokensBefore?: number;
		readonly firstKeptEntryId?: string;
	};
}

export interface PiSessionCompactEvent {
	readonly compactionEntry?: {
		readonly summary?: string;
	};
}

export interface PiToolResultEvent {
	readonly toolName: string;
	readonly input?: unknown;
	readonly isError?: boolean;
}

export interface PiSessionSwitchEvent {
	readonly type: string;
	readonly previousSessionFile?: string;
}
export interface PiSessionBeforeSwitchEvent {
	readonly type: "session_before_switch";
	readonly reason?: "new" | "resume";
	readonly targetSessionFile?: string;
}
export interface PiSessionBeforeForkEvent {
	readonly type: "session_before_fork";
	readonly entryId?: string;
}
export interface PiTheme {
	fg(color: string, text: string): string;
}

export interface PiUI {
	readonly theme: PiTheme;
	notify(message: string, type?: "info" | "success" | "warning" | "error"): void;
	setStatus(key: string, value: string | undefined): void;
}

export interface PiExtensionContext {
	readonly cwd?: string;
	readonly mode?: "tui" | "rpc" | "json" | "print";
	readonly sessionManager: ReadonlySessionManager;
	readonly ui: PiUI;
}
export interface PiCommandHandler {
	readonly description: string;
	readonly handler: (args: string, ctx: PiExtensionContext) => Promise<void>;
}
export interface ToolExecuteResult {
	readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
	readonly details?: Record<string, unknown>;
	readonly isError?: boolean;
}

export interface PiToolDefinition {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly promptSnippet?: string;
	readonly promptGuidelines?: readonly string[];
	readonly parameters: unknown;
	readonly execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal,
		onUpdate: (update: unknown) => void,
		ctx: PiExtensionContext,
	) => Promise<ToolExecuteResult>;
}
export interface PiFlagDefinition {
	readonly description: string;
	readonly type: "boolean" | "string" | "number";
	readonly default?: unknown;
}

export interface PiExtensionApi {
	readonly ui: PiUI;
	sendMessage(
		message: PiCustomMessage,
		options?: { readonly triggerTurn?: boolean; readonly deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
	sendUserMessage?(content: string, options?: { readonly deliverAs?: "steer" | "followUp" }): unknown;
	on(event: "session_start", handler: (event: unknown, ctx: PiExtensionContext) => unknown): void;
	on(event: "session_switch", handler: (event: PiSessionSwitchEvent, ctx: PiExtensionContext) => unknown): void;
	on(event: "session_fork", handler: (event: PiSessionSwitchEvent, ctx: PiExtensionContext) => unknown): void;
	on(
		event: "session_before_switch",
		handler: (event: PiSessionBeforeSwitchEvent, ctx: PiExtensionContext) => unknown,
	): void;
	on(
		event: "session_before_fork",
		handler: (event: PiSessionBeforeForkEvent, ctx: PiExtensionContext) => unknown,
	): void;
	on(event: "agent_end", handler: (event: BaseAgentEndEvent, ctx: PiExtensionContext) => unknown): void;
	on(event: "session_shutdown", handler: (event: unknown, ctx: PiExtensionContext) => unknown): void;
	on(event: "tool_result", handler: (event: PiToolResultEvent, ctx: PiExtensionContext) => unknown): void;
	on(event: "input", handler: (event: PiInputEvent, ctx: PiExtensionContext) => unknown): void;
	on(
		event: "before_agent_start",
		handler: (
			event: PiBeforeAgentStartEvent,
			ctx: PiExtensionContext,
		) => PiBeforeAgentStartResult | Promise<PiBeforeAgentStartResult | undefined> | undefined,
	): void;
	on(
		event: "context",
		handler: (
			event: PiContextEvent,
			ctx: PiExtensionContext,
		) => PiContextEventResult | Promise<PiContextEventResult | undefined> | undefined,
	): void;
	on(
		event: "session_before_compact",
		handler: (event: PiSessionBeforeCompactEvent, ctx: PiExtensionContext) => undefined | Promise<undefined>,
	): void;
	on(event: "session_compact", handler: (event: PiSessionCompactEvent, ctx: PiExtensionContext) => unknown): void;
	registerCommand(name: string, definition: PiCommandHandler): void;
	registerTool(definition: PiToolDefinition): void;
	registerFlag(name: string, definition: PiFlagDefinition): void;
	getFlag(name: string): unknown;
}

export type PiExtensionFactory = (pi: PiExtensionApi) => void;
