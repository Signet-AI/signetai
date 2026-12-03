import { IdentityError } from "./organization-store";

export type OrganizationMode = "local" | "team";

export interface ModeTransitionResult {
	readonly mode: string;
	readonly listeners: { readonly bound: readonly string[]; readonly failed: readonly string[] };
}

type ModeApplier = () => Promise<ModeTransitionResult>;

let applier: ModeApplier | null = null;
let running: Promise<ModeTransitionResult> = Promise.resolve({ mode: "local", listeners: { bound: [], failed: [] } });
let deferred = false;

function enqueue(apply: ModeApplier): Promise<ModeTransitionResult> {
	const next = running.then(apply, apply);
	running = next;
	return next;
}

export function registerOrganizationModeApplier(next: ModeApplier | null): boolean {
	applier = next;
	const pending = next !== null && deferred;
	deferred = false;
	return pending;
}

export function reloadAuthority(): Promise<ModeTransitionResult | null> {
	const apply = applier;
	if (!apply) {
		deferred = true;
		return Promise.resolve(null);
	}
	return enqueue(apply);
}

export function applyOrganizationMode(mode: OrganizationMode): Promise<ModeTransitionResult> {
	const apply = applier;
	if (!apply)
		return Promise.reject(
			new IdentityError(503, "mode_transition_unavailable", "This daemon cannot change its mode while it is starting"),
		);
	return enqueue(apply).then((result) => {
		if (result.mode !== mode)
			throw new IdentityError(503, "mode_transition_incomplete", `The daemon is still running in ${result.mode} mode`);
		return result;
	});
}
