import { loadSourcesConfig } from "@signet/core";
import type { WriteAuthor } from "../../auth/audit-owner";
import type { IsolationPrincipal } from "@signet/core-binding";
import { importClassification } from "../../memory/classifications/classifications";

export async function resolveImportSourceIdentity(input: {
	readonly agentId: string;
	readonly contentHash: string;
	readonly author: WriteAuthor;
	readonly principal: IsolationPrincipal;
	readonly classificationId?: string;
	readonly jobId?: string;
	readonly workspaceRoot?: string;
	readonly newGeneration?: boolean;
}) {
	const sources = loadSourcesConfig(input.workspaceRoot).sources;
	const legacySources = sources
		.filter(
			(source) =>
				source.kind === "import" &&
				source.providerSettings?.contentRegistry !== true &&
				source.providerSettings?.contentHash === input.contentHash &&
				(source.providerSettings?.agentId === input.agentId ||
					(input.author.userId === null && source.providerSettings?.agentId === undefined)),
		)
		.map((source) => ({
			id: source.id,
			authorUserId: source.writeIdentity?.authorUserId ?? null,
			authorCredential: source.writeIdentity?.authorCredential ?? "system",
			createdAt: source.createdAt,
		}));
	const response = await importClassification({
		op: "import-identity",
		principal: input.principal,
		agentId: input.agentId,
		classificationId: input.classificationId ?? null,
		jobId: input.jobId ?? null,
		contentHash: input.contentHash,
		newGeneration: input.newGeneration === true,
		legacySources,
	});
	if (response.op !== "import-identity") throw new Error("classification_response_mismatch");
	const identity = response.result;
	return {
		classificationKey: identity.classificationKey,
		duplicate: sources.find((source) => source.id === identity.duplicateSourceId),
		sourceId: identity.sourceId,
	};
}
