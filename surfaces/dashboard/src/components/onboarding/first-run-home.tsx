import { attempt } from "@signet/core/attempt";
import { useState } from "react";
import type { OperatorSettings } from "../../../../../platform/daemon/src/operator-settings-contract";
import {
	type HomeAttentionEntry,
	HomeAttentionEntries,
	type HomeChecklist,
	HomeSetupChecklist,
} from "@/components/home/first-run";
import type { OrganizationGroup, OrganizationSettings } from "@/lib/organization";
import { useWhoami, type Whoami } from "@/lib/session";
import type { SettingsSection } from "@/lib/settings-sections";
import { usePanelQuery } from "@/lib/use-panel-query";
import { useView } from "@/lib/view-context";

export function setupChecklistDismissKey(userId: string): string {
	return `signet.setupChecklist.dismissed.${userId}`;
}

function readDismissed(userId: string): boolean {
	return attempt(() => localStorage.getItem(setupChecklistDismissKey(userId))) === "1";
}

function known<T>(result: { data: T | null } | null, done: (data: T) => boolean): boolean | null {
	return result?.data ? done(result.data) : null;
}

export function useOrganizationSetupChecklist(whoami: Whoami | null): HomeChecklist | null {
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
			detail: "Create one-time invitation links for your team.",
			done: known(invites, (data) => data.invites.length > 0),
			action: "Open",
			onAction: open("users"),
		},
		{
			id: "provider",
			title: "Choose an AI provider",
			detail: "Optional. Keyword search works now.",
			done: known(operator, (data) => data.inference.provider !== "none"),
			action: "Open",
			onAction: open("organization"),
		},
		{
			id: "sso",
			title: "Turn on single sign-on",
			detail: "Let people sign in with your identity provider.",
			done: known(settings, (data) => data.oidc !== null),
			action: "Open",
			onAction: open("authentication"),
		},
		{
			id: "teams",
			title: "Create teams",
			detail: "Group people and share team agents.",
			done: known(groups, (data) => data.groups.length > 0),
			action: "Open",
			onAction: open("org-teams"),
		},
		{
			id: "sources",
			title: "Add shared sources",
			detail: "Connect folders and documents everyone can search.",
			done: known(sources, (data) => data.sources.length > 0),
			action: "Open",
			onAction: open("workspace"),
		},
		{
			id: "instructions",
			title: "Write organization instructions",
			detail: "Shared guidance for every agent.",
			done: known(operator, (data) => data.instructions.trim().length > 0),
			action: "Open",
			onAction: open("organization"),
		},
	];
	if (items.every((item) => item.done === true)) return null;
	return {
		id: "organization-setup",
		title: `Set up ${whoami.organization.name}`,
		items,
		onDismiss: () => {
			attempt(() => localStorage.setItem(setupChecklistDismissKey(whoami.user.id), "1"));
			setDismissed(true);
		},
	};
}

export function useConnectHarnessAttention(whoami: Whoami | null): HomeAttentionEntry | null {
	const keys = usePanelQuery<{
		keys: readonly { last_used_at: string | null; revoked_at: string | null }[];
	}>(whoami && whoami.user.role !== "admin" ? "/api/auth/connector-keys" : null).result;
	const { setView } = useView();
	if (!whoami || whoami.user.role === "admin" || !keys?.data) return null;
	if (keys.data.keys.some((key) => key.last_used_at && !key.revoked_at)) return null;
	return {
		id: "connect-harness",
		tone: "neutral",
		title: "Connect a harness",
		detail: `On the computer where your agents run, use signet login ${location.origin}, then signet connect.`,
		action: "Connect",
		onAction: () => {
			location.hash = "#account/devices";
			setView("account");
		},
	};
}

export function OrganizationFirstRun() {
	const whoami = useWhoami();
	const checklist = useOrganizationSetupChecklist(whoami);
	const connect = useConnectHarnessAttention(whoami);
	return (
		<>
			<HomeAttentionEntries entries={connect ? [connect] : []} />
			{checklist && <HomeSetupChecklist checklist={checklist} />}
		</>
	);
}
