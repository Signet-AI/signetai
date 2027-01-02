import type {
	AssertionDraft,
	AssertionFilter,
	ContradictionFilter,
	EpistemicAssertion,
	EpistemicAssertions,
	OntologyContradiction,
	OntologyContradictions,
} from "@signet/core-binding";
import type { ReadScope } from "../src/recall/scope/read-scope";
import { assertedAtInstant, writeAssertion } from "../src/ontology/claims/assertions";
import { graphRead } from "../src/ontology/graph/graph-read";

export interface AssertionFixture extends Partial<Omit<AssertionDraft, "evidence">> {
	readonly agentId: string;
	readonly readScope?: ReadScope;
	readonly content: string;
	readonly evidence?: readonly unknown[];
}

interface AssertionTarget {
	readonly agentId: string;
	readonly readScope?: ReadScope;
	readonly id: string;
}

export function restrictedScope(agentId: string, compartments: readonly number[] = []): ReadScope {
	return {
		reach: { kind: "own", agentId },
		compartments,
		projects: null,
		source: {
			reader: {
				principal: { kind: "local" },
				requestedReach: { kind: "own", agentId },
				projects: null,
				restrictions: { compartments: [...compartments] },
				now: new Date().toISOString(),
			},
		},
	};
}

function draft({ agentId: _agent, readScope: _scope, ...input }: AssertionFixture): AssertionDraft {
	return {
		...input,
		predicate: input.predicate ?? "",
		assertedAt: assertedAtInstant(input.assertedAt),
		evidence: JSON.stringify(input.evidence ?? []),
		createdBy: input.createdBy ?? "operator",
	};
}

export function createAssertion(input: AssertionFixture): Promise<EpistemicAssertion> {
	const scope = input.readScope ?? restrictedScope(input.agentId);
	return writeAssertion(scope, input.agentId, (header, reader) => ({
		op: "ontology.createAssertion",
		payload: { ...header, input: { reader, assertion: draft(input) } },
	}));
}

export function linkAssertion(input: AssertionTarget & { readonly attributeId: string }): Promise<EpistemicAssertion> {
	const scope = input.readScope ?? restrictedScope(input.agentId);
	return writeAssertion(scope, input.agentId, (header, reader) => ({
		op: "ontology.linkAssertion",
		payload: { ...header, input: { reader, id: input.id, attributeId: input.attributeId } },
	}));
}

export function archiveAssertion(
	input: AssertionTarget & { readonly actor: string; readonly reason?: string },
): Promise<EpistemicAssertion> {
	const scope = input.readScope ?? restrictedScope(input.agentId);
	return writeAssertion(scope, input.agentId, (header, reader) => ({
		op: "ontology.archiveAssertion",
		payload: { ...header, input: { reader, id: input.id, archivedBy: input.actor, reason: input.reason } },
	}));
}

export function supersedeAssertion({
	oldAssertionId: id,
	...replacement
}: AssertionFixture & { readonly oldAssertionId: string }): Promise<EpistemicAssertion> {
	const scope = replacement.readScope ?? restrictedScope(replacement.agentId);
	return writeAssertion(scope, replacement.agentId, (header, reader) => ({
		op: "ontology.supersedeAssertion",
		payload: { ...header, input: { reader, id, replacement: draft(replacement) } },
	}));
}

type Listed<Filter, Status> = Omit<Filter, "limit" | "offset" | "status"> & { readonly status?: Status | "all" };

export function listAssertions(
	{ status = "active", ...filter }: Listed<AssertionFilter, NonNullable<AssertionFilter["status"]>>,
	scope: ReadScope,
): Promise<EpistemicAssertions> {
	return graphRead(scope, {
		op: "assertions",
		...filter,
		status: status === "all" ? undefined : status,
		limit: 50,
		offset: 0,
	});
}

export function getAssertion(
	target: { readonly agentId: string; readonly id: string },
	scope: ReadScope,
): Promise<EpistemicAssertion | null> {
	return graphRead(scope, { op: "assertion", ...target });
}

export function listContradictions(
	{ status = "active", ...filter }: Listed<ContradictionFilter, NonNullable<ContradictionFilter["status"]>>,
	scope: ReadScope,
): Promise<OntologyContradictions> {
	return graphRead(scope, {
		op: "contradictions",
		...filter,
		status: status === "all" ? undefined : status,
		limit: 50,
		offset: 0,
	});
}

export function getContradiction(
	target: { readonly agentId: string; readonly id: string },
	scope: ReadScope,
): Promise<OntologyContradiction | null> {
	return graphRead(scope, { op: "contradiction", ...target });
}
