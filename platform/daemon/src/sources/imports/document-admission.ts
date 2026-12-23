import type { WriteAuthor } from "../../auth/audit-owner";
import type { DbAccessor } from "../../db/owner/accessor";
import { admitDocumentInTx } from "../../db/owner/helpers";
import { runDbOwnerDomainOperation } from "../../db/owner/runtime";
import type { ReadScope } from "../../recall/scope/read-scope";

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
	readonly compartment: { readonly exists: boolean; readonly id: number | null };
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

export interface DocumentAdmissionResult {
	readonly deduplicated: boolean;
	readonly id: string;
	readonly status: string;
	readonly jobId?: string;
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

export function admitDocument(accessor: DbAccessor, input: DocumentAdmissionInput): Promise<DocumentAdmissionResult> {
	return runDbOwnerDomainOperation(accessor, {
		runInline: (access) => access.write((db) => admitDocumentInTx(db, input)),
		runWithOwner: (owner) =>
			owner.submit<DocumentAdmissionResult>(
				{ kind: "document_admission", input },
				{ operation: "documents.admit", lane: "write", deadlineMs: 10_000, estimatedWorkUnits: 2 },
			).result,
	});
}
