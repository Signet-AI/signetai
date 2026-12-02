import { NotPermitted } from "@/components/shell/not-permitted";
import { ApiKeysSection } from "@/components/settings/api-keys";
import { ConnectorsSection } from "@/components/settings/connectors";
import { LogsSection } from "@/components/settings/logs";
import { LicensesSection } from "@/components/settings/licenses";
import { SecretsSection } from "@/components/settings/secrets";
import { AdvancedSection } from "@/components/settings/advanced";
import { InferenceSection } from "@/components/settings/inference";
import { NetworkSection } from "@/components/settings/network";
import {
	ORGANIZATION_CONVERT_AVAILABLE,
	OrganizationConvertSlot,
} from "@/components/settings/organization-convert-slot";
import { InviteDialog } from "@/components/settings/organization/people";
import { WorkspaceSettingsSection } from "@/components/workspace/workspace-settings-section";
import type { SettingsSection } from "@/lib/settings-sections";
import {
	type SettingsNavUser,
	type SettingsScope,
	firstOrganizationSection,
	organizationSettingsNavigation,
	visibleOrganizationSettings,
} from "@/lib/settings-navigation";
import { useDesignVariant } from "@/lib/design-variants";
import { type Whoami, useCan, useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { OrganizationSettingsPage } from "@/views/organization-settings";
import { SearchField } from "@/components/ui/field";
import {
	ApiKey,
	Bot,
	Building,
	Department,
	FolderOpen,
	Heartbeat,
	History,
	Laptop,
	Link2,
	Globe,
	Lock,
	Sun,
	KeyRound,
	SquareTerminal,
	Settings,
	FileText,
	ShieldCheck,
	Tag,
	UserAdd,
	UserRound,
	UserSecurity,
	Users,
} from "@/components/mingcute-icons";
import { useEffect, useState } from "react";

const NAV: {
	id: SettingsSection;
	label: string;
	icon: typeof FolderOpen;
	group: "Workspace" | "System";
	keywords: string;
	adminOnly?: boolean;
}[] = [
	{
		id: "workspace",
		label: "Data & files",
		icon: FolderOpen,
		group: "Workspace",
		keywords: "storage files import recovery backup",
	},
	{
		id: "connectors",
		label: "Connectors",
		icon: Link2,
		group: "Workspace",
		keywords: "harness agents integrations connect disconnect",
		adminOnly: true,
	},
	{
		id: "network",
		label: "Network",
		icon: Globe,
		group: "Workspace",
		keywords: "daemon port address sync",
		adminOnly: true,
	},
	{
		id: "inference",
		label: "Inference",
		icon: Sun,
		group: "Workspace",
		keywords: "models providers embeddings api accounts",
		adminOnly: true,
	},
	{
		id: "secrets",
		label: "Secrets",
		icon: KeyRound,
		group: "Workspace",
		keywords: "password keys credentials vault 1password",
		adminOnly: true,
	},
	{
		id: "api-keys",
		label: "API keys",
		icon: ShieldCheck,
		group: "Workspace",
		keywords: "api keys team access teammates tokens revoke connectors",
		adminOnly: true,
	},
	...(ORGANIZATION_CONVERT_AVAILABLE
		? [
				{
					id: "organization" as const,
					label: "Organization",
					icon: Users,
					group: "Workspace" as const,
					keywords: "organization team convert share remote devices",
					adminOnly: true,
				},
			]
		: []),
	{
		id: "logs",
		label: "Logs",
		icon: SquareTerminal,
		group: "System",
		keywords: "logs telemetry health events",
		adminOnly: true,
	},
	{
		id: "advanced",
		label: "Advanced",
		icon: Settings,
		group: "System",
		keywords: "pipeline dreaming recall privacy telemetry tokens extraction",
		adminOnly: true,
	},
	{
		id: "licenses",
		label: "Licenses",
		icon: FileText,
		group: "System",
		keywords: "licenses attribution dependencies about",
	},
];

const ORGANIZATION_ICONS: Partial<Record<SettingsSection, typeof FolderOpen>> = {
	profile: UserRound,
	devices: Laptop,
	"api-keys": ApiKey,
	"my-agents": Bot,
	workspace: FolderOpen,
	inference: Sun,
	secrets: KeyRound,
	network: Globe,
	general: Building,
	people: Users,
	teams: Department,
	"org-agents": Bot,
	security: Lock,
	classifications: Tag,
	access: UserSecurity,
	audit: History,
	health: Heartbeat,
	logs: SquareTerminal,
	advanced: Settings,
	licenses: FileText,
};

export function SettingsView() {
	const whoami = useWhoami();
	return whoami ? <OrganizationSettingsView whoami={whoami} /> : <LocalSettingsView />;
}

function LocalSettingsView() {
	const { settingsSection: section, openSettings } = useView();
	const isAdmin = useCan("admin");
	const current = NAV.find((n) => n.id === section);
	const [query, setQuery] = useState("");
	const search = query.trim().toLowerCase();
	const visible = NAV.filter((item) => `${item.label} ${item.keywords} `.toLowerCase().includes(search));
	return (
		<section className="settings-page" aria-label="Settings">
			<div className="settings-workspace">
				<nav aria-label="Settings sections" className="settings-section-nav">
					<SearchField
						className="settings-nav-search"
						placeholder="Search"
						aria-label="Search settings"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
					<div className="settings-nav-groups">
						{(["Workspace", "System"] as const).map((group) => {
							const items = visible.filter((item) => item.group === group);
							if (!items.length) return null;
							return (
								<section className="settings-nav-group" key={group} aria-label={group}>
									<h3 className="settings-nav-group-label">{group}</h3>
									<div className="settings-group-items">
										{items.map((item) => (
											<button
												key={item.id}
												type="button"
												onClick={() => openSettings(item.id)}
												aria-current={section === item.id ? "page" : undefined}
												className="settings-section-link"
											>
												<item.icon className="size-[18px] shrink-0" aria-hidden="true" />
												{item.label}
												{item.adminOnly && !isAdmin && (
													<span className="ml-auto text-[10px] text-muted-foreground">Admin</span>
												)}
											</button>
										))}
									</div>
								</section>
							);
						})}
						{!visible.length && (
							<p className="px-3 text-small text-muted-foreground" role="status">
								No settings found.
							</p>
						)}
					</div>
				</nav>

				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="settings-scroll">
						<div className="settings-content">
							<h2 className="settings-title">{current?.label}</h2>
							{current?.adminOnly && !isAdmin ? (
								<NotPermitted what={`${current.label} settings`} permission="admin" className="max-w-xl" />
							) : (
								<>
									{section === "workspace" && <WorkspaceSettingsSection />}
									{section === "connectors" && <ConnectorsSection />}
									{section === "network" && <NetworkSection />}
									{section === "inference" && <InferenceSection />}
									{section === "secrets" && <SecretsSection />}
									{section === "api-keys" && <ApiKeysSection />}
									{section === "organization" && <OrganizationConvertSlot />}
									{section === "logs" && <LogsSection />}
									{section === "advanced" && <AdvancedSection />}
									{section === "licenses" && <LicensesSection />}
								</>
							)}
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}

function navUser(whoami: Whoami, admin: boolean): SettingsNavUser {
	return {
		admin: admin && whoami.user.role === "admin",
		compliance: whoami.user.compliance,
		singleUser: whoami.organization.solo,
	};
}

function OrganizationSettingsView({ whoami }: { readonly whoami: Whoami }) {
	const { settingsSection: section, openSettings } = useView();
	const admin = useCan("admin");
	const variant = useDesignVariant("settings") === "S2" ? "S2" : "S1";
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<SettingsScope | undefined>();
	const [inviting, setInviting] = useState(false);
	const user = navUser(whoami, admin);
	const allowed = visibleOrganizationSettings(user);
	const entry = allowed.find((item) => item.id === section);
	useEffect(() => {
		if (entry) return;
		if (section === "people" && user.singleUser && user.admin) setInviting(true);
		openSettings(section === "connectors" ? "devices" : firstOrganizationSection(user));
	});
	const navigation = organizationSettingsNavigation({
		user,
		variant,
		section,
		search: query,
		scope: scope && entry?.scope !== scope ? scope : undefined,
	});
	const scopeLabel = (value: SettingsScope) =>
		value === "personal" ? "Personal" : user.singleUser ? "Your Signet" : whoami.organization.name;
	return (
		<section className="settings-page" aria-label="Settings" data-settings-variant={variant}>
			<div className="settings-workspace">
				<nav aria-label="Settings sections" className="settings-section-nav">
					{navigation.scope && navigation.scopes.length > 1 && (
						<fieldset className="settings-scope" aria-label="Settings scope">
							{navigation.scopes.map((value) => (
								<button
									key={value}
									type="button"
									aria-pressed={navigation.scope === value}
									title={scopeLabel(value)}
									onClick={() => {
										setScope(value);
										if (entry?.scope !== value) openSettings(firstOrganizationSection(user, value));
									}}
								>
									{scopeLabel(value)}
								</button>
							))}
						</fieldset>
					)}
					<SearchField
						className="settings-nav-search"
						placeholder="Search"
						aria-label="Search settings"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
					<div className="settings-nav-groups">
						{navigation.groups.map((group) => (
							<section className="settings-nav-group" key={group.label} aria-label={group.label}>
								<h3 className="settings-nav-group-label">{group.label}</h3>
								<div className="settings-group-items">
									{group.items.map((item) => {
										const Icon = ORGANIZATION_ICONS[item.id] ?? Settings;
										return (
											<button
												key={item.id}
												type="button"
												onClick={() => {
													setScope(undefined);
													openSettings(item.id);
												}}
												aria-current={section === item.id ? "page" : undefined}
												className="settings-section-link"
											>
												<Icon className="size-[18px] shrink-0" aria-hidden="true" />
												{item.id === "teams" && !user.admin ? "My teams" : item.label}
											</button>
										);
									})}
								</div>
							</section>
						))}
						{!navigation.groups.length && (
							<p className="px-3 text-small text-muted-foreground" role="status">
								No settings found.
							</p>
						)}
					</div>
					{navigation.inviteEntry && (
						<div className="settings-nav-footer">
							<button type="button" className="settings-section-link w-full" onClick={() => setInviting(true)}>
								<UserAdd className="size-[18px] shrink-0" aria-hidden="true" />
								Invite people…
							</button>
						</div>
					)}
				</nav>

				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="settings-scroll">
						<div className="settings-content">{entry && <OrganizationSettingsPage key={entry.id} entry={entry} />}</div>
					</div>
				</div>
			</div>
			{navigation.inviteEntry && <InviteDialog open={inviting} onClose={() => setInviting(false)} />}
		</section>
	);
}

export function useSettingsHotkey() {
	const { openSettings } = useView();
	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			if (e.key === "," && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				openSettings();
			}
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [openSettings]);
}
