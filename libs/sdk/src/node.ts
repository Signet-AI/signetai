export { resolveTarget, type ResolveTargetOptions, type ResolvedTarget, type TargetCredential } from "./node/target.js";
export {
	connectorKeyFilePath,
	ConnectorRegistry,
	readKeyFile,
	writeKeyFile,
	type ConnectorEntry,
} from "./node/registry.js";
export { LoginStore, type LoginCredential, type LoginStoreOptions, type LoginKeyring } from "./node/login.js";
export {
	DurableOutbox,
	type OutboxEntry,
	type OutboxRequest,
	type OutboxOptions,
	type OutboxStatus,
	type OutboxFlushResult,
	type FlushOptions,
} from "./node/outbox.js";
export { NodeTransport, createNodeClient, type NodeTransportOptions } from "./node/transport.js";
export { SignetOutboxAdmissionError } from "./errors.js";
export { captureRemoteSessionEnd } from "./node/capture.js";
export {
	MAX_STOP_REPLY_CHARS,
	nativeHookBoundary,
	readTurnContext,
	turnReplyText,
	type HookBoundary,
	type HookLifecycleMapping,
	type TurnContext,
} from "./hook-lifecycle.js";
export {
	atomicPrivateWrite,
	withFileLock,
	configDirectory,
	originHash,
	type StorageOptions,
} from "@signet/core/private-state";
