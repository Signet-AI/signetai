import { randomUUID } from "node:crypto";
import type {
	AssertionOutcome,
	DomainCommand,
	DomainWriteHeader,
	EpistemicAssertion,
	ReadLimits,
} from "@signet/core-binding";
import { isAgentWriteFenced } from "../../agents/identity/removal";
import { DbOwnerError } from "../../db/owner/errors";
import { getDbOwner } from "../../db/owner/runtime";
import { scopeReader, type ReadScope } from "../../recall/scope/read-scope";

const DEADLINE_MS = 5_000;
const REFUSAL_STATUS = { invalid: 400, forbidden: 403, notFound: 404, conflict: 409 } as const;

type AssertionCommand = Extract<
	DomainCommand,
	{
		op:
			| "ontology.createAssertion"
			| "ontology.linkAssertion"
			| "ontology.archiveAssertion"
			| "ontology.supersedeAssertion";
	}
>;

export class OntologyAssertionError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409,
	) {
		super(message);
		this.name = "OntologyAssertionError";
	}
}

export function requireOwnObserver(agentId: string, observerId: string | undefined): void {
	const observer = observerId?.trim();
	if (observer && observer !== agentId)
		throw new OntologyAssertionError(
			"observer_id must match the authorized agent scope; arbitrary peer observers are not enabled",
			403,
		);
}

export function assertedAtInstant(value: string | undefined): string | undefined {
	const parsed = value === undefined ? Number.NaN : Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

export async function writeAssertion(
	scope: ReadScope,
	agentId: string,
	make: (header: DomainWriteHeader, limits: ReadLimits) => AssertionCommand,
): Promise<EpistemicAssertion> {
	const { principal, requestedReach, projects, restrictions } = scopeReader(scope);
	const command = make(
		{
			requestId: randomUUID(),
			now: new Date().toISOString(),
			deadlineMs: DEADLINE_MS,
			actor: { kind: "principal", principal },
			target: { kind: "agent", scope: { agentId, project: null, compartmentId: null, sessionKey: null } },
		},
		{ requestedReach, projects, restrictions },
	);
	const owner = await getDbOwner();
	try {
		const outcome = await owner.submit<AssertionOutcome>(
			{ kind: "domain", ownerKind: "ontology_write", command },
			{ lane: "write", operation: command.op, deadlineMs: DEADLINE_MS },
		).result;
		if (outcome.status === "saved") return outcome.value;
		throw new OntologyAssertionError(outcome.value.message, REFUSAL_STATUS[outcome.value.kind]);
	} catch (error) {
		if (error instanceof DbOwnerError && error.code === "AUTHORITY_CHANGED" && (await isAgentWriteFenced(agentId)))
			throw new OntologyAssertionError("agent_write_fenced", 409);
		throw error;
	}
}
