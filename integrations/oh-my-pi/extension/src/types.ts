import type {
	BaseAgentEndEvent,
	BaseAgentMessage,
	BaseExtensionContext,
	BaseReadonlySessionManager,
	BaseSessionEntry,
	BaseSessionHeader,
} from "@signet/pi-extension-base";

export const DAEMON_URL_DEFAULT = "http://127.0.0.1:3850";
export const HARNESS = "oh-my-pi" as const;
export const RUNTIME_PATH = "plugin" as const;

export const READ_TIMEOUT = 5_000;
export const WRITE_TIMEOUT = 10_000;
export const PROMPT_SUBMIT_TIMEOUT_ENV = "SIGNET_PROMPT_SUBMIT_TIMEOUT";
export const SESSION_START_TIMEOUT_ENV = "SIGNET_SESSION_START_TIMEOUT";
export const FETCH_TIMEOUT_ENV = "SIGNET_FETCH_TIMEOUT";

export const HIDDEN_RECALL_CUSTOM_TYPE = "signet-oh-my-pi-hidden-recall";
export const HIDDEN_SESSION_CONTEXT_CUSTOM_TYPE = "signet-oh-my-pi-session-context";
export const HIDDEN_CLOCK_CUSTOM_TYPE = "signet-oh-my-pi-clock-context";

export interface PreCompactionResult {
	readonly guidelines?: string;
	readonly summaryPrompt?: string;
}
export type OmpMessageAttribution = "user" | "agent";

export interface OmpAgentMessage extends BaseAgentMessage {
	readonly attribution?: OmpMessageAttribution;
}

export type OmpSessionEntry = BaseSessionEntry;
export type OmpSessionHeader = BaseSessionHeader;
export type ReadonlySessionManager = BaseReadonlySessionManager;
export type OmpExtensionContext = BaseExtensionContext;

export interface OmpInputEvent {
	readonly text: string;
}

export interface OmpBeforeAgentStartUserEvent {
	readonly messageType: "user";
	readonly prompt: string;
}

export interface OmpBeforeAgentStartCustomEvent {
	readonly messageType: "custom";
	readonly message: unknown;
}

export type OmpBeforeAgentStartEvent = OmpBeforeAgentStartUserEvent | OmpBeforeAgentStartCustomEvent;

export interface OmpBeforeAgentStartResult {
	readonly message?: OmpAgentMessage;
}

export interface OmpContextEvent {
	readonly messages: ReadonlyArray<OmpAgentMessage>;
}

export interface OmpContextEventResult {
	readonly messages?: ReadonlyArray<OmpAgentMessage>;
}

export interface OmpSessionCompactingEvent {
	readonly sessionId?: string;
	readonly messages?: ReadonlyArray<unknown>;
}

export interface OmpSessionCompactingResult {
	readonly context?: ReadonlyArray<string>;
	readonly prompt?: string;
}

export interface OmpSessionCompactEvent {
	readonly compactionEntry?: {
		readonly summary?: string;
	};
}

export interface OmpSessionSwitchEvent {
	readonly type: string;
	readonly previousSessionFile?: string;
}

export interface OmpExtensionApi {
	on(event: "session_start", handler: (event: unknown, ctx: OmpExtensionContext) => unknown): void;
	on(event: "session_switch", handler: (event: OmpSessionSwitchEvent, ctx: OmpExtensionContext) => unknown): void;
	on(event: "session_branch", handler: (event: OmpSessionSwitchEvent, ctx: OmpExtensionContext) => unknown): void;
	on(event: "agent_end", handler: (event: BaseAgentEndEvent, ctx: OmpExtensionContext) => unknown): void;
	on(event: "session_shutdown", handler: (event: unknown, ctx: OmpExtensionContext) => unknown): void;
	on(event: "input", handler: (event: OmpInputEvent, ctx: OmpExtensionContext) => unknown): void;
	on(
		event: "before_agent_start",
		handler: (
			event: OmpBeforeAgentStartEvent,
			ctx: OmpExtensionContext,
		) => OmpBeforeAgentStartResult | Promise<OmpBeforeAgentStartResult | undefined> | undefined,
	): void;
	on(
		event: "context",
		handler: (
			event: OmpContextEvent,
			ctx: OmpExtensionContext,
		) => OmpContextEventResult | Promise<OmpContextEventResult | undefined> | undefined,
	): void;
	on(
		event: "session.compacting",
		handler: (
			event: OmpSessionCompactingEvent,
			ctx: OmpExtensionContext,
		) => OmpSessionCompactingResult | Promise<OmpSessionCompactingResult | undefined> | undefined,
	): void;
	on(event: "session_compact", handler: (event: OmpSessionCompactEvent, ctx: OmpExtensionContext) => unknown): void;
}

export type OmpExtensionFactory = (pi: OmpExtensionApi) => void;
