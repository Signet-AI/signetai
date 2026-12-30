import { redactCredentials } from "@signet/core";
import { knowledgeReadDb, readKnowledgeTranscript } from "../../ontology/graph/hygiene";
import { copyText } from "../../transcripts/store/transcript-copy";
import type { ReadScope } from "../scope/read-scope";

export async function readCopiedNode<
	Node extends { readonly content: string; readonly sourceType: string | null; readonly sessionKey: string | null },
>(node: Node, agentId: string, scope: ReadScope, limit?: number): Promise<Node> {
	if (node.sourceType !== "transcript" || node.content !== "" || !node.sessionKey) return node;
	const session = await readKnowledgeTranscript(knowledgeReadDb(scope), agentId, [node.sessionKey], "updated", limit);
	return session ? { ...node, content: redactCredentials(copyText("summary", session.content)) } : node;
}
