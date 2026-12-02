import { describe, expect, test } from "bun:test";
import {
	ACCOUNT_SETTINGS_LINKS,
	firstOrganizationSection,
	organizationSettingsNavigation,
	visibleOrganizationSettings,
} from "./settings-navigation";
import { settingsSection } from "./settings-sections";

const admin = { admin: true, compliance: false, singleUser: false };
const member = { admin: false, compliance: false, singleUser: false };
const compliance = { admin: false, compliance: true, singleUser: false };

function ids(groups: readonly { readonly items: readonly { readonly id: string }[] }[]) {
	return groups.flatMap((group) => group.items.map((item) => item.id));
}

describe("organization settings navigation", () => {
	test("S1 groups an administrator's settings into one shell", () => {
		const nav = organizationSettingsNavigation({ user: admin, variant: "S1", section: "profile", search: "" });
		expect(nav.groups.map((group) => group.label)).toEqual([
			"Account",
			"Workspace",
			"Organization",
			"Compliance",
			"System",
		]);
		expect(ids(nav.groups)).toContain("devices");
		expect(ids(nav.groups)).toContain("security");
		expect(ids(nav.groups)).not.toContain("classifications");
		expect(nav.scope).toBeNull();
	});

	test("members never see administrator groups", () => {
		const nav = organizationSettingsNavigation({ user: member, variant: "S1", section: "profile", search: "" });
		expect(nav.groups.map((group) => group.label)).toEqual(["Account", "Workspace", "Organization", "System"]);
		expect(ids(nav.groups)).toEqual(["profile", "devices", "api-keys", "my-agents", "workspace", "teams", "licenses"]);
		for (const hidden of ["people", "security", "inference", "secrets", "audit", "access", "health", "advanced"])
			expect(ids(nav.groups)).not.toContain(hidden);
	});

	test("the compliance group follows compliance authority, not the admin role", () => {
		const nav = organizationSettingsNavigation({ user: compliance, variant: "S1", section: "profile", search: "" });
		const group = nav.groups.find((item) => item.label === "Compliance");
		expect(group?.items.map((item) => item.id)).toEqual(["classifications", "access", "audit"]);
		expect(ids(nav.groups)).not.toContain("people");
	});

	test("S2 scopes the same pages behind a Personal and organization switch", () => {
		const personal = organizationSettingsNavigation({ user: admin, variant: "S2", section: "devices", search: "" });
		expect(personal.scope).toBe("personal");
		expect(personal.scopes).toEqual(["personal", "organization"]);
		expect(ids(personal.groups)).toEqual(["profile", "devices", "api-keys", "my-agents", "workspace", "licenses"]);
		const organization = organizationSettingsNavigation({
			user: admin,
			variant: "S2",
			section: "security",
			search: "",
		});
		expect(organization.scope).toBe("organization");
		expect(organization.groups.map((group) => group.label)).toEqual(["Organization", "Compliance", "Server"]);
		const s1 = organizationSettingsNavigation({ user: admin, variant: "S1", section: "security", search: "" });
		expect([...ids(personal.groups), ...ids(organization.groups)].sort()).toEqual(ids(s1.groups).sort());
	});

	test("search spans both scopes", () => {
		const nav = organizationSettingsNavigation({ user: admin, variant: "S2", section: "profile", search: "sso" });
		expect(ids(nav.groups)).toEqual(["security"]);
	});

	test("a single-user Signet hides people, teams and classifications behind an invite entry", () => {
		const solo = { admin: true, compliance: true, singleUser: true };
		const nav = organizationSettingsNavigation({ user: solo, variant: "S1", section: "profile", search: "" });
		expect(nav.inviteEntry).toBe(true);
		expect(nav.groups.map((group) => group.label)).toContain("Your Signet");
		for (const hidden of ["people", "teams", "access", "classifications"])
			expect(ids(nav.groups)).not.toContain(hidden);
		expect(visibleOrganizationSettings(solo).map((entry) => entry.id)).toContain("general");
		expect(firstOrganizationSection(solo)).toBe("devices");
		expect(firstOrganizationSection(admin)).toBe("profile");
		expect(
			organizationSettingsNavigation({ user: admin, variant: "S1", section: "profile", search: "" }).inviteEntry,
		).toBe(false);
	});

	test("every settings item fits the shared section ids and has a one-sentence description", () => {
		for (const entry of visibleOrganizationSettings({ admin: true, compliance: true, singleUser: false })) {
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
