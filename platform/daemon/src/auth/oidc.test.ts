import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { closeDbAccessor } from "../db/owner/accessor";
import { oidcCallback, oidcStart } from "./oidc";
import {
	claimOrganization,
	digest,
	ensureSetupToken,
	organizationQuery,
	organizationWrite,
	statement,
} from "./organization-store";
import { generateSecret } from "./tokens";

let dir = "";
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-oidc-"));
	await initTestDbAccessor(join(dir, "data.db"), { agentsDir: dir });
	const token = await ensureSetupToken();
	await claimOrganization({
		setupToken: token ?? "",
		organizationName: "Acme",
		admin: { username: "admin", displayName: "Admin", password: "test password" },
	});
});
afterEach(async () => {
	await (await import("../db/owner/runtime")).closeDbOwner();
	Bun.gc(true);
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});
describe("OIDC identity", () => {
	test("PKCE, signed identity, domain JIT, nonce, one-use state, and idp groups", async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256");
		const jwk = await exportJWK(publicKey);
		let nonce = "";
		let verifier = "";
		let claimsGroups = ["engineering"];
		let issuer = "";
		let badNonce = false;
		let discoveryRequests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/.well-known/openid-configuration") {
					discoveryRequests++;
					return Response.json({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						jwks_uri: `${issuer}/jwks`,
					});
				}
				if (url.pathname === "/jwks")
					return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
				if (url.pathname === "/token") {
					const form = new URLSearchParams(await req.text());
					verifier = form.get("code_verifier") ?? "";
					return Response.json({
						id_token: await new SignJWT({
							email: "alice@acme.test",
							email_verified: true,
							name: "Alice",
							nonce: badNonce ? "wrong" : nonce,
							groups: claimsGroups,
						})
							.setProtectedHeader({ alg: "RS256", kid: "test-key" })
							.setIssuer(issuer)
							.setAudience("client")
							.setSubject("alice-subject")
							.setIssuedAt()
							.setExpirationTime("5m")
							.sign(privateKey),
					});
				}
				return new Response(null, { status: 404 });
			},
		});
		issuer = `http://127.0.0.1:${server.port}`;
		try {
			await organizationWrite([
				statement("UPDATE organization SET oidc_json = ?", [
					JSON.stringify({
						issuer,
						clientId: "client",
						allowedDomains: ["acme.test"],
						groupClaim: "groups",
						groupMap: { engineering: "grp_eng" },
					}),
				]),
				statement(
					"INSERT INTO groups (id,name,managed_by,idp_group) VALUES ('grp_eng','Engineering','idp','engineering')",
				),
			]);
			const start = await oidcStart("http://signet.test");
			await oidcStart("http://signet.test");
			expect(discoveryRequests).toBe(1);
			await organizationWrite([statement("UPDATE users SET email='Alice@ACME.test' WHERE username='admin'")]);
			const taken = await oidcStart("http://signet.test");
			nonce = new URL(taken.url).searchParams.get("nonce") ?? "";
			await expect(
				oidcCallback({ state: taken.state, code: "code", cookieState: taken.state }, "http://signet.test"),
			).rejects.toThrow("An account with this email already exists");
			expect(await organizationQuery(statement("SELECT count(*) AS n FROM users", [], "get"))).toEqual({ n: 1 });
			await organizationWrite([statement("UPDATE users SET email=NULL WHERE username='admin'")]);
			const auth = new URL(start.url);
			nonce = auth.searchParams.get("nonce") ?? "";
			expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
			const session = await oidcCallback(
				{ state: start.state, code: "code", cookieState: start.state },
				"http://signet.test",
			);
			expect(session.user.username).toContain("alice");
			expect(verifier.length).toBeGreaterThan(40);
			expect(
				await organizationQuery(
					statement("SELECT group_id FROM group_members WHERE user_id = ? ORDER BY group_id", [session.user.id], "all"),
				),
			).toEqual([{ group_id: "everyone" }, { group_id: "grp_eng" }]);
			await expect(
				oidcCallback({ state: start.state, code: "code", cookieState: start.state }, "http://signet.test"),
			).rejects.toThrow();
			claimsGroups = [];
			const again = await oidcStart("http://signet.test");
			nonce = new URL(again.url).searchParams.get("nonce") ?? "";
			const login = await oidcCallback(
				{ state: again.state, code: "code", cookieState: again.state },
				"http://signet.test",
			);
			expect(login.user.id).toBe(session.user.id);
			expect(
				await organizationQuery(
					statement("SELECT group_id FROM group_members WHERE user_id = ?", [session.user.id], "all"),
				),
			).toEqual([{ group_id: "everyone" }]);
			await organizationWrite([
				statement("INSERT INTO group_members(group_id,user_id,role,managed_by) VALUES('grp_eng',?,'owner','signet')", [
					session.user.id,
				]),
			]);
			for (const groups of [["engineering"], []]) {
				claimsGroups = groups;
				const manual = await oidcStart("http://signet.test");
				nonce = new URL(manual.url).searchParams.get("nonce") ?? "";
				await oidcCallback({ state: manual.state, code: "code", cookieState: manual.state }, "http://signet.test");
				expect(
					await organizationQuery(
						statement(
							"SELECT role,managed_by FROM group_members WHERE group_id='grp_eng' AND user_id=?",
							[session.user.id],
							"get",
						),
					),
				).toEqual({ role: "owner", managed_by: "signet" });
			}
			badNonce = true;
			const rejected = await oidcStart("http://signet.test");
			await expect(
				oidcCallback({ state: rejected.state, code: "code", cookieState: rejected.state }, "http://signet.test"),
			).rejects.toThrow();
		} finally {
			await server.stop(true);
		}
	});
	test("listed domains apply to everyone, and an empty list admits linked and invited people only", async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256");
		const jwk = await exportJWK(publicKey);
		let issuer = "";
		let nonce = "";
		let person = { email: "", email_verified: true, sub: "" };
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/jwks") return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
				if (path === "/token")
					return Response.json({
						id_token: await new SignJWT({ ...person, nonce })
							.setProtectedHeader({ alg: "RS256", kid: "test-key" })
							.setIssuer(issuer)
							.setAudience("client")
							.setIssuedAt()
							.setExpirationTime("5m")
							.sign(privateKey),
					});
				return Response.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/jwks`,
				});
			},
		});
		issuer = `http://127.0.0.1:${server.port}`;
		const allow = (...allowedDomains: string[]) =>
			organizationWrite([
				statement("UPDATE organization SET oidc_json = ?", [
					JSON.stringify({ issuer, clientId: "client", allowedDomains }),
				]),
			]);
		const signIn = async (email: string, options: { verified?: boolean; invite?: string } = {}) => {
			person = { email, email_verified: options.verified ?? true, sub: email };
			const start = await oidcStart("http://signet.test", options.invite);
			nonce = new URL(start.url).searchParams.get("nonce") ?? "";
			return oidcCallback({ state: start.state, code: "code", cookieState: start.state }, "http://signet.test");
		};
		const invite = async (email: string) => {
			const token = generateSecret().toString("hex");
			await organizationWrite([
				statement(
					"INSERT INTO user_invites(id,email,role,group_ids_json,token_hash,created_at,expires_at) VALUES(?,?,'member','[]',?,'2026-01-01T00:00:00.000Z','2999-01-01T00:00:00.000Z')",
					[`inv_${token.slice(0, 8)}`, email, digest(token)],
				),
			]);
			return token;
		};
		const users = async () =>
			(await organizationQuery<{ n: number }>(statement("SELECT count(*) AS n FROM users", [], "get"))).n;
		try {
			const denied = (attempt: Promise<unknown>) =>
				expect(attempt).rejects.toMatchObject({ status: 403, reason: "org_policy" });
			await allow();
			await denied(signIn("stranger@acme.test"));
			await allow("acme.test");
			await denied(signIn("stranger@other.test"));
			await denied(signIn("stranger@acme.test", { verified: false }));
			const addressed = await invite("invited@acme.test");
			await denied(signIn("stranger@acme.test", { invite: addressed }));
			await denied(signIn("invited@acme.test", { invite: addressed, verified: false }));
			await allow();
			expect(await users()).toBe(1);

			const invited = await signIn("invited@acme.test", { invite: addressed });
			expect((await signIn("invited@acme.test")).user.id).toBe(invited.user.id);
			await allow("other.test");
			await denied(signIn("invited@acme.test"));
			await denied(signIn("late@acme.test", { invite: await invite("late@acme.test") }));
			await signIn("joiner@Other.test");
			expect(await users()).toBe(3);
		} finally {
			await server.stop(true);
		}
	});
});
