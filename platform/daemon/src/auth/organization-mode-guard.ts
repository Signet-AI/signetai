import type { AuthConfig } from "./config";

export interface OrganizationModeStatus {
	readonly requiresTeam: boolean;
	readonly blocked: boolean;
	readonly refusedMode: AuthConfig["mode"] | null;
}

let requiresTeam = false;
let blocked = false;
let refusedMode: AuthConfig["mode"] | null = null;

export function setOrganizationRequiresTeam(value: boolean): void {
	requiresTeam = value;
	if (!value) refusedMode = null;
}

export function organizationRequiresTeam(): boolean {
	return requiresTeam;
}

export function admitAuthMode(previous: AuthConfig, next: AuthConfig): boolean {
	if (requiresTeam && previous.mode === "team" && next.mode !== "team") {
		refusedMode = next.mode;
		return false;
	}
	refusedMode = null;
	return true;
}

export function refuseAuthMode(mode: AuthConfig["mode"]): void {
	refusedMode = mode;
}

export function blockOrganizationWithoutTeamMode(mode: AuthConfig["mode"]): boolean {
	blocked = requiresTeam && mode !== "team";
	return blocked;
}

export function organizationModeBlocked(): boolean {
	return blocked;
}

export function organizationModeStatus(): OrganizationModeStatus {
	return { requiresTeam, blocked, refusedMode };
}
