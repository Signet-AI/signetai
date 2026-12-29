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
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname: path, origin: issuer } = new URL(request.url);
			if (path === "/jwks") return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
			if (path === "/token") {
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
