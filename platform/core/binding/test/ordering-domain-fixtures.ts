import type { CoreHandle, DomainActor, DomainTarget, DomainWriteOperation } from "@signet/core-binding";

export const scope = { agentId: "fixture", project: null, compartmentId: null, sessionKey: null };
export const principal = { kind: "local" } as const;
export const local = { kind: "principal", principal } as const;
export const scheduler = { kind: "scheduler" } as const;
export const workspace = { kind: "workspace" } as const;
export const target = { kind: "agent", scope } as const;
export const page = { limit: 2, cursor: null };
export type Fixtures = Readonly<Record<string, () => Readonly<Record<string, unknown>>>>;
export type Context = { readonly handle: CoreHandle; readonly memory: string; readonly now: string };

export function payload(
	operation: DomainWriteOperation,
	actor: DomainActor = local,
	destination: DomainTarget = target,
) {
	return { operation, actor, target: destination, deadlineMs: 5000 };
}
