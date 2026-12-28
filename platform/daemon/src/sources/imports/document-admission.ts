import type { ChangedRows, DocumentAdmission, DomainRequests } from "@signet/core-binding";
import type { WriteAuthor } from "../../auth/audit-owner";
import type { DbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { type ReadScope, scopeReader } from "../../recall/scope/read-scope";

export type DocumentSource =
	| { readonly sourceType: "text"; readonly url: null; readonly content: string }
	| { readonly sourceType: "url"; readonly url: string; readonly content: null };

export interface DocumentAdmissionInput {
	readonly id: string;
	readonly source: DocumentSource;
	readonly agentId: string;
	readonly project: string | null;
	readonly author: WriteAuthor;
	readonly scope: ReadScope;
	readonly writeScope: {
		readonly agentId: string;
		readonly sessionKey: string | null;
		readonly sourceId: string;
	};
	readonly contentType: string | null;
	readonly title: string | null;
	readonly connectorId: string | null;
	readonly metadataJson: string | null;
}

export function decodeDocumentSource(body: Record<string, unknown>): DocumentSource | { readonly error: string } {
	if (body.source_type === "text")
		return typeof body.content === "string"
			? { sourceType: "text", url: null, content: body.content }
			: { error: "content is required for text source_type" };
	if (body.source_type === "url")
		return typeof body.url === "string"
			? { sourceType: "url", url: body.url, content: null }
			: { error: "url is required for url source_type" };
	if (body.source_type === "file")
		return {
			error: "source_type file is not supported; import files with POST /api/sources/import or `signet org import`",
		};
	return { error: "source_type must be text or url" };
}

export async function admitDocument(
	accessor: DbAccessor,
	input: DocumentAdmissionInput,
	attemptCap: number,
): Promise<DocumentAdmission> {
	const now = new Date().toISOString();
	const deadlineMs = 10_000;
	const scope = { ...scopeReader(input.scope), now };
	const payload: DomainRequests["job.admitDocument"] = {
		requestId: input.id,
		now,
		deadlineMs,
		actor: { kind: "principal", principal: scope.principal },
		target: {
			kind: "agent",
			scope: {
				agentId: input.agentId,
				project: input.project,
				compartmentId: null,
				sessionKey: input.writeScope.sessionKey,
			},
		},
		input: {
			input: {
				id: input.id,
				source: input.source,
				title: input.title,
				connectorId: input.connectorId,
				contentType: input.contentType,
				metadataJson: input.metadataJson,
				author: input.author,
				writeScope: input.writeScope,
				scope,
				attemptCap,
			},
		},
	};
	const owner = await getDbOwnerForAccessor(accessor);
	return await owner.submit<DocumentAdmission>(
		{ kind: "domain", ownerKind: "document_admission", command: { op: "job.admitDocument", payload } },
		{ operation: "documents.admit", lane: "write", deadlineMs, estimatedWorkUnits: 2 },
	).result;
}

export async function deleteDocument(
	accessor: DbAccessor,
	payload: DomainRequests["job.deleteDocument"],
): Promise<ChangedRows> {
	const owner = await getDbOwnerForAccessor(accessor);
	return await owner.submit<ChangedRows>(
		{ kind: "domain", ownerKind: "domain_job", command: { op: "job.deleteDocument", payload } },
		{ operation: "documents.delete", lane: "write", deadlineMs: payload.deadlineMs, estimatedWorkUnits: 8 },
	).result;
}
