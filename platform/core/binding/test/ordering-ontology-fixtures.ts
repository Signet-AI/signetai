import type { AssertionDraft, ReadLimits } from "@signet/core-binding";
import { type Context, type Fixtures, payload } from "./ordering-domain-fixtures";

export function ontologyFixtures({ handle, now }: Context): Fixtures {
	const limits: ReadLimits = { requestedReach: { kind: "own", agentId: "fixture" }, projects: null };
	const replacement: AssertionDraft = {
		entityId: "ordering-entity",
		predicate: "claims",
		content: "Ordering assertion fixture",
		evidence: '[{"quote":"fixture"}]',
		createdBy: "fixture",
	};
	handle.connection().exec(
		`INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('ordering-entity','Ordering subject','ordering subject','system','fixture','${now}','${now}');
		INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,created_at,updated_at) VALUES('ordering-aspect','ordering-entity','fixture','state','state','${now}','${now}');
		INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,created_at,updated_at) VALUES('ordering-claim','ordering-aspect','fixture','attribute','open','open','active','${now}','${now}');
		INSERT INTO epistemic_assertions(id,agent_id,subject_entity_id,predicate,content,normalized_content,asserted_at,created_by,created_at,updated_at)
			VALUES('ordering-assertion','fixture','ordering-entity','believes','open','open','${now}','fixture','${now}','${now}')`,
	);
	const id = "ordering-assertion";
	return {
		"ontology.createAssertion": () =>
			payload({ op: "ontology.createAssertion", input: { limits, assertion: replacement } }),
		"ontology.linkAssertion": () =>
			payload({ op: "ontology.linkAssertion", input: { limits, id, attributeId: "ordering-claim" } }),
		"ontology.archiveAssertion": () =>
			payload({ op: "ontology.archiveAssertion", input: { limits, id, archivedBy: "fixture" } }),
		"ontology.supersedeAssertion": () =>
			payload({ op: "ontology.supersedeAssertion", input: { limits, id, replacement } }),
	};
}
