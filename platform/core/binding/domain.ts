import { coreCall, type CoreHandle } from "./index.ts";
import type * as Wire from "./generated/index.ts";

type WireOperation = Wire.DomainReadOperation | Wire.DomainWriteOperation;

type DomainPayload<K extends Wire.DomainOperation> = Extract<WireOperation, { readonly op: K }>["input"];

export type DomainRequests = {
	[K in Wire.DomainOperation]: (K extends Wire.DomainWriteOperation["op"]
		? Wire.DomainWriteHeader
		: Wire.DomainReadHeader) & {
		readonly input: DomainPayload<K>;
	};
};

export type DomainCommand = {
	[K in Wire.DomainOperation]: { readonly op: K; readonly payload: DomainRequests[K] };
}[Wire.DomainOperation];

export function domainCall<K extends Wire.DomainOperation>(
	handle: CoreHandle,
	op: K,
	payload: DomainRequests[K],
	admission?: Wire.OwnerAdmission,
): Wire.DomainResponses[K] {
	const requestId = "requestId" in payload ? payload.requestId : undefined;
	const { input, ...header } = payload;
	return handle.call<Wire.DomainResponses[K]>(op, { ...header, operation: { op, input } }, requestId, admission);
}

export function domainCommand(handle: CoreHandle, command: DomainCommand, admission: Wire.OwnerAdmission): unknown {
	return domainCall(handle, command.op, command.payload, admission);
}

export interface DomainParentResponses {
	readonly "capture.requeueQuarantined": Wire.JobRepairResult;
	readonly "capture.replayLiveTurn": Wire.LiveTurnOutcome | null;
	readonly "capture.openLiveTurn": Wire.LiveTurnStorage;
	readonly "capture.commitLiveTurn": number;
	readonly "capture.holdLiveTurns": number;
	readonly "capture.finish": number;
	readonly "job.cancel": Wire.JobRepairResult;
	readonly "job.requeue": Wire.JobRepairResult;
	readonly "job.prune": Wire.JobRepairResult;
	readonly "memory.applySemanticEffect": Wire.MemoryRevision;
	readonly "memory.answerReflection": boolean;
	readonly "memory.insert": Wire.MemoryRevision;
	readonly "memory.forget": Wire.MemoryMutationResult;
	readonly "memory.supersede": Wire.MemoryMutationResult;
	readonly "memory.recordAccess": Wire.ChangedRows;
	readonly "memory.setEmbeddingModel": Wire.ChangedRows;
	readonly "memory.historyAppend": Wire.ChangedRows;
	readonly "memory.workspaceRepairAudit": Wire.ChangedRows;
	readonly "memory.repairEmbeddings": Wire.RepairEmbeddingsResult;
	readonly "memory.stageEmbeddings": Wire.ChangedRows;
	readonly "memory.commitCompaction": boolean;
	readonly "lineage.link": Wire.ChangedRows;
	readonly "lineage.invalidateProposal": Wire.ChangedRows;
	readonly "lineage.invalidateImportedSource": Wire.ChangedRows;
	readonly "lineage.sessionFeedback": readonly string[];
	readonly "lineage.temporal": Wire.ChangedRows;
	readonly "lineage.deleteSource": Wire.DomainProgress;
	readonly "lineage.detachTranscript": Wire.DomainProgress;
	readonly "memory.purge": Wire.ChangedRows;
	readonly "memory.purgeAuthoredPage": Wire.AuthoredPurgeProgress;
	readonly "memory.purgeCold": Wire.ChangedRows;
	readonly "lineage.purgeSummary": Wire.ChangedRows;
	readonly "head.finalizeDreaming": Wire.HeadRevision | null;
	readonly "head.upsertThread": Wire.ChangedRows;
	readonly "head.unlinkThread": Wire.ChangedRows;
	readonly "job.enqueueHints": Wire.JobAdmission;
	readonly "job.applyDocumentChunk": Wire.MemoryRevision;
	readonly "job.purgeDocument": Wire.DomainProgress;
	readonly "job.cancelBoardProjection": Wire.ChangedRows;
	readonly "capture.purgeSession": Wire.DomainProgress;
}

export function domainParentCall<Op extends Wire.DomainParentOperation["op"]>(
	connection: object,
	op: Op,
	header: Wire.DomainWriteHeader,
	input: Extract<Wire.DomainParentOperation, { readonly op: Op }>["input"],
): DomainParentResponses[Op] {
	return coreCall(connection, "domain.parent", { header, operation: { op, input } });
}
