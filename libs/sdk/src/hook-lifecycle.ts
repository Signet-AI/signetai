export type HookBoundary = "turn" | "final";

export interface HookLifecycleMapping {
	readonly sessionEndEvent: string | null;
	readonly events: Readonly<Record<string, string>>;
	readonly sessionExit?: string | null;
}

export interface HookContract extends HookLifecycleMapping {
	readonly sessionExit: string | null;
	readonly turnContext: readonly string[];
	readonly assistantTurns: string | null;
	readonly preCompaction: string | null;
	readonly compactionSummary: string | null;
}

export interface TurnContext {
	readonly dynamicContext: string;
	readonly clockContext: string;
}

export function readTurnContext(response: unknown): TurnContext {
	const read = (field: string): string => {
		const value = typeof response === "object" && response !== null ? Reflect.get(response, field) : undefined;
		return typeof value === "string" ? value.trim() : "";
	};
	return { dynamicContext: read("dynamicContext") || read("inject"), clockContext: read("clockContext") };
}

export function turnReplyText<Message>(
	messages: readonly Message[],
	startsAfter: (message: Message) => boolean,
	assistantText: (message: Message) => string | undefined,
): string {
	return messages
		.slice(messages.map(startsAfter).lastIndexOf(true) + 1)
		.map((message) => assistantText(message)?.trim())
		.filter(Boolean)
		.join("\n");
}

export function nativeHookBoundary(mapping: HookLifecycleMapping | undefined, event: string): HookBoundary | undefined {
	const boundary = mapping && Object.hasOwn(mapping.events, event) ? mapping.events[event] : undefined;
	return boundary === "turn" || boundary === "final" ? boundary : undefined;
}

export function finalSessionReason(reason: unknown): string {
	return reason === "clear" ? reason : "session_shutdown";
}
