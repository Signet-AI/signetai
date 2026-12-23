export {
	isRecord,
	readRuntimeEnv,
	readTrimmedString,
	readTrimmedRuntimeEnv,
} from "./helpers.js";

export {
	clearConfiguredPiAgentDir,
	getPiConfigPath,
	hasPiSetup,
	listPiAgentDirCandidates,
	readConfiguredPiAgentDir,
	resolvePiAgentDir,
	resolvePiExtensionsDir,
	writeConfiguredPiAgentDir,
} from "./agent-dir.js";

export type {
	BaseAgentEndEvent,
	BaseAgentMessage,
	BaseExtensionContext,
	BaseReadonlySessionManager,
	BaseSessionEntry,
	BaseSessionHeader,
} from "./types.js";

export {
	buildTranscriptFromEntries,
	readSessionFileSnapshot,
	type SessionFileSnapshot,
} from "./transcript.js";

export {
	createDaemonClient,
	type DaemonClient,
	type DaemonClientConfig,
	type DaemonFetchFailure,
	type DaemonFetchResult,
	type DaemonRequestClient,
	type DaemonStatusClient,
} from "./daemon-client.js";

export {
	contextField,
	currentSessionRef,
	defaultStaticFallback,
	endCurrentSession,
	endPreviousSession,
	ensureSessionContext,
	flushPendingSessionEnds,
	recordTurnReply,
	refreshSessionStart,
	beginPromptSubmit,
	requestNotifications,
	settlePromptSubmit,
	type LifecycleConfig,
	type LifecycleDeps,
	type SessionRef,
	type SessionStartResult,
	type UserPromptSubmitResult,
} from "./lifecycle.js";

export {
	BaseSessionStateStore,
	type BaseSessionState,
	type PendingSessionEnd,
	type PendingSessionSwitch,
	type PromptRecall,
	evictOldestKey,
	MAX_ENDED_SESSIONS,
	MAX_PENDING_PER_SESSION,
	MAX_PENDING_SESSIONS,
	MAX_PENDING_SESSION_SWITCHES,
	sanitizeInject,
} from "./session-state.js";

export {
	assertLifecycleInvariants,
	assertLifecycleObservationInvariants,
	assertShutdownInvariant,
	assertSlowProviderInvariant,
	LifecycleEvidenceRecorder,
	LifecycleObservationRecorder,
	LIFECYCLE_INVARIANTS,
	emitLifecycleObservation,
	setLifecycleObservers,
	type LifecycleObservation,
	type LifecycleObservationInput,
	type LifecycleObserver,
	type LifecycleProofInput,
	type LifecycleProofResult,
	type LifecycleProviderWindow,
	type LifecycleShutdownWindow,
} from "@signet/lifecycle-proof";

export {
	createWakeWaiter,
	WAKE_DEFAULT_RETRY_MS,
	WAKE_MAX_RETRY_MS,
	WAKE_WAIT_MS,
	type WakeSessionRef,
	type WakeWaiter,
	type WakeWaiterOptions,
} from "./wake-waiter.js";

export {
	boundResources,
	boundTask,
	mutatedPaths,
	PeerContextTracker,
	PEER_MODIFIED_FILES_MAX,
	PEER_RESOURCES_MAX,
	PEER_TASK_MAX,
	type PeerContext,
	type PeerContextBase,
} from "./peer-context.js";
