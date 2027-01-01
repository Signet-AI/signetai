import type { GraphRead, GraphReadResponse } from "@signet/core-binding";
import type { DbOwnerClient } from "../../db/owner/client";
import { DB_OWNER_READ_DEADLINE_MS, getDbOwner, submitWithAdmission } from "../../db/owner/runtime";
import type { DbOwnerSqlOptions } from "../../db/owner/sql";
import { scopeReader, type ReadScope } from "../../recall/scope/read-scope";

type GraphReadOp = GraphRead["op"];
type GraphReadResults = { readonly [R in GraphReadResponse as R["op"]]: R["result"] };
interface GraphReadAnswer {
	readonly op: string;
	readonly result: unknown;
}

function answered<K extends GraphReadOp>(
	response: GraphReadAnswer,
	op: K,
): response is { readonly op: K; readonly result: GraphReadResults[K] } {
	return response.op === op;
}

export async function graphRead<K extends GraphReadOp>(
	scope: ReadScope,
	read: Extract<GraphRead, { readonly op: K }>,
	options: Partial<DbOwnerSqlOptions> & { readonly owner?: DbOwnerClient } = {},
): Promise<GraphReadResults[K]> {
	const { owner = await getDbOwner(), ...submit } = options;
	const response = await submitWithAdmission<GraphReadAnswer>(
		owner,
		{ kind: "graph_read", command: { op: "graph.read", payload: { reader: scopeReader(scope), read } } },
		{ operation: `graph.read.${read.op}`, deadlineMs: DB_OWNER_READ_DEADLINE_MS, lane: "read", ...submit },
	);
	if (!answered(response, read.op)) throw new Error(`graph.read answered ${response.op} for ${read.op}`);
	return response.result;
}
