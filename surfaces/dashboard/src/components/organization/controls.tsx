export function displayLabel(value: string): string {
	const labels: Readonly<Record<string, string>> = {
		admin: "Administrator",
		readonly: "Read only",
		apiKeys: "API keys",
		sessions: "Active sessions",
		memories: "Memories",
		transcripts: "Transcripts",
		agents: "Agents",
		keep: "Keep",
		transfer: "Transfer",
		purge: "Purge",
	};
	return labels[value] ?? value.replaceAll(/[_-]/g, " ").replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
}
export function agentDisplayName(
	agent: { readonly id: string; readonly name: string; readonly kind?: string } | undefined,
	organizationAgentId: string | null,
): string {
	if (!agent) return "Agent";
	if (agent.id === organizationAgentId) return "Organization memory";
	return agent.name !== agent.id ? agent.name : `${displayLabel(agent.kind ?? "assistant")} agent`;
}
