import { IdentityError } from "./auth/organization-store";

export type OrganizationMode = "local" | "team";

export interface ModeTransitionResult {
	readonly mode: string;
	readonly listeners: { readonly bound: readonly string[]; readonly failed: readonly string[] };
}

type ModeApplier = () => Promise<ModeTransitionResult>;

let applier: ModeApplier | null = null;
let running: Promise<ModeTransitionResult> = Promise.resolve({ mode: "local", listeners: { bound: [], failed: [] } });

export function registerOrganizationModeApplier(next: ModeApplier | null): void {
	applier = next;
}

export function applyOrganizationMode(mode: OrganizationMode): Promise<ModeTransitionResult> {
	const apply = applier;
	if (!apply)
		return Promise.reject(
			new IdentityError(503, "mode_transition_unavailable", "This daemon cannot change its mode while it is starting"),
		);
	const next = running.then(apply, apply);
	running = next;
	return next.then((result) => {
		if (result.mode !== mode)
			throw new IdentityError(503, "mode_transition_incomplete", `The daemon is still running in ${result.mode} mode`);
		return result;
	});
}
