import { domainParentCall } from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import type { WriteDb } from "../db/owner/accessor";

export interface ThreadHeadSeed {
	readonly agentId: string;
	readonly nodeId: string;
	readonly content: string;
	readonly latestAt: string;
	readonly project: string | null;
	readonly sessionKey: string | null;
	readonly sourceType: string;
	readonly sourceRef: string | null;
	readonly harness: string | null;
}

function clean(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function projectTag(project: string | null): string | null {
	if (!project) return null;
	const trimmed = project.trim();
	return trimmed.length === 0 ? null : trimmed;
}

export function deriveThreadKey(input: {
	readonly project: string | null;
	readonly sourceRef: string | null;
	readonly sessionKey: string | null;
	readonly harness: string | null;
}): string {
	const project = input.project?.trim();
	const sourceRef = input.sourceRef?.trim();
	const sessionKey = input.sessionKey?.trim();
	const harness = input.harness?.trim();

	const base =
		project && sourceRef
			? `project:${project}|source:${sourceRef}`
			: sourceRef
				? `source:${sourceRef}`
				: sessionKey && project
					? `project:${project}|session:${sessionKey}`
					: project
						? `project:${project}`
						: sessionKey
							? `session:${sessionKey}`
							: harness
								? `harness:${harness}`
								: "thread:unscoped";
	if (!harness || base === `harness:${harness}`) return base;
	return `${base}|harness:${harness}`;
}

export function deriveThreadLabel(input: {
	readonly project: string | null;
	readonly sourceRef: string | null;
	readonly sessionKey: string | null;
	readonly harness: string | null;
}): string {
	const project = projectTag(input.project);
	const sourceRef = input.sourceRef?.trim();
	const sessionKey = input.sessionKey?.trim();
	const harness = input.harness?.trim();

	const base =
		project && sourceRef
			? `project:${project}#source:${sourceRef}`
			: sourceRef
				? `source:${sourceRef}`
				: project && sessionKey
					? `project:${project}#session:${sessionKey}`
					: project
						? `project:${project}`
						: sessionKey
							? `session:${sessionKey}`
							: harness
								? `harness:${harness}`
								: "thread:unscoped";
	if (!harness || base === `harness:${harness}`) return base;
	return `${base}#harness:${harness}`;
}

export function summarizeThreadContent(content: string, limit = 240): string {
	const base = clean(content);
	if (base.length <= limit) return base;
	return `${base.slice(0, Math.max(1, limit - 3)).trim()}...`;
}

export function upsertThreadHead(db: Pick<WriteDb, "prepare">, seed: ThreadHeadSeed): void {
	domainParentCall(
		db,
		"head.upsertThread",
		{
			requestId: randomUUID(),
			now: new Date().toISOString(),
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: {
				kind: "agent",
				scope: { agentId: seed.agentId, project: seed.project, sessionKey: seed.sessionKey, compartmentId: null },
			},
		},
		{
			threadKey: deriveThreadKey(seed),
			label: deriveThreadLabel(seed),
			node: { kind: "summary", id: seed.nodeId },
			latestAt: seed.latestAt,
			summary: summarizeThreadContent(seed.content),
			authorUserId: null,
		},
	);
}
