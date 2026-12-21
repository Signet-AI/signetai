import type { InferenceCatalog, InferenceStatus } from "@/lib/api";

export function routeBlockedBy(details: unknown): string[] {
	if (details == null || typeof details !== "object" || Array.isArray(details)) return [];
	const trace = (details as Record<string, unknown>).trace;
	if (trace == null || typeof trace !== "object" || Array.isArray(trace)) return [];
	const candidates = (trace as Record<string, unknown>).candidates;
	if (!Array.isArray(candidates)) return [];
	return candidates.flatMap((candidate) => {
		if (candidate == null || typeof candidate !== "object" || Array.isArray(candidate)) return [];
		const row = candidate as Record<string, unknown>;
		const blockedBy = Array.isArray(row.blockedBy)
			? row.blockedBy.filter((reason): reason is string => typeof reason === "string")
			: [];
		if (blockedBy.length === 0) return [];
		const targetRef = typeof row.targetRef === "string" ? row.targetRef : "candidate";
		return [`${targetRef}: ${blockedBy.join(", ")}`];
	});
}

export function routeTargetNotes(status: InferenceStatus): string[] {
	const targets = status.runtimeSnapshot?.targets ?? {};
	const unavailable = Object.entries(targets).flatMap(([ref, state]) =>
		state && !state.available ? [`${ref}: ${state.unavailableReason ?? "unavailable"}`] : [],
	);
	const unverified = Object.entries(status.modelAccess ?? {}).flatMap(([ref, access]) =>
		access.state === "unverified"
			? [`${ref}: ${access.model} not checked against the signed-in account (${access.reason ?? "unknown reason"})`]
			: [],
	);
	const failures = Object.entries(status.recentFailures ?? {}).flatMap(([ref, failure]) =>
		targets[ref]?.available === false ? [] : [`${ref}: last request failed at ${failure.at}: ${failure.error}`],
	);
	return [...unavailable, ...unverified, ...failures];
}

export function catalogModelWarnings(catalog: InferenceCatalog): Array<[string, string]> {
	const unverified = Object.entries(catalog.modelAccess ?? {}).flatMap(
		([provider, access]): Array<[string, string]> =>
			access.state === "unverified"
				? [[provider, `models not checked against the signed-in account: ${access.reason}`]]
				: [],
	);
	return [...Object.entries(catalog.modelErrors), ...unverified];
}
