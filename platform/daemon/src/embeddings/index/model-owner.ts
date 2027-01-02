import { MAINTENANCE_CAPS, domainParentCall } from "@signet/core-binding";
import { randomUUID } from "node:crypto";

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
