import { describe, expect, test } from "bun:test";
import {
	ACCOUNT_SETTINGS_LINKS,
	firstOrganizationSection,
	organizationSettingsNavigation,
	visibleOrganizationSettings,
} from "./settings-navigation";
import { settingsSection } from "./settings-sections";

const admin = { admin: true, compliance: false };
const member = { admin: false, compliance: false };
const compliance = { admin: false, compliance: true };

function ids(groups: readonly { readonly items: readonly { readonly id: string }[] }[]) {
	return groups.flatMap((group) => group.items.map((item) => item.id));
}

describe("organization settings navigation", () => {
	test("an administrator's settings split into a personal and an organization scope", () => {
		const personal = organizationSettingsNavigation({ user: admin, section: "devices", search: "" });
		expect(personal.scope).toBe("personal");
		expect(personal.scopes).toEqual(["personal", "organization"]);
		expect(personal.groups.map((group) => group.label)).toEqual(["Account", "Workspace", "About"]);
		expect(ids(personal.groups)).toEqual(["profile", "devices", "api-keys", "my-agents", "workspace", "licenses"]);
		const organization = organizationSettingsNavigation({ user: admin, section: "security", search: "" });
		expect(organization.scope).toBe("organization");
		expect(organization.groups.map((group) => group.label)).toEqual(["Organization", "Compliance", "Server"]);
		expect(ids(organization.groups)).toContain("security");
		expect(ids(organization.groups)).not.toContain("classifications");
		expect([...ids(personal.groups), ...ids(organization.groups)].sort()).toEqual(
			visibleOrganizationSettings(admin)
				.map((entry) => entry.id)
				.sort(),
		);
	});

	test("members never see administrator groups", () => {
		const visible = visibleOrganizationSettings(member).map((entry) => entry.id);
		expect(visible).toEqual(["profile", "devices", "api-keys", "my-agents", "workspace", "teams", "licenses"]);
		const organization = organizationSettingsNavigation({ user: member, section: "teams", search: "" });
		expect(organization.groups.map((group) => group.label)).toEqual(["Organization"]);
		for (const hidden of ["people", "security", "inference", "secrets", "audit", "access", "health", "advanced"])
			expect(visible).not.toContain(hidden);
	});

	test("the compliance group follows compliance authority, not the admin role", () => {
		const nav = organizationSettingsNavigation({ user: compliance, section: "audit", search: "" });
		const group = nav.groups.find((item) => item.label === "Compliance");
		expect(group?.items.map((item) => item.id)).toEqual(["classifications", "access", "audit"]);
		expect(ids(nav.groups)).not.toContain("people");
	});

	test("search spans both scopes", () => {
		const nav = organizationSettingsNavigation({ user: admin, section: "profile", search: "sso" });
		expect(ids(nav.groups)).toEqual(["security"]);
	});

	test("email setup is an administrator's organization section", () => {
		const nav = organizationSettingsNavigation({ user: admin, section: "profile", search: "smtp" });
		expect(ids(nav.groups)).toEqual(["email"]);
		expect(settingsSection("smtp")).toBe("email");
		expect(visibleOrganizationSettings(member).map((entry) => entry.id)).not.toContain("email");
		expect(visibleOrganizationSettings(compliance).map((entry) => entry.id)).not.toContain("email");
	});

	test("a single-user Signet keeps People, Teams, Agents and Access in reach", () => {
		const organization = organizationSettingsNavigation({ user: admin, section: "people", search: "" });
		for (const id of ["people", "teams", "org-agents", "access"]) expect(ids(organization.groups)).toContain(id);
		expect(organization.groups.map((group) => group.label)).toEqual(["Organization", "Compliance", "Server"]);
		expect(firstOrganizationSection(admin)).toBe("profile");
		expect(ids(organizationSettingsNavigation({ user: admin, section: "profile", search: "invite" }).groups)).toEqual([
			"people",
		]);
	});

	test("every settings item fits the shared section ids and has a one-sentence description", () => {
		for (const entry of visibleOrganizationSettings({ admin: true, compliance: true })) {
			expect(settingsSection(entry.id)).toBe(entry.id);
			expect(entry.description.endsWith(".")).toBe(true);
			expect(entry.label.length).toBeLessThanOrEqual(20);
		}
		expect(firstOrganizationSection(member)).toBe("profile");
		expect(firstOrganizationSection(admin, "organization")).toBe("general");
		expect(firstOrganizationSection(member, "organization")).toBe("teams");
	});

	test("old organization and account routes resolve to the merged Settings sections", () => {
		expect(settingsSection("users")).toBe("people");
		expect(settingsSection("roles")).toBe("people");
		expect(settingsSection("authentication")).toBe("security");
		expect(settingsSection("org-keys")).toBe("api-keys");
		expect(settingsSection("org-teams")).toBe("teams");
		expect(settingsSection("nonsense")).toBeUndefined();
		expect(ACCOUNT_SETTINGS_LINKS.map((link) => link.href)).toEqual([
			"#settings/profile",
			"#settings/devices",
			"#settings/api-keys",
			"#settings/my-agents",
		]);
	});
});
