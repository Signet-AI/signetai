import { attempt } from "@signet/core/attempt";
import { useState } from "react";
import type { OperatorSettings } from "../../../../../platform/daemon/src/operator-settings-contract";
import type { OrganizationGroup, OrganizationSettings } from "@/lib/organization";
import { useWhoami, type Whoami } from "@/lib/session";
import type { SetupChecklistModel } from "@/lib/setup-checklist";
import type { SettingsSection } from "@/lib/settings-sections";
import { usePanelQuery } from "@/lib/use-panel-query";
import { useView } from "@/lib/view-context";

export function setupChecklistDismissKey(userId: string): string {
	return `signet.setupChecklist.dismissed.${userId}`;
}

function readDismissed(userId: string): boolean {
	return attempt(() => localStorage.getItem(setupChecklistDismissKey(userId))) === "1";
}

function known<T>(result: { data: T | null } | null, done: (data: T) => boolean): boolean {
	return result?.data ? done(result.data) : false;
}

export function useOrganizationSetupChecklist(whoami: Whoami | null): SetupChecklistModel | null {
	const admin = whoami?.user.role === "admin";
	const { openSettings } = useView();
	const [dismissed, setDismissed] = useState(() => (whoami ? readDismissed(whoami.user.id) : false));
	const active = admin && !dismissed;
	const operator = usePanelQuery<OperatorSettings>(active ? "/api/org/operator/settings" : null).result;
	const invites = usePanelQuery<{ invites: readonly unknown[] }>(active ? "/api/org/invites" : null).result;
	const settings = usePanelQuery<OrganizationSettings>(active ? "/api/org/settings" : null).result;
	const groups = usePanelQuery<{ groups: readonly OrganizationGroup[] }>(active ? "/api/org/groups" : null).result;
	const sources = usePanelQuery<{ sources: readonly unknown[] }>(active ? "/api/sources" : null).result;
	if (!whoami || !active) return null;
	const open = (section: SettingsSection) => () => openSettings(section);
	const items = [
		{
			id: "invite",
			title: "Invite people",
			summary: "Create one-time invitation links for your team.",
			done: known(invites, (data) => data.invites.length > 0),
			onOpen: open("people"),
		},
		{
			id: "provider",
			title: "Choose an AI provider",
			summary: "Optional. Keyword search works now.",
			done: known(operator, (data) => data.inference.provider !== "none"),
			onOpen: open("inference"),
		},
		{
			id: "sso",
			title: "Turn on single sign-on",
			summary: "Let people sign in with your identity provider.",
			done: known(settings, (data) => data.oidc !== null),
			onOpen: open("security"),
		},
		{
			id: "teams",
			title: "Create teams",
			summary: "Group people and share team agents.",
			done: known(groups, (data) => data.groups.length > 0),
			onOpen: open("teams"),
		},
		{
			id: "sources",
			title: "Add shared sources",
			summary: "Connect folders and documents everyone can search.",
			done: known(sources, (data) => data.sources.length > 0),
			onOpen: open("workspace"),
		},
		{
			id: "instructions",
			title: "Write organization instructions",
			summary: "Shared guidance for every agent.",
			done: known(operator, (data) => data.instructions.trim().length > 0),
			onOpen: open("general"),
		},
	];
	const visible = whoami.organization.solo ? items.filter((item) => item.id !== "teams") : items;
	if (visible.every((item) => item.done)) return null;
	return {
		title: `Set up ${whoami.organization.name}`,
		items: visible,
		onDismiss: () => {
			attempt(() => localStorage.setItem(setupChecklistDismissKey(whoami.user.id), "1"));
			setDismissed(true);
		},
	};
}

export function useCurrentOrganizationSetupChecklist(): SetupChecklistModel | null {
	return useOrganizationSetupChecklist(useWhoami());
}
