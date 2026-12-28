import { MAINTENANCE_CAPS, domainParentCall } from "@signet/core-binding";
import { randomUUID } from "node:crypto";

export function settleStoredModel(
	db: object,
	agentId: string,
	memory: {
		readonly id: string;
		readonly version: number;
		readonly project: string | null;
		readonly compartment_id: number | null;
	},
	model: string | null,
): void {
	const result = domainParentCall(
		db,
		"memory.setEmbeddingModel",
		{
			requestId: randomUUID(),
			now: new Date().toISOString(),
			deadlineMs: 5_000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: {
				kind: "agent",
				scope: { agentId, project: memory.project, compartmentId: memory.compartment_id, sessionKey: null },
			},
		},
		{ memories: [{ id: memory.id, version: memory.version }], model },
	);
	if (result.changed !== 1) throw new Error("Embedding model target changed");
}

export interface EmbeddingModelPromotion {
	readonly model: string;
	readonly fingerprint: string;
}

export function settlePromotedModel(db: object, promotion: EmbeddingModelPromotion, deadlineMs: number): void {
	domainParentCall(
		db,
		"memory.setEmbeddingModel",
		{
			requestId: randomUUID(),
			now: new Date().toISOString(),
			deadlineMs: Math.min(deadlineMs, MAINTENANCE_CAPS.maxDeadlineMs),
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "workspace" },
		},
		{
			memories: [],
			model: promotion.model,
			promotionFingerprint: promotion.fingerprint,
		},
	);
}
