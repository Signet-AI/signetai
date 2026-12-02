import { contextAgentDisplayName } from "@/components/shell/agent-switcher";
import { getJSONResult } from "@/lib/api";
import type { OrganizationAgent } from "@/lib/organization";
import { type Whoami, useWhoami } from "@/lib/session";
import { useAsync } from "@/lib/use-async";

export interface AttributionSubject {
	readonly authorUserId?: string | null;
	readonly agentId?: string | null;
}

export type DescribeAttribution = (subject: AttributionSubject) => string | null;

export function useOrganizationAgents(): readonly OrganizationAgent[] | null {
	const whoami = useWhoami();
	return useAsync(
		async () =>
			whoami ? ((await getJSONResult<{ agents: OrganizationAgent[] }>("/api/agents")).data?.agents ?? null) : null,
		{ key: whoami ? "organization-agents" : undefined, intervalMs: 60_000, deps: [whoami?.user.id] },
	).data;
}

export function describeAttribution(
	whoami: Pick<Whoami, "user" | "organization">,
	agents: readonly OrganizationAgent[] | null,
	{ authorUserId, agentId }: AttributionSubject,
): string | null {
	const agent = agentId ? agents?.find((candidate) => candidate.id === agentId) : undefined;
	const agentLabel = agent
		? contextAgentDisplayName(agent, whoami.organization.name)
		: agentId === whoami.organization.agentId
			? whoami.organization.name
			: null;
	const author = !authorUserId
		? null
		: authorUserId === whoami.user.id
			? "You"
			: agent?.kind === "personal" && agent.ownerUserId === authorUserId
				? null
				: "Another person";
	const parts = [author, agentLabel].filter((part): part is string => Boolean(part));
	return parts.length ? parts.join(" · ") : null;
}

export function useAttribution(): DescribeAttribution | null {
	const whoami = useWhoami();
	const agents = useOrganizationAgents();
	if (!whoami) return null;
	return (subject) => describeAttribution(whoami, agents, subject);
}

export interface ClassificationLabel {
	readonly id: string;
	readonly name: string;
}

export function ClassificationBadges({
	classifications,
	audienceIds,
}: {
	readonly classifications: readonly ClassificationLabel[];
	readonly audienceIds: ReadonlySet<string>;
}) {
	return (
		<>
			{classifications
				.filter((classification) => audienceIds.has(classification.id))
				.map((classification) => (
					<span key={classification.id} className="skills-chip">
						{classification.name}
					</span>
				))}
		</>
	);
}
