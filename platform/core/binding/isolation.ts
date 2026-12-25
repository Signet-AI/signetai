import { pure, type CoreHandle } from "./index.ts";
import type * as Wire from "./generated/index.ts";

export interface IsolationRequests {
	readonly "scope.resolveWrite": Wire.ScopeResolveWriteRequest;
	readonly "content.read": Wire.ContentReadRequest;
	readonly "content.publicResponse": Wire.ContentPublicResponseRequest;
	readonly "content.redactPointers": Wire.ContentRedactPointersRequest;
	readonly "classification.read": Wire.ClassificationReadRequest;
	readonly "classification.mutate": Wire.ClassificationMutateRequest;
	readonly "classification.import": Wire.ClassificationImportRequest;
	readonly "classification.reconcileSupersede": Wire.ClassificationReconcileSupersedeRequest;
	readonly "index.project": Wire.IndexProjectRequest;
	readonly "index.vectorRepairNeeded": Wire.IndexVectorRepairNeededRequest;
	readonly "fts.partition": Wire.FtsPartitionRequest;
	readonly "search.keyword": Wire.SearchKeywordRequest;
	readonly "search.vector": Wire.SearchVectorRequest;
	readonly "search.hybrid": Wire.SearchHybridRequest;
}

export interface IsolationResponses {
	readonly "scope.resolveWrite": Wire.LogSubject;
	readonly "content.read": Wire.ContentReadResponse;
	readonly "content.publicResponse": Wire.ProjectedValue;
	readonly "content.redactPointers": Wire.RedactedValue;
	readonly "classification.read": Wire.ClassificationReadResponse;
	readonly "classification.mutate": Wire.ClassificationMutateResponse;
	readonly "classification.import": Wire.ClassificationImportResponse;
	readonly "classification.reconcileSupersede": Wire.ClassificationReconcileSupersedeResponse;
	readonly "index.project": Wire.IndexProjectResponse;
	readonly "index.vectorRepairNeeded": boolean;
	readonly "fts.partition": Wire.FtsPartitionResponse;
	readonly "search.keyword": Wire.SearchKeywordResponse;
	readonly "search.vector": Wire.SearchVectorResponse;
	readonly "search.hybrid": Wire.SearchHybridResponse;
}

export type IsolationCommand = {
	[K in Wire.IsolationOperation]: { readonly op: K; readonly payload: IsolationRequests[K] };
}[Wire.IsolationOperation];

export function isolationCall<K extends Wire.IsolationOperation>(
	handle: CoreHandle,
	op: K,
	payload: IsolationRequests[K],
): IsolationResponses[K] {
	const requestId = "requestId" in payload ? payload.requestId : undefined;
	return handle.call<IsolationResponses[K]>(op, payload, requestId);
}

export function isolationCommand(handle: CoreHandle, command: IsolationCommand): unknown {
	const requestId = "requestId" in command.payload ? command.payload.requestId : undefined;
	return handle.call<unknown>(command.op, command.payload, requestId);
}

export function redactUnreferencedPointers(
	value: Wire.JsonValue,
	organizationMode: boolean,
): Wire.RedactedValue | null {
	return pure("content.redactUnreferenced", { value, organizationMode });
}

export function redactUnreferencedJson(body: string, organizationMode: boolean): Wire.RedactedValue | null {
	return pure("content.redactUnreferencedJson", { body, organizationMode });
}

export interface PolicyResults {
	readonly checkPermission: Wire.PolicyDecisionResult;
	readonly checkScope: Wire.PolicyDecisionResult;
	readonly admitCredential: Wire.PolicyDecisionResult;
	readonly rolePermissions: readonly Wire.IsolationPermission[];
	readonly agentPolicy: Wire.AgentPolicyResult;
}

export function isolationPolicy<K extends Wire.PolicyQuery["op"]>(
	query: Extract<Wire.PolicyQuery, { readonly op: K }>,
): PolicyResults[K] {
	return pure<PolicyResults[K]>("isolation.policy", query);
}

export function storedSessionBinding(stored: Wire.StoredSessionCeilings): Wire.SessionBindingOutcome {
	return pure<Wire.SessionBindingOutcome>("isolation.session_binding", stored);
}
