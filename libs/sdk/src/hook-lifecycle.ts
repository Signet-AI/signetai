export type HookBoundary = "turn" | "final";

export interface HookLifecycleMapping {
	readonly sessionEndEvent: string | null;
	readonly events: Readonly<Record<string, string>>;
}

export function nativeHookBoundary(mapping: HookLifecycleMapping | undefined, event: string): HookBoundary | undefined {
	const boundary = mapping && Object.hasOwn(mapping.events, event) ? mapping.events[event] : undefined;
	return boundary === "turn" || boundary === "final" ? boundary : undefined;
}

export function finalSessionReason(reason: unknown): string {
	return reason === "clear" ? reason : "session_shutdown";
}
