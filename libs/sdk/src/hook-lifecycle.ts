import lifecycle from "./hook-lifecycle.json" with { type: "json" };

export const hookLifecycleTable = lifecycle;

function connector(harness: string): unknown {
	return Object.hasOwn(lifecycle.connectors, harness) ? Reflect.get(lifecycle.connectors, harness) : undefined;
}

export function nativeSessionEndEvent(harness: string): string | undefined {
	const value = connector(harness);
	if (typeof value !== "object" || value === null) return undefined;
	const event = Reflect.get(value, "sessionEndEvent");
	return typeof event === "string" ? event : undefined;
}

export function nativeHookBoundary(harness: string, event: string): "turn" | "final" | undefined {
	const value = connector(harness);
	if (typeof value !== "object" || value === null) return undefined;
	const events: unknown = Reflect.get(value, "events");
	if (typeof events !== "object" || events === null || Object.keys(events).length === 0) return undefined;
	const boundary: unknown = Object.hasOwn(events, event) ? Reflect.get(events, event) : undefined;
	if (boundary === "turn" || boundary === "final") return boundary;
	return lifecycle.canonicalFinalReasons.some((reason) => reason === event) ? "final" : undefined;
}
