import { expect, test } from "bun:test";
import type { OrganizationAgent } from "@/lib/organization";
import { describeAttribution } from "./attribution";

const whoami = {
	organization: { name: "Acme", agentModel: "personal" },
	user: {
		id: "usr_carol",
		username: "carol",
		displayName: "Carol",
		email: null,
		role: "member",
		compliance: false,
		groups: [],
	},
} as const;
const agent = (id: string, name: string, kind: OrganizationAgent["kind"], ownerUserId: string | null = null) => ({
	id,
	name,
	kind,
	ownerUserId,
	ownerGroupId: null,
	archivedAt: null,
	canActAs: true,
});
const agents: OrganizationAgent[] = [
	agent("default", "default", "organization"),
	agent("personal-alice", "alice", "personal", "usr_alice"),
	agent("personal-carol", "carol", "personal", "usr_carol"),
	agent("team-eng", "eng-agent", "team"),
];

test("attribution names the agent and never contradicts a personal agent's owner", () => {
	expect(describeAttribution(whoami, agents, { authorUserId: "usr_alice", agentId: "personal-alice" })).toBe("alice");
	expect(describeAttribution(whoami, agents, { authorUserId: "usr_carol", agentId: "personal-carol" })).toBe(
		"You · carol",
	);
	expect(describeAttribution(whoami, agents, { authorUserId: "usr_bob", agentId: "team-eng" })).toBe(
		"Another person · eng-agent",
	);
	expect(describeAttribution(whoami, agents, { authorUserId: null, agentId: "default" })).toBe("Acme");
	expect(describeAttribution(whoami, null, { authorUserId: "usr_bob", agentId: "personal-bob" })).toBe(
		"Another person",
	);
});
