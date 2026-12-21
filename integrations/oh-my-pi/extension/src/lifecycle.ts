import {
	STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS,
	readStaticIdentity,
	resolvePromptSubmitTimeoutMs,
	resolveSessionStartTimeoutMs,
	resolveWorkspacePath,
} from "@signet/core";
import {
	type LifecycleConfig,
	type LifecycleDeps,
	beginPromptSubmit,
	currentSessionRef,
	endCurrentSession,
	endPreviousSession,
	ensureSessionContext,
	flushPendingSessionEnds,
	recordTurnReply,
	refreshSessionStart,
	requestNotifications,
	settlePromptSubmit,
} from "@signet/pi-extension-base";
import { readTrimmedRuntimeEnv } from "@signet/pi-extension-base";
import {
	FETCH_TIMEOUT_ENV,
	HARNESS,
	HIDDEN_CLOCK_CUSTOM_TYPE,
	HIDDEN_RECALL_CUSTOM_TYPE,
	HIDDEN_SESSION_CONTEXT_CUSTOM_TYPE,
	PROMPT_SUBMIT_TIMEOUT_ENV,
	RUNTIME_PATH,
	SESSION_START_TIMEOUT_ENV,
	WRITE_TIMEOUT,
} from "./types.js";

export type { LifecycleDeps };
export {
	beginPromptSubmit,
	currentSessionRef,
	endCurrentSession,
	endPreviousSession,
	ensureSessionContext,
	flushPendingSessionEnds,
	recordTurnReply,
	refreshSessionStart,
	requestNotifications,
	settlePromptSubmit,
};

const EXCLUDED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
	HIDDEN_CLOCK_CUSTOM_TYPE,
	HIDDEN_RECALL_CUSTOM_TYPE,
	HIDDEN_SESSION_CONTEXT_CUSTOM_TYPE,
]);

export const OMP_LIFECYCLE_CONFIG: LifecycleConfig = {
	harness: HARNESS,
	runtimePath: RUNTIME_PATH,
	writeTimeout: WRITE_TIMEOUT,
	promptSubmitTimeout: resolvePromptSubmitTimeoutMs(readTrimmedRuntimeEnv(PROMPT_SUBMIT_TIMEOUT_ENV)),
	excludedCustomTypes: EXCLUDED_CUSTOM_TYPES,
	sessionStartTimeout: () =>
		resolveSessionStartTimeoutMs(
			readTrimmedRuntimeEnv(SESSION_START_TIMEOUT_ENV) ?? readTrimmedRuntimeEnv(FETCH_TIMEOUT_ENV),
		),
	staticFallback: (reason: "offline" | "timeout"): string => {
		const signetPath = resolveWorkspacePath({
			env: { ...process.env, SIGNET_PATH: readTrimmedRuntimeEnv("SIGNET_PATH") },
			strict: false,
		}).path;
		if (reason === "timeout") {
			return readStaticIdentity(signetPath, STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS) ?? "";
		}
		return readStaticIdentity(signetPath) ?? "";
	},
};
