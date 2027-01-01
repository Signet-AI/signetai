import { pure, type EntityQualityResult } from "@signet/core-binding";

export function normalizeEntityName(value: string): string {
	return pure("graph.normalizeEntityName", { name: value });
}

export function classifyEntityQuality(name: string, type?: string): EntityQualityResult {
	return pure("graph.classifyEntityQuality", { name, type: type ?? null });
}
