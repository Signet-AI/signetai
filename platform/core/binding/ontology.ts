import { randomUUID } from "node:crypto";
import { coreCall, pure } from "./index.ts";
import type {
	ContradictionRisk,
	OntologyEffect,
	OntologyEffectRequest,
	ReconcileContradictions,
	RecordContradictions,
	ReviewSourceClaims,
} from "./generated/index.ts";

function apply<T>(db: object, effect: OntologyEffect): T {
	const request: OntologyEffectRequest = {
		requestId: `bridge_${randomUUID()}`,
		now: new Date().toISOString(),
		effect,
	};
	return coreCall(db, "ontology.effect", request);
}

export function contradictionRisk(candidate: string, existing: string): ContradictionRisk {
	return pure("ontology.contradictionRisk", { candidate, existing });
}

export function recordContradictionsInTx(db: object, input: RecordContradictions): readonly string[] {
	return apply(db, { op: "recordContradictions", input });
}

export function reconcileContradictionsInTx(db: object, input: ReconcileContradictions): number {
	return apply(db, { op: "reconcileContradictions", input });
}

export function reviewSourceClaimsInTx(db: object, input: ReviewSourceClaims): number {
	return apply(db, { op: "reviewSourceClaims", input });
}
