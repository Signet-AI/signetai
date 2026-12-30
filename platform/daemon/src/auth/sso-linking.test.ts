import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authCookieNames } from "@signet/core/auth-cookies";
import { resolveWorkspaceLayout } from "@signet/core";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { closeDbAccessor } from "../db/owner/accessor";
import { closeDbOwner } from "../db/owner/runtime";
import { registerOrganizationRoutes } from "../http/routes/organization-routes";
import { parseAuthConfig } from "./config";
import { authCookieSuffix } from "./cookies";
import { createIdentityMiddleware } from "./identity-middleware";
import { setOrganizationRequiresTeam } from "./organization-mode-guard";
import * as secrets from "../secrets/secrets";
import * as store from "./organization-store";
import { ensureSetupToken, organizationQuery, organizationWrite, statement } from "./organization-store";
import { generateSecret } from "./tokens";

const PASSWORD = "test password";
const initialSignetPath = process.env.SIGNET_PATH;
const config = parseAuthConfig({ mode: "team" }, "/isolated");

interface Person {
	readonly sub: string;
	readonly email: string;
	readonly email_verified?: boolean;
	readonly groups?: readonly string[];
}

async function fakeProvider() {
	const { privateKey, publicKey } = await generateKeyPair("RS256");
	const jwk = await exportJWK(publicKey);
	const codes = new Map<string, Person & { nonce: string }>();
	let issued = 0;
	let interrupt = async () => {};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname: path, origin: issuer } = new URL(request.url);
			if (path === "/jwks") return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
			if (path === "/token") {
				await interrupt();
				const person = codes.get(new URLSearchParams(await request.text()).get("code") ?? "");
				if (!person) return Response.json({ error: "invalid_grant" }, { status: 400 });
				const { sub, ...claims } = person;
				return Response.json({
					id_token: await new SignJWT({ email_verified: true, ...claims })
						.setProtectedHeader({ alg: "RS256", kid: "test-key" })
						.setIssuer(issuer)
						.setAudience("client")
						.setSubject(sub)
						.setIssuedAt()
						.setExpirationTime("5m")
						.sign(privateKey),
				});
			}
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/jwks`,
			});
		},
	});
	return {
		issuer: server.url.origin,
		answer(authorizeUrl: string, person: Person) {
			const query = new URL(authorizeUrl).searchParams;
			const code = `code-${++issued}`;
			codes.set(code, { ...person, nonce: query.get("nonce") ?? "" });
			return `/api/auth/sso/callback?state=${query.get("state")}&code=${code}`;
		},
		whileAnswering(run: () => Promise<unknown>) {
			interrupt = async () => {
				await run();
			};
		},
		stop: () => server.stop(true),
	};
}

let dir = "";
let app: Hono;
let names = authCookieNames("0".repeat(16), false);
let provider: Awaited<ReturnType<typeof fakeProvider>>;
let admin: Browser;

class Browser {
	readonly cookies = new Map<string, string>();
	id = "";
	async send(path: string, method = "GET", body?: unknown): Promise<Response> {
		const response = await app.request(path, {
			method,
			headers: {
				"content-type": "application/json",
				cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
				"x-signet-csrf": this.cookies.get(names.csrf) ?? "",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		for (const cookie of response.headers.getSetCookie()) {
			const [pair = ""] = cookie.split(";");
			const name = pair.slice(0, pair.indexOf("="));
			const value = pair.slice(name.length + 1);
			if (value) this.cookies.set(name, value);
			else this.cookies.delete(name);
		}
		return response;
	}
	get signedIn(): boolean {
		return this.cookies.has(names.session);
	}
	async signIn(username: string, password = PASSWORD): Promise<Response> {
		const response = await this.send("/api/auth/login", "POST", { username, password });
		if (response.ok) this.id = (await response.clone().json()).user.id;
		return response;
	}
	async ssoStart(): Promise<string> {
		const response = await this.send("/api/auth/sso/start");
		expect(response.status).toBe(302);
		return response.headers.get("location") ?? "";
	}
	async ssoSignIn(person: Person): Promise<Response> {
		return this.send(provider.answer(await this.ssoStart(), person));
	}
	async whoami() {
		return (await this.send("/api/auth/whoami")).json();
	}
}

async function invited(username: string, role = "member"): Promise<Browser> {
	const invite = await (await admin.send("/api/org/invites", "POST", { role, groupIds: [] })).json();
	const browser = new Browser();
	const accepted = await browser.send("/api/auth/invites/accept", "POST", {
		token: new URL(invite.inviteUrl).pathname.split("/").pop(),
		username,
		displayName: username,
		password: PASSWORD,
	});
	expect(accepted.status).toBe(200);
	browser.id = (await accepted.json()).user.id;
	return browser;
}
const settings = (change: Record<string, unknown>) => admin.send("/api/org/settings", "PATCH", change);
const oidc = (issuer = provider.issuer) => ({ issuer, clientId: "client", allowedDomains: [] });
const storeLink = (userId: string, subject: string, issuer = provider.issuer) =>
	organizationWrite([statement("UPDATE users SET oidc_issuer=?,oidc_subject=? WHERE id=?", [issuer, subject, userId])]);
const policy = () => organizationQuery(statement("SELECT password_login,require_sso FROM organization", [], "get"));

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-sso-"));
	process.env.SIGNET_PATH = dir;
	writeFileSync(join(dir, "agent.yaml"), "embedding:\n  provider: none\n");
	await initTestDbAccessor(resolveWorkspaceLayout(dir).database, { agentsDir: dir });
	const secret = generateSecret();
	names = authCookieNames(authCookieSuffix(secret) ?? "", false);
	app = new Hono();
	app.use("*", createIdentityMiddleware(config, secret));
	registerOrganizationRoutes(app, config, dir, 3850);
	provider = await fakeProvider();
	admin = new Browser();
	const claimed = await admin.send("/api/org/claim", "POST", {
		setupToken: await ensureSetupToken(),
		organizationName: "Acme",
		admin: { username: "admin", displayName: "Admin", password: PASSWORD },
	});
	expect(claimed.status).toBe(200);
	admin.id = (await claimed.json()).user.id;
	expect((await settings({ oidc: oidc() })).status).toBe(200);
});
afterEach(async () => {
	setOrganizationRequiresTeam(false);
	await provider.stop();
	await closeDbOwner();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
	if (initialSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = initialSignetPath;
});

describe("single sign-on stays a way in for an administrator", () => {
	const OPEN = { password_login: 1, require_sso: 0 };
	test.each([{ requireSso: true }, { passwordLogin: false }, { requireSso: true, passwordLogin: false }])(
		"%j is refused until an active administrator is linked to the configured provider",
		async (change) => {
			const member = await invited("member");
			await storeLink(member.id, "member");
			const former = await invited("former", "admin");
			await storeLink(former.id, "former");
			await admin.send(`/api/org/users/${former.id}/deactivate`, "POST", { mode: "keep", dryRun: false });
			await storeLink(admin.id, "admin", "https://other.example");

			const refused = await settings(change);
			expect(refused.status).toBe(409);
			const body = await refused.json();
			expect(body.reason).toBe("sso_administrator_required");
			expect(body.error).toContain("Settings > Profile");
			expect(body.error).toContain("invite one who joins with a password");
			expect(await policy()).toEqual(OPEN);
			expect((await new Browser().signIn("admin")).status).toBe(200);

			await storeLink(admin.id, "admin");
			expect((await settings(change)).status).toBe(200);
			expect((await new Browser().signIn("admin")).status).toBe(403);
			const sso = new Browser();
			await sso.ssoSignIn({ sub: "admin", email: "admin@acme.test" });
			expect((await sso.whoami()).user.id).toBe(admin.id);
		},
	);

	test.each([{ requireSso: true }, { passwordLogin: false }])(
		"with %j the issuer changes only to one an administrator is linked to",
		async (change) => {
			await storeLink(admin.id, "admin");
			expect((await settings(change)).status).toBe(200);
			const next = { ...oidc("https://next.example"), clientSecretRef: "SSO_NEXT" };
			const read = spyOn(secrets, "getSecret").mockResolvedValue("fixture-secret");
			try {
				for (const response of [await settings({ oidc: next }), await admin.send("/api/org/sso", "POST", next)]) {
					expect(response.status).toBe(409);
					expect((await response.json()).reason).toBe("sso_administrator_required");
				}
			} finally {
				read.mockRestore();
			}
			expect((await (await admin.send("/api/org/settings")).json()).oidc.issuer).toBe(provider.issuer);
			expect((await settings({ oidc: { ...oidc(), clientId: "rotated" } })).status).toBe(200);
			expect(
				(await settings({ requireSso: false, passwordLogin: true, oidc: oidc("https://next.example") })).status,
			).toBe(200);
		},
	);

	test("an organization that is already locked can still change other settings and loosen sign-in", async () => {
		await organizationWrite([statement("UPDATE organization SET require_sso=1")]);
		expect((await settings({ name: "Renamed", requireSso: true, passwordLogin: true })).status).toBe(200);
		expect((await settings({ requireSso: false })).status).toBe(200);
		expect(await policy()).toEqual(OPEN);
	});

	test("the last linked administrator is not demoted or deactivated, one of two is", async () => {
		const plain = await invited("plain", "admin");
		const linked = await invited("linked", "admin");
		await storeLink(linked.id, "linked");
		expect((await settings({ requireSso: true })).status).toBe(200);
		const demote = (id: string) => admin.send(`/api/org/users/${id}`, "PATCH", { role: "member" });
		const deactivate = (id: string, dryRun: boolean) =>
			admin.send(`/api/org/users/${id}/deactivate`, "POST", { mode: "keep", dryRun });
		for (const response of [
			await demote(linked.id),
			await deactivate(linked.id, true),
			await deactivate(linked.id, false),
		]) {
			expect(response.status).toBe(409);
			const body = await response.json();
			expect(body.reason).toBe("last_sso_administrator");
			expect(body.error).toContain("Settings > Profile");
			expect(body.error).toContain("turn password sign-in on and Require single sign-on off");
		}
		expect((await linked.whoami()).user).toMatchObject({ id: linked.id, role: "admin" });
		expect((await admin.send(`/api/org/users/${linked.id}`, "PATCH", { displayName: "Renamed" })).status).toBe(200);
		expect((await demote(plain.id)).status).toBe(200);

		await storeLink(admin.id, "admin");
		expect((await demote(linked.id)).status).toBe(200);
	});

	test("two removals at once leave one linked administrator", async () => {
		const pair = [await invited("first", "admin"), await invited("second", "admin")];
		for (const person of pair) await storeLink(person.id, person.id);
		expect((await settings({ requireSso: true })).status).toBe(200);
		const [first, second] = pair;
		const results = await Promise.all([
			admin.send(`/api/org/users/${first?.id}`, "PATCH", { role: "member" }),
			admin.send(`/api/org/users/${second?.id}/deactivate`, "POST", { mode: "keep", dryRun: false }),
		]);
		expect(results.filter((response) => response.ok)).toHaveLength(1);
		const refused = results.find((response) => !response.ok);
		expect(refused?.status).toBe(409);
		expect(await refused?.json()).toMatchObject({ reason: "last_sso_administrator" });
	});

	test("requiring SSO and demoting the only linked administrator at once cannot both pass", async () => {
		const linked = await invited("linked", "admin");
		await storeLink(linked.id, "linked");
		const results = await Promise.all([
			settings({ requireSso: true }),
			admin.send(`/api/org/users/${linked.id}`, "PATCH", { role: "member" }),
		]);
		expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
	});

	test("claiming starts with password sign-in, whatever an earlier organization required", async () => {
		await organizationWrite([
			statement(
				"UPDATE organization SET claimed_at=NULL,claimed_by=NULL,conversion_job_id=NULL,require_sso=1,password_login=0",
			),
		]);
		const next = new Browser();
		const claimed = await next.send("/api/org/claim", "POST", {
			setupToken: await ensureSetupToken(),
			organizationName: "Acme again",
			admin: { username: "again", displayName: "Again", password: PASSWORD },
		});
		expect(claimed.status).toBe(200);
		expect((await new Browser().signIn("again")).status).toBe(200);
	});
});

describe("people link their own single sign-on identity", () => {
	const person = { sub: "alice-subject", email: "alice@idp.test" };
	const EXPIRED = "/#settings/profile/link_expired";
	let alice: Browser;
	beforeEach(async () => {
		alice = await invited("alice");
	});
	const start = (browser: Browser, password = PASSWORD) =>
		browser.send("/api/auth/identity/link", "POST", { password });
	const begin = async (browser: Browser): Promise<string> => {
		const response = await start(browser);
		expect(response.status).toBe(200);
		return (await response.json()).url;
	};
	const finish = async (browser: Browser, authorizeUrl: string, answer: Person = person) =>
		(await browser.send(provider.answer(authorizeUrl, answer))).headers.get("location");
	const link = async (browser: Browser, answer: Person = person) => finish(browser, await begin(browser), answer);
	const identities = () =>
		organizationQuery(
			statement(
				"SELECT id,oidc_issuer AS issuer,oidc_subject AS subject FROM users WHERE oidc_subject IS NOT NULL ORDER BY id",
				[],
				"all",
			),
		);
	const audited = (action: string) =>
		organizationQuery(
			statement("SELECT actor_user_id AS actor,target_id AS target FROM audit_events WHERE action=?", [action], "all"),
		);
	const ssoStatus = async (browser: Browser) => (await (await browser.send("/api/auth/profile")).json()).singleSignOn;

	test("a locked-out administrator links from a live session and signs in again with SSO", async () => {
		await organizationWrite([statement("UPDATE organization SET require_sso=1")]);
		expect((await new Browser().signIn("admin")).status).toBe(403);
		expect(await link(admin, { sub: "admin-subject", email: "admin@idp.test" })).toBe("/#settings/profile/linked");
		const again = new Browser();
		expect((await again.ssoSignIn({ sub: "admin-subject", email: "admin@idp.test" })).headers.get("location")).toBe(
			"/",
		);
		expect((await again.whoami()).user).toMatchObject({ id: admin.id, role: "admin" });
	});

	test("linking keeps the account, its password and an audit record, and SSO reaches the same account", async () => {
		expect(await ssoStatus(alice)).toEqual({ status: "unlinked", canUnlink: false });
		expect(await link(alice)).toBe("/#settings/profile/linked");
		expect(await identities()).toEqual([{ id: alice.id, issuer: provider.issuer, subject: person.sub }]);
		expect(await ssoStatus(alice)).toEqual({ status: "linked", canUnlink: true });
		expect(await audited("user.sso_linked")).toEqual([{ actor: alice.id, target: alice.id }]);
		const sso = new Browser();
		await sso.ssoSignIn(person);
		expect((await sso.whoami()).user.id).toBe(alice.id);
		expect((await new Browser().signIn("alice")).status).toBe(200);
	});

	test("a wrong password starts nothing, and guesses share the sign-in limit", async () => {
		const wrong = await start(alice, "not the password");
		expect(wrong.status).toBe(403);
		expect(await wrong.json()).toMatchObject({ reason: "wrong_password" });
		const statuses: number[] = [];
		for (let guess = 0; guess < 5; guess++) statuses.push((await start(alice, "not the password")).status);
		expect(statuses).toEqual([403, 403, 403, 403, 429]);
		expect((await start(alice)).status).toBe(429);
	});

	test("an identity of someone else is refused without naming them, and a linked person is not switched", async () => {
		expect(await link(alice)).toBe("/#settings/profile/linked");
		const bob = await invited("bob");
		expect(await link(bob)).toBe("/#settings/profile/identity_in_use");
		expect(await ssoStatus(bob)).toEqual({ status: "unlinked", canUnlink: false });
		const switched = await start(alice);
		expect(switched.status).toBe(409);
		expect(await switched.json()).toMatchObject({ reason: "already_linked" });
		expect(await identities()).toEqual([{ id: alice.id, issuer: provider.issuer, subject: person.sub }]);
	});

	test("two people claiming one identity at once, or one person two, leave one link", async () => {
		const bob = await invited("bob");
		const race = await Promise.all([finish(alice, await begin(alice)), finish(bob, await begin(bob))]);
		expect(race.sort()).toEqual(["/#settings/profile/identity_in_use", "/#settings/profile/linked"]);
		expect(await identities()).toHaveLength(1);
	});

	test("an answer that arrives after another link of the same person does not switch the identity", async () => {
		const url = await begin(alice);
		await storeLink(alice.id, "first");
		expect(await finish(alice, url)).toBe("/#settings/profile/already_linked");
		expect(await identities()).toEqual([{ id: alice.id, issuer: provider.issuer, subject: "first" }]);
	});

	test("an answer works once", async () => {
		const callback = provider.answer(await begin(alice), person);
		const state = alice.cookies.get(names.state) ?? "";
		expect((await alice.send(callback)).headers.get("location")).toBe("/#settings/profile/linked");
		expect((await alice.send("/api/auth/identity/unlink", "POST", { password: PASSWORD })).status).toBe(200);
		alice.cookies.set(names.state, state);
		expect((await alice.send(callback)).status).toBe(401);
		expect(await identities()).toEqual([]);
	});

	test("an answer counts only in the session that asked, and burns the attempt elsewhere", async () => {
		const bob = await invited("bob");
		const second = new Browser();
		await second.signIn("alice");
		for (const other of [bob, second, new Browser()]) {
			const callback = provider.answer(await begin(alice), person);
			other.cookies.set(names.state, alice.cookies.get(names.state) ?? "");
			const signedIn = other.signedIn;
			expect((await other.send(callback)).headers.get("location")).toBe(EXPIRED);
			expect(other.signedIn).toBe(signedIn);
			expect((await alice.send(callback)).status).toBe(401);
		}
		const withoutCookie = provider.answer(await begin(alice), person);
		alice.cookies.delete(names.state);
		expect((await alice.send(withoutCookie)).headers.get("location")).toBe("/#settings/profile/invalid_credential");
		expect(await identities()).toEqual([]);
	});

	test("an answer is refused once the session that asked is revoked, even while the provider is answering", async () => {
		const early = provider.answer(await begin(alice), person);
		const session = alice.cookies.get(names.session)?.split("_").slice(2, 4).join("_") ?? "";
		const revoke = () =>
			organizationWrite([statement("UPDATE auth_sessions SET revoked_at='2026-01-01' WHERE id=?", [session])]);
		provider.whileAnswering(revoke);
		expect((await alice.send(early)).headers.get("location")).toBe("/#settings/profile/org_policy");
		expect(await identities()).toEqual([]);
	});

	test("an answer is refused when the provider changes while it is answering", async () => {
		const url = await begin(alice);
		provider.whileAnswering(async () => {
			expect((await settings({ oidc: oidc("https://next.example") })).status).toBe(200);
		});
		expect(await finish(alice, url)).toBe(EXPIRED);
		expect(await identities()).toEqual([]);
		expect(await audited("user.sso_linked")).toEqual([]);
	});

	test("administrators without a password survive a provider change the documented ways", async () => {
		await storeLink(admin.id, "old-subject", "https://old.example");
		await organizationWrite([
			statement("UPDATE users SET password_hash=NULL,email='admin@idp.test' WHERE id=?", [admin.id]),
		]);
		expect(await ssoStatus(admin)).toEqual({ status: "other_provider", canUnlink: false });
		const joining = { sub: "new-subject", email: "admin@idp.test" };
		expect((await admin.send(`/api/org/users/${admin.id}`, "PATCH", { email: null })).status).toBe(200);
		const invite = await (await admin.send("/api/org/invites", "POST", { role: "admin", groupIds: [] })).json();
		const joined = new Browser();
		const { ssoStartPath } = await (
			await joined.send("/api/auth/invites/accept", "POST", {
				token: new URL(invite.inviteUrl).pathname.split("/").pop(),
				username: "again",
				displayName: "Again",
			})
		).json();
		const authorize = (await joined.send(ssoStartPath)).headers.get("location") ?? "";
		expect((await joined.send(provider.answer(authorize, joining))).headers.get("location")).toBe("/");
		const { user } = await joined.whoami();
		expect(user.role).toBe("admin");

		const withPassword = await invited("second", "admin");
		expect(await link(withPassword, { sub: "second-subject", email: "second@idp.test" })).toBe(
			"/#settings/profile/linked",
		);
		await admin.send(`/api/org/users/${user.id}/deactivate`, "POST", { mode: "keep", dryRun: false });
		expect((await settings({ requireSso: true })).status).toBe(200);
	});

	test("an attempt expires after ten minutes", async () => {
		const url = await begin(alice);
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now + 600_001);
		try {
			expect(await finish(alice, url)).toBe(EXPIRED);
		} finally {
			clock.mockRestore();
		}
		expect(await identities()).toEqual([]);
	});

	test("a sign-in answer never links, and a link answer never signs in", async () => {
		const signInUrl = await alice.ssoStart();
		expect((await alice.send(provider.answer(signInUrl, person))).status).toBe(403);
		expect(await identities()).toEqual([]);

		const linkUrl = await begin(alice);
		const crossed = new URL(provider.answer(signInUrl, person), "http://localhost");
		crossed.searchParams.set("state", new URL(linkUrl).searchParams.get("state") ?? "");
		expect((await alice.send(`${crossed.pathname}${crossed.search}`)).headers.get("location")).toBe(
			"/#settings/profile/invalid_credential",
		);
		expect(await identities()).toEqual([]);

		await storeLink(alice.id, person.sub);
		const bob = await invited("bob");
		const callback = provider.answer(await begin(bob), person);
		const stranger = new Browser();
		stranger.cookies.set(names.state, bob.cookies.get(names.state) ?? "");
		await stranger.send(callback);
		expect(stranger.signedIn).toBe(false);
		expect((await bob.whoami()).user.id).toBe(bob.id);
	});

	test("an identity that could not sign in is not linked", async () => {
		await settings({ oidc: { ...oidc(), allowedDomains: ["acme.test"] } });
		expect(await link(alice)).toBe("/#settings/profile/email_domain_not_allowed");
		expect(await link(alice, { ...person, email: "alice@acme.test", email_verified: false })).toBe(
			"/#settings/profile/email_unverified",
		);
		expect(await identities()).toEqual([]);
	});

	test("only an unrestricted session of the person can link or unlink", async () => {
		const foreign = new Browser();
		foreign.cookies.set(names.session, `sig_ses_ses_${"a".repeat(32)}_${"b".repeat(43)}`);
		const { secret } = await (
			await admin.send("/api/auth/api-keys", "POST", {
				name: "admin key",
				permissions: ["recall", "admin"],
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			})
		).json();
		const bearer = (path: string, token: string) =>
			app.request(path, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				body: JSON.stringify(path.includes("identity") ? { password: PASSWORD } : {}),
			});
		const derived = new Browser();
		for (const cookie of (await bearer("/api/auth/session", secret)).headers.getSetCookie()) {
			const [name = "", value = ""] = (cookie.split(";")[0] ?? "").split("=");
			derived.cookies.set(name, value);
		}
		const bound = await invited("bound");
		await organizationWrite([
			statement(
				"UPDATE auth_sessions SET permission_ceiling_json=json_object('permissions',json_array('recall'),'agentId',(SELECT personal_agent_id FROM users WHERE id=?),'projects',NULL) WHERE user_id=?",
				[bound.id, bound.id],
			),
		]);
		for (const path of ["/api/auth/identity/link", "/api/auth/identity/unlink"]) {
			expect((await foreign.send(path, "POST", { password: PASSWORD })).status).toBe(401);
			expect((await new Browser().send(path, "POST", { password: PASSWORD })).status).toBe(401);
			expect((await bearer(path, secret)).status).toBe(403);
			for (const browser of [derived, bound]) {
				const refused = await browser.send(path, "POST", { password: PASSWORD });
				expect(refused.status).toBe(403);
				expect(await refused.json()).toMatchObject({ reason: "permission" });
			}
			expect((await alice.send(path, "POST", { password: PASSWORD, userId: admin.id })).status).toBe(400);
		}
	});

	test("unlinking needs the password and another way in, and drops provider-managed teams", async () => {
		expect(await link(alice)).toBe("/#settings/profile/linked");
		await organizationWrite([
			statement("INSERT INTO groups(id,name,managed_by) VALUES('grp_idp','Provider team','idp')"),
			statement("INSERT INTO group_members(group_id,user_id,role,managed_by) VALUES('grp_idp',?,'member','idp')", [
				alice.id,
			]),
			statement("UPDATE organization SET require_sso=1"),
		]);
		const unlink = (password = PASSWORD) => alice.send("/api/auth/identity/unlink", "POST", { password });
		expect(await (await unlink("not the password")).json()).toMatchObject({ reason: "wrong_password" });
		expect(await ssoStatus(alice)).toEqual({ status: "linked", canUnlink: false });
		const refused = await unlink();
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ reason: "sso_required" });
		await organizationWrite([statement("UPDATE organization SET require_sso=0")]);
		expect((await unlink()).status).toBe(200);
		expect(await identities()).toEqual([]);
		expect(await audited("user.sso_unlinked")).toEqual([{ actor: alice.id, target: alice.id }]);
		expect((await alice.whoami()).user.groups.map((group: { id: string }) => group.id)).toEqual(["everyone"]);
		expect(await (await unlink()).json()).toMatchObject({ reason: "not_linked" });
	});

	test("a sign-in that was under way when the person unlinked neither signs in nor restores provider teams", async () => {
		await settings({ oidc: { ...oidc(), groupClaim: "groups", groupMap: { staff: "grp_staff" } } });
		await link(alice);
		const staff = { ...person, groups: ["staff"] };
		const members = () =>
			organizationQuery(statement("SELECT user_id AS id FROM group_members WHERE group_id='grp_staff'", [], "all"));
		await new Browser().ssoSignIn(staff);
		expect(await members()).toEqual([{ id: alice.id }]);

		const late = new Browser();
		const answer = provider.answer(await late.ssoStart(), staff);
		const write = organizationWrite;
		let unlinked = 0;
		const writes = spyOn(store, "organizationWrite").mockImplementationOnce(async (...args) => {
			unlinked = (await alice.send("/api/auth/identity/unlink", "POST", { password: PASSWORD })).status;
			return write(...args);
		});
		try {
			await late.send(answer);
		} finally {
			writes.mockRestore();
		}
		expect(unlinked).toBe(200);
		expect(late.signedIn).toBe(false);
		expect(await members()).toEqual([]);
		expect(await identities()).toEqual([]);
	});

	test("after the provider changed, a person unlinks the old identity and links the new one", async () => {
		await storeLink(alice.id, "old-subject", "https://old.example");
		expect(await ssoStatus(alice)).toEqual({ status: "other_provider", canUnlink: true });
		expect((await start(alice)).status).toBe(409);
		expect((await alice.send("/api/auth/identity/unlink", "POST", { password: PASSWORD })).status).toBe(200);
		expect(await link(alice)).toBe("/#settings/profile/linked");
	});

	test("requiring SSO and unlinking the only linked administrator at once cannot both pass", async () => {
		await link(admin, { sub: "admin-subject", email: "admin@idp.test" });
		const results = await Promise.all([
			settings({ requireSso: true }),
			admin.send("/api/auth/identity/unlink", "POST", { password: PASSWORD }),
		]);
		expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
	});

	test("a refused sign-in names the step that opens the account", async () => {
		const message = async (answer: Person) => (await (await new Browser().ssoSignIn(answer)).json()).error;
		const email = { sub: "new-subject", email: "Alice@idp.test" };
		await admin.send(`/api/org/users/${alice.id}`, "PATCH", { email: "alice@idp.test" });
		const step = "sign in with your password and link single sign-on in Settings > Profile";
		for (const allowedDomains of [[], ["idp.test"]]) {
			await settings({ oidc: { ...oidc(), allowedDomains } });
			expect(await message(email)).toContain(`already exists, but this sign-in is not linked to it; ${step}`);
		}
		await settings({ oidc: oidc() });
		const stranger = await message({ sub: "stranger", email: "stranger@idp.test" });
		expect(stranger).toContain(step);
		expect(stranger).toContain("ask an administrator for an invitation");
		await organizationWrite([statement("UPDATE organization SET require_sso=1")]);
		expect(await message(email)).toContain(
			"ask an administrator to turn password sign-in on and Require single sign-on off",
		);
		await organizationWrite([statement("UPDATE users SET password_hash=NULL WHERE id=?", [alice.id])]);
		expect(await message(email)).toContain("PATCH /api/org/users/:id");
		await organizationWrite([statement("UPDATE users SET status='deactivated' WHERE id=?", [alice.id])]);
		expect(await message(email)).toContain("ask an administrator to reactivate it");
	});
});

test("an invitation is not accepted with a password while password sign-in is off, and stays usable", async () => {
	await storeLink(admin.id, "admin");
	expect((await settings({ passwordLogin: false })).status).toBe(200);
	const invite = await (await admin.send("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
	const joining = new Browser();
	const accept = (account: { password?: string }) =>
		joining.send("/api/auth/invites/accept", "POST", {
			token: new URL(invite.inviteUrl).pathname.split("/").pop(),
			username: "joining",
			displayName: "Joining",
			...account,
		});
	const refused = await accept({ password: PASSWORD });
	expect(refused.status).toBe(403);
	const body = await refused.json();
	expect(body.reason).toBe("password_login_disabled");
	expect(body.required).toContain("Join with single sign-on instead");
	expect(joining.signedIn).toBe(false);
	expect(await organizationQuery(statement("SELECT count(*) AS n FROM users", [], "get"))).toEqual({ n: 1 });

	const { ssoStartPath } = await (await accept({})).json();
	const authorize = (await joining.send(ssoStartPath)).headers.get("location") ?? "";
	await joining.send(provider.answer(authorize, { sub: "joining", email: "joining@idp.test" }));
	expect((await joining.whoami()).user.email).toBe("joining@idp.test");
});
