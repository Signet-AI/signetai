export const SETTINGS_SECTIONS = [
	"workspace",
	"network",
	"inference",
	"secrets",
	"api-keys",
	"connectors",
	"logs",
	"advanced",
	"licenses",
	"organization",
	"profile",
	"devices",
	"my-agents",
	"general",
	"people",
	"teams",
	"org-agents",
	"security",
	"email",
	"access",
	"audit",
	"health",
	"classifications",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

const SECTION_ALIASES: Readonly<Record<string, SettingsSection>> = {
	users: "people",
	roles: "people",
	"org-teams": "teams",
	"org-keys": "api-keys",
	authentication: "security",
	smtp: "email",
	mail: "email",
};

export function settingsSection(value: string | undefined): SettingsSection | undefined {
	if (!value) return undefined;
	return SETTINGS_SECTIONS.find((item) => item === value) ?? SECTION_ALIASES[value];
}
