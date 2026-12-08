import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthCard, AuthScreen, organizationContext } from "./auth-card";
import { authEntryKind, DeviceApprovalResult, invitationContinuationHref, invitationSsoProvider } from "./auth-entry";

test("invitation SSO accepts only the daemon's same-instance continuation route", () => {
	expect(invitationContinuationHref("/api/auth/sso/start?continuation=one-use-code", "https://org.example")).toBe(
		"/api/auth/sso/start?continuation=one-use-code",
	);
	for (const path of [
		"https://other.example/api/auth/sso/start?continuation=code",
		"/api/auth/sso/start?invite=secret",
		"/api/auth/sso/start?continuation=code&invite=secret",
		"/api/auth/sso/start?continuation=code#secret",
	])
		expect(invitationContinuationHref(path, "https://org.example")).toBeNull();
});

test("only approved desktop flows offer the secret-free Return to Signet link", () => {
	const desktop = renderToStaticMarkup(createElement(DeviceApprovalResult, { client: "desktop", decision: "approve" }));
	expect(desktop).toContain('href="signet://auth/complete"');
	expect(desktop).toContain("Return to Signet");
	expect(desktop).not.toContain("signet://auth/complete?");
	for (const props of [
		{ client: "cli", decision: "approve" },
		{ client: "desktop", decision: "deny" },
	] as const)
		expect(renderToStaticMarkup(createElement(DeviceApprovalResult, props))).not.toContain("signet://");
});

test("auth card identifies the organization and instance under the Signet wordmark", () => {
	const html = renderToStaticMarkup(
		createElement(
			AuthScreen,
			null,
			createElement(
				AuthCard,
				{
					title: "Approve device sign-in",
					description: "Review your device.",
					context: organizationContext("Acme", "https://org.example"),
				},
				"Device details",
			),
		),
	);
	expect(html).toContain("Acme · https://org.example");
	expect(html).toContain("Signet");
	expect(html).toContain("<h1");
	expect(organizationContext(undefined)).toBeUndefined();
});

test("invitation offers an SSO button only for an enabled non-password provider", () => {
	expect(invitationSsoProvider([{ id: "password", type: "password", enabled: true }])).toBeUndefined();
	expect(invitationSsoProvider([{ id: "oidc", type: "oidc", enabled: false }])).toBeUndefined();
	expect(invitationSsoProvider([{ id: "oidc", type: "oidc", enabled: true, label: "Company SSO" }])?.label).toBe(
		"Company SSO",
	);
});

test("uses the daemon's printed bootstrap URL and device approval URL", () => {
	expect(authEntryKind("/auth/setup", "team")).toBe("claim");
	expect(authEntryKind("/auth/claim", "team")).toBe("claim");
	expect(authEntryKind("/auth/device", "team")).toBe("device");
	expect(authEntryKind("/auth/invite", "team")).toBe("invite");
	expect(authEntryKind("/auth/invite/one-use-token", "team")).toBe("invite");
});

test("local mode never exposes organization entry screens", () => {
	for (const path of ["/auth/setup", "/auth/claim", "/auth/device", "/auth/invite"])
		expect(authEntryKind(path, "local")).toBeNull();
	expect(authEntryKind("/auth/invited-something-else", "team")).toBeNull();
});

test("reset links open the reset page and sign-in offers reset only when the instance does", async () => {
	expect(authEntryKind("/auth/reset/one-use-token", "team")).toBe("reset");
	expect(authEntryKind("/auth/reset", "team")).toBe("reset");
	expect(authEntryKind("/auth/reset/one-use-token", "local")).toBeNull();
	const { SignInScreen } = await import("./sign-in");
	const session = (passwordReset: boolean) => ({
		kind: "signed-out" as const,
		mode: "team",
		organizationName: "Acme",
		providers: [{ id: "password", type: "password", enabled: true, ...(passwordReset ? { passwordReset } : {}) }],
		reason: null,
		expired: false,
		renewal: false,
		permissions: [],
	});
	expect(renderToStaticMarkup(createElement(SignInScreen, { session: session(true) }))).toContain("Forgot password?");
	expect(renderToStaticMarkup(createElement(SignInScreen, { session: session(false) }))).not.toContain(
		"Forgot password?",
	);
});
