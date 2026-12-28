import type { CoreHandle } from "./index.ts";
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

export interface DomainResponses {
	readonly "memory.remember": Wire.MemorySaved;
	readonly "memory.modify": Wire.MemoryRevision;
	readonly "memory.forget": Wire.MemoryRevision;
	readonly "memory.recover": Wire.MemoryRevision;
	readonly "memory.supersede": Wire.MemoryRevision;
	readonly "memory.recordAccess": Wire.ChangedRows;
	readonly "memory.applyEmbedding": Wire.ChangedRows;
	readonly "memory.deduplicate": Wire.ChangedRows;
	readonly "memory.forgetStaleBatch": Wire.ChangedRows;
	readonly "memory.setEmbeddingModel": Wire.ChangedRows;
	readonly "memory.retireLegacyExtraction": Wire.DomainProgress;
	readonly "memory.answerReflection": Wire.MemoryRevision;
	readonly "lineage.invalidate": Wire.ChangedRows;
	readonly "lineage.recordSessionCandidates": Wire.ChangedRows;
	readonly "lineage.trackFts": Wire.ChangedRows;
	readonly "lineage.sessionFeedback": Wire.ChangedRows;
	readonly "memory.saveAggregate": Wire.MemorySaved;
	readonly "memory.commitCompaction": Wire.MemoryRevision;
	readonly "memory.purgeAuthoredPage": Wire.AuthoredPurgeProgress;
	readonly "head.commit": Wire.HeadRevision;
	readonly "head.read": Wire.HeadRevision | null;
	readonly "head.inspect": Wire.HeadInspection | null;
	readonly "head.publicationPlan": Wire.HeadRevision | null;
	readonly "head.ackPublication": Wire.ChangedRows;
	readonly "agent.setArchived": Wire.AgentArchive;
	readonly "agent.archiveAndRemove": Wire.AgentArchive;
	readonly "agent.purgeBegin": Wire.PurgeProgress;
	readonly "agent.purgeNext": Wire.PurgeProgress;
	readonly "agent.purgeFinish": Wire.PurgeProgress;
	readonly "agent.purgeFail": Wire.PurgeProgress;
	readonly "agent.purgeStatus": Wire.PurgeProgress | null;
	readonly "memory.retentionPage": Wire.DomainProgress;
	readonly "job.admitDocument": Wire.DocumentAdmission;
	readonly "job.leaseDocument": Wire.DocumentLease | null;
	readonly "job.advanceDocument": Wire.ChangedRows;
	readonly "job.applyDocumentChunk": Wire.MemoryRevision;
	readonly "job.settleDocument": Wire.JobSettlement;
	readonly "job.deleteDocument": Wire.ChangedRows;
	readonly "job.enqueueHints": Wire.JobAdmission;
	readonly "job.leaseHints": Wire.HintLease | null;
	readonly "job.renewHints": Wire.ChangedRows;
	readonly "job.settleHints": Wire.JobSettlement;
	readonly "job.releaseHints": Wire.JobSettlement;
	readonly "job.failHints": Wire.JobSettlement;
	readonly "job.recoverHints": Wire.DomainProgress;
	readonly "job.cancel": Wire.DomainProgress;
	readonly "job.requeue": Wire.DomainProgress;
	readonly "job.prune": Wire.DomainProgress;
	readonly "job.leaseBoardProjection": Wire.BoardLease | null;
	readonly "job.applyBoardRecipient": Wire.ChangedRows;
	readonly "job.settleBoardProjection": Wire.JobSettlement;
	readonly "job.recoverBoardProjections": Wire.DomainProgress;
	readonly "capture.lease": Wire.CaptureLease | null;
	readonly "capture.enqueue": Wire.JobAdmission;
	readonly "capture.enqueueHook": Wire.JobAdmission;
	readonly "capture.recordLivePrompt": Wire.JobAdmission;
	readonly "capture.promote": Wire.DomainProgress;
	readonly "capture.scheduleLiveIndex": Wire.JobAdmission;
	readonly "capture.dropConflictingTurn": Wire.ChangedRows;
	readonly "capture.recover": Wire.DomainProgress;
	readonly "capture.settleUpload": Wire.DomainProgress;
	readonly "capture.requeueQuarantined": Wire.DomainProgress;
	readonly "capture.retryDead": Wire.JobSettlement;
	readonly "capture.commitLiveTurn": Wire.JobSettlement;
	readonly "capture.finish": Wire.JobSettlement;
	readonly "capture.fail": Wire.JobSettlement;
	readonly "capture.release": Wire.JobSettlement;
	readonly "capture.drop": Wire.JobSettlement;
	readonly "capture.defer": Wire.JobSettlement;
	readonly "capture.scrub": Wire.DomainProgress;
}

export type DomainCommand = {
	[K in Wire.DomainOperation]: { readonly op: K; readonly payload: DomainRequests[K] };
}[Wire.DomainOperation];

export function domainCall<K extends Wire.DomainOperation>(
	handle: CoreHandle,
	op: K,
	payload: DomainRequests[K],
	admission?: Wire.OwnerAdmission,
): DomainResponses[K] {
	const requestId = "requestId" in payload ? payload.requestId : undefined;
	const { input, ...header } = payload;
	return handle.call<DomainResponses[K]>(op, { ...header, operation: { op, input } }, requestId, admission);
}

export function domainCommand(handle: CoreHandle, command: DomainCommand, admission: Wire.OwnerAdmission): unknown {
	return domainCall(handle, command.op, command.payload, admission);
}
