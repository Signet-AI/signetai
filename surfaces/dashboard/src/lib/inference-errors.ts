import type { CatalogModel, InferenceCatalog, InferenceStatus } from "@/lib/api";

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
	const accountModels = Object.entries(status.modelAccess ?? {}).flatMap(([ref, access]) => {
		if (access.state === "not_listed") return [`${ref}: ${access.model} is not listed for the signed-in account`];
		if (access.state === "unverified") {
			return [
				`${ref}: ${access.model} not checked against the signed-in account (${access.reason ?? "unknown reason"})`,
			];
		}
		return [];
	});
	const failures = Object.entries(status.recentFailures ?? {}).flatMap(([ref, failure]) =>
		targets[ref]?.available === false ? [] : [`${ref}: last request failed at ${failure.at}: ${failure.error}`],
	);
	return [...unavailable, ...accountModels, ...failures];
}

export function catalogModelWarnings(catalog: InferenceCatalog): Array<[string, string]> {
	const accountModels = Object.entries(catalog.modelAccess ?? {}).flatMap(
		([provider, access]): Array<[string, string]> => {
			if (access.state === "unverified") {
				return [[provider, `models not checked against the signed-in account: ${access.reason}`]];
			}
			const unlisted = (catalog.models[provider] ?? []).filter((m) => !access.models.includes(m.id)).map((m) => m.id);
			return unlisted.length > 0 ? [[provider, `not listed for the signed-in account: ${unlisted.join(", ")}`]] : [];
		},
	);
	return [...Object.entries(catalog.modelErrors), ...accountModels];
}

export function catalogModelLabel(catalog: InferenceCatalog | null, provider: string, model: CatalogModel): string {
	const access = catalog?.modelAccess?.[provider];
	const unlisted = access?.state === "listed" && !access.models.includes(model.id);
	return `${model.name} (${model.id})${unlisted ? " · not listed for your account" : ""}`;
}
