import type { SettingsSection } from "./settings-sections";

export type SettingsVariant = "S1" | "S2";
export type SettingsScope = "personal" | "organization";
export type SettingsAccess = "everyone" | "admin" | "oversight" | "compliance";

export interface OrganizationNavEntry {
	readonly id: SettingsSection;
	readonly label: string;
	readonly description: string;
	readonly keywords: string;
	readonly access: SettingsAccess;
	readonly group: "Account" | "Workspace" | "Organization" | "Compliance" | "System";
	readonly scope: SettingsScope;
	readonly scopeGroup: string;
	readonly multiUserOnly?: boolean;
}

export const ORGANIZATION_SETTINGS: readonly OrganizationNavEntry[] = [
	{
		id: "profile",
		label: "Profile",
		description: "Your name and how other people see you.",
		keywords: "account name email username role teams",
		access: "everyone",
		group: "Account",
		scope: "personal",
		scopeGroup: "Account",
	},
	{
		id: "devices",
		label: "Devices & sessions",
		description: "Computers, browsers and connector keys signed in as you.",
		keywords: "devices sessions connectors harness keys revoke sign out",
		access: "everyone",
		group: "Account",
		scope: "personal",
		scopeGroup: "Account",
	},
	{
		id: "api-keys",
		label: "API keys",
		description: "Keys for scripts and tools that act on your behalf.",
		keywords: "api keys tokens personal shared bots ci revoke",
		access: "everyone",
		group: "Account",
		scope: "personal",
		scopeGroup: "Account",
	},
	{
		id: "my-agents",
		label: "My agents",
		description: "Personal agents that you own and write to.",
		keywords: "agents personal rename create",
		access: "everyone",
		group: "Account",
		scope: "personal",
		scopeGroup: "Account",
	},
	{
		id: "workspace",
		label: "Data & files",
		description: "Where memory is stored, what has been imported, and the sources it reads.",
		keywords: "storage files import sources copy personal memories recovery",
		access: "everyone",
		group: "Workspace",
		scope: "personal",
		scopeGroup: "Workspace",
	},
	{
		id: "inference",
		label: "Inference",
		description: "The AI provider and search profile this instance uses.",
		keywords: "models providers embeddings search ai",
		access: "admin",
		group: "Workspace",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "secrets",
		label: "Secrets",
		description: "Credentials stored on this instance. Values are never shown again.",
		keywords: "password keys credentials vault 1password",
		access: "admin",
		group: "Workspace",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "network",
		label: "Network",
		description: "How this instance is reached and synced.",
		keywords: "daemon port address sync",
		access: "admin",
		group: "Workspace",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "general",
		label: "General",
		description: "Your organization's name, instructions and agent model.",
		keywords: "organization name instructions agents.md agent model convert",
		access: "admin",
		group: "Organization",
		scope: "organization",
		scopeGroup: "Organization",
	},
	{
		id: "people",
		label: "People",
		description: "Everyone who can sign in, and pending invitations.",
		keywords: "users people invite roles permissions offboard members",
		access: "admin",
		group: "Organization",
		scope: "organization",
		scopeGroup: "Organization",
		multiUserOnly: true,
	},
	{
		id: "teams",
		label: "Teams",
		description: "Groups of people that share team agents and classifications.",
		keywords: "teams groups members owners team agents",
		access: "everyone",
		group: "Organization",
		scope: "organization",
		scopeGroup: "Organization",
		multiUserOnly: true,
	},
	{
		id: "org-agents",
		label: "Agents",
		description: "Every agent in the organization, who owns it, and who may act as it.",
		keywords: "agents owners transfer archive upgrade team shared",
		access: "admin",
		group: "Organization",
		scope: "organization",
		scopeGroup: "Organization",
	},
	{
		id: "security",
		label: "Security",
		description: "How people sign in and how long their sessions last.",
		keywords: "sso oidc login password sessions authentication domains",
		access: "admin",
		group: "Organization",
		scope: "organization",
		scopeGroup: "Organization",
	},
	{
		id: "classifications",
		label: "Classifications",
		description: "Labels that limit who can read the material they are applied to.",
		keywords: "classifications audience compliance labels purge",
		access: "compliance",
		group: "Compliance",
		scope: "organization",
		scopeGroup: "Compliance",
		multiUserOnly: true,
	},
	{
		id: "access",
		label: "Effective access",
		description: "What one person can read and which agents they may act as.",
		keywords: "access permissions act as audit",
		access: "oversight",
		group: "Compliance",
		scope: "organization",
		scopeGroup: "Compliance",
		multiUserOnly: true,
	},
	{
		id: "audit",
		label: "Audit log",
		description: "Sign-ins, credential changes and organization operations.",
		keywords: "audit log events export retention",
		access: "oversight",
		group: "Compliance",
		scope: "organization",
		scopeGroup: "Compliance",
	},
	{
		id: "health",
		label: "Instance health",
		description: "Status of this instance and the server tasks it allows remotely.",
		keywords: "health status version server tasks remote features",
		access: "admin",
		group: "System",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "logs",
		label: "Logs",
		description: "Recent daemon log output.",
		keywords: "logs telemetry events",
		access: "admin",
		group: "System",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "advanced",
		label: "Advanced",
		description: "Pipeline, Dreaming and recall tuning for this instance.",
		keywords: "pipeline dreaming recall privacy telemetry tokens extraction",
		access: "admin",
		group: "System",
		scope: "organization",
		scopeGroup: "Server",
	},
	{
		id: "licenses",
		label: "Licenses",
		description: "Open-source software included in Signet.",
		keywords: "licenses attribution dependencies about",
		access: "everyone",
		group: "System",
		scope: "personal",
		scopeGroup: "About",
	},
];

export interface SettingsNavUser {
	readonly admin: boolean;
	readonly compliance: boolean;
	readonly singleUser: boolean;
}

export interface SettingsNavGroup {
	readonly label: string;
	readonly items: readonly OrganizationNavEntry[];
}

export interface SettingsNavigation {
	readonly groups: readonly SettingsNavGroup[];
	readonly scope: SettingsScope | null;
	readonly scopes: readonly SettingsScope[];
	readonly inviteEntry: boolean;
}

const S1_GROUPS = ["Account", "Workspace", "Organization", "Compliance", "System"] as const;
const S2_GROUPS: Readonly<Record<SettingsScope, readonly string[]>> = {
	personal: ["Account", "Workspace", "About"],
	organization: ["Organization", "Compliance", "Server"],
};

export function settingsAllowed(entry: OrganizationNavEntry, user: SettingsNavUser): boolean {
	if (entry.access === "admin") return user.admin;
	if (entry.access === "compliance") return user.compliance;
	if (entry.access === "oversight") return user.admin || user.compliance;
	return true;
}

export function visibleOrganizationSettings(user: SettingsNavUser): readonly OrganizationNavEntry[] {
	return ORGANIZATION_SETTINGS.filter(
		(entry) => settingsAllowed(entry, user) && !(user.singleUser && entry.multiUserOnly),
	);
}

export function organizationSettingsNavigation(input: {
	readonly user: SettingsNavUser;
	readonly variant: SettingsVariant;
	readonly section: SettingsSection;
	readonly search: string;
	readonly scope?: SettingsScope;
}): SettingsNavigation {
	const allowed = visibleOrganizationSettings(input.user);
	const search = input.search.trim().toLowerCase();
	const matches = allowed.filter((entry) => `${entry.label} ${entry.keywords}`.toLowerCase().includes(search));
	const inviteEntry = input.user.singleUser && input.user.admin;
	const organizationLabel = input.user.singleUser ? "Your Signet" : "Organization";
	if (input.variant === "S1") {
		return {
			groups: S1_GROUPS.map((group) => ({
				label: group === "Organization" ? organizationLabel : group,
				items: matches.filter((entry) => entry.group === group),
			})).filter((group) => group.items.length > 0),
			scope: null,
			scopes: [],
			inviteEntry,
		};
	}
	const scopes = (["personal", "organization"] as const).filter((scope) =>
		allowed.some((entry) => entry.scope === scope),
	);
	const scope = input.scope ?? allowed.find((entry) => entry.id === input.section)?.scope ?? scopes[0] ?? "personal";
	const inScope = search ? matches : matches.filter((entry) => entry.scope === scope);
	const order = search ? [...S2_GROUPS.personal, ...S2_GROUPS.organization] : S2_GROUPS[scope];
	return {
		groups: order
			.map((group) => ({ label: group, items: inScope.filter((entry) => entry.scopeGroup === group) }))
			.filter((group) => group.items.length > 0),
		scope,
		scopes,
		inviteEntry,
	};
}

export function firstOrganizationSection(user: SettingsNavUser, scope?: SettingsScope): SettingsSection {
	const visible = visibleOrganizationSettings(user);
	if (!scope && user.singleUser && visible.some((entry) => entry.id === "devices")) return "devices";
	if (!scope) return visible[0]?.id ?? "profile";
	const navigation = organizationSettingsNavigation({ user, variant: "S2", section: "profile", search: "", scope });
	return navigation.groups[0]?.items[0]?.id ?? "profile";
}

export const ACCOUNT_SETTINGS_LINKS = [
	{ label: "Profile", href: "#settings/profile" },
	{ label: "Devices & sessions", href: "#settings/devices" },
	{ label: "API keys", href: "#settings/api-keys" },
	{ label: "My agents", href: "#settings/my-agents" },
] as const;
