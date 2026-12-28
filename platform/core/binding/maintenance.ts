import type { CoreHandle } from "./index.ts";
import type * as Wire from "./generated/index.ts";

export interface MaintenanceRequests {
	readonly "offline.inspect": Wire.OfflineInspectRequest;
	readonly "offline.vectorInspect": Wire.OfflineVectorInspectRequest;
	readonly "offline.importOpen": Wire.OfflineImportOpenRequest;
	readonly "offline.importChunk": Wire.OfflineImportChunkRequest;
	readonly "offline.importCommit": Wire.OfflineImportCommitRequest;
	readonly "offline.importAbort": Wire.OfflineImportAbortRequest;
	readonly "offline.importLogChunk": Wire.OfflineImportLogChunkRequest;
	readonly "offline.exportPage": Wire.OfflineExportPageRequest;
	readonly "offline.exportOpen": Wire.OfflineExportOpenRequest;
	readonly "offline.exportClose": Wire.OfflineExportCloseRequest;
	readonly "index.admissionRepairStep": Wire.IndexAdmissionRepairStepRequest;
	readonly "integrity.check": Wire.IntegrityCheckRequest;
	readonly "integrity.step": Wire.IntegrityStepRequest;
	readonly "integrity.checkpointGet": Wire.IntegrityCheckpointGetRequest;
	readonly "integrity.checkpointAttempt": Wire.IntegrityCheckpointAttemptRequest;
	readonly "integrity.checkpointTerminal": Wire.IntegrityCheckpointTerminalRequest;
	readonly "integrity.checkpointResolveParked": Wire.IntegrityCheckpointResolveParkedRequest;
	readonly "integrity.fullCheck": Wire.IntegrityFullCheckRequest;
	readonly "integrity.telemetryRepair": Wire.IntegrityTelemetryRepairRequest;
	readonly "recovery.startupStep": Wire.RecoveryStartupStepRequest;
	readonly "recovery.agentPurgeCheckpoints": { readonly principal: Wire.MaintenancePrincipal };
	readonly "recovery.agentPurgeRetryPlan": {
		readonly principal: Wire.IsolationPrincipal;
		readonly agentId: string;
		readonly now: string;
	};
	readonly "telemetry.cliEnqueue": Wire.TelemetryCliEnqueueRequest;
	readonly "telemetry.cliClaim": Wire.TelemetryCliClaimRequest;
	readonly "telemetry.cliFinish": Wire.TelemetryCliFinishRequest;
	readonly "storage.snapshot": Wire.StorageSnapshotRequest;
}

export interface MaintenanceResponses {
	readonly "offline.inspect": Wire.OfflineInspectResponse;
	readonly "offline.vectorInspect": Wire.OfflineVectorInspectResponse;
	readonly "offline.importOpen": Wire.OfflineImportOpenResponse;
	readonly "offline.importChunk": Wire.OfflineImportBundleResponse;
	readonly "offline.importCommit": Wire.OfflineImportBundleResponse;
	readonly "offline.importAbort": Wire.OfflineImportAbortResponse;
	readonly "offline.importLogChunk": Wire.OfflineImportLogChunkResponse;
	readonly "offline.exportPage": Wire.OfflineExportPageResponse;
	readonly "offline.exportOpen": Wire.OfflineExportOpenResponse;
	readonly "offline.exportClose": Wire.OfflineExportCloseResponse;
	readonly "index.admissionRepairStep": Wire.IndexAdmissionRepairStepResponse;
	readonly "integrity.check": Wire.IntegrityCheckResponse;
	readonly "integrity.step": Wire.IntegrityStepResponse;
	readonly "integrity.checkpointGet": Wire.IntegrityCheckpointGetResponse;
	readonly "integrity.checkpointAttempt": Wire.IntegrityCheckpointAttemptResponse;
	readonly "integrity.checkpointTerminal": Wire.IntegrityCheckpointTerminalResponse;
	readonly "integrity.checkpointResolveParked": Wire.IntegrityCheckpointResolveParkedResponse;
	readonly "integrity.fullCheck": Wire.IntegrityFullCheckResponse;
	readonly "integrity.telemetryRepair": Wire.IntegrityTelemetryRepairResponse;
	readonly "recovery.startupStep": Wire.RecoveryStartupStepResponse;
	readonly "recovery.agentPurgeCheckpoints": readonly (Pick<Wire.PurgeStatus, "jobId" | "generation" | "cursor"> & {
		readonly agentId: string;
	})[];
	readonly "recovery.agentPurgeRetryPlan":
		| (Pick<Wire.PurgeStatus, "jobId" | "phase"> & { readonly removeRoster: boolean })
		| null;
	readonly "telemetry.cliEnqueue": Wire.TelemetryCliEnqueueResponse;
	readonly "telemetry.cliClaim": Wire.TelemetryCliClaimResponse;
	readonly "telemetry.cliFinish": Wire.TelemetryCliFinishResponse;
	readonly "storage.snapshot": Wire.StorageSnapshotResponse;
}

export type MaintenanceOperation = keyof MaintenanceRequests;
export type MaintenanceCommand = {
	[K in MaintenanceOperation]: { readonly op: K; readonly payload: MaintenanceRequests[K] };
}[MaintenanceOperation];
export type MaintenanceMutation = {
	[K in MaintenanceOperation]: MaintenanceRequests[K] extends { readonly requestId: string } ? K : never;
}[MaintenanceOperation];

export function maintenanceCall<K extends MaintenanceOperation>(
	handle: CoreHandle,
	op: K,
	payload: MaintenanceRequests[K],
	admission?: Wire.OwnerAdmission,
): MaintenanceResponses[K] {
	const requestId = "requestId" in payload ? payload.requestId : undefined;
	return handle.call<MaintenanceResponses[K]>(op, payload, requestId, admission);
}

export interface MaintenanceClient {
	call<K extends MaintenanceOperation>(op: K, payload: MaintenanceRequests[K]): Promise<MaintenanceResponses[K]>;
}

export interface OfflineCoreHost extends MaintenanceClient {
	readonly mode: "online" | "offline";
	readonly epoch: number;
	initialize(now: string): Promise<Wire.MigrateResult>;
	close(): Promise<void>;
}

export interface OfflineCoreHostOptions {
	readonly workspace: string;
	readonly principal: Wire.MaintenancePrincipal;
	readonly access: "read" | "write" | "currentWrite" | "repairRead" | "repairWrite";
	readonly online: "prefer" | "refuse";
	readonly now: string;
	readonly networkFilesystem: boolean;
	readonly resourceIdleMs?: number;
}

export type OpenOfflineCoreHost = (options: OfflineCoreHostOptions) => Promise<OfflineCoreHost>;

export interface ImportLogRunInput {
	readonly agentId: string;
	readonly authorUserId: string | null;
	readonly file: string;
	readonly date: string;
	readonly text: string;
	readonly sourceHash: string;
	readonly principal: Wire.MaintenancePrincipal;
}

export interface ImportLogRunResult {
	readonly imported: number;
	readonly skipped: number;
	readonly failed: number;
	readonly errors: readonly string[];
}

export type ImportLogRunner = (host: OfflineCoreHost, input: ImportLogRunInput) => Promise<ImportLogRunResult>;
