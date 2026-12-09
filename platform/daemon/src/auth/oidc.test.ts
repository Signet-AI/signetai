import { initTestDbAccessor } from "../runtime/testing/db-owner-fixture";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { closeDbAccessor } from "../db/owner/accessor";
import { oidcCallback, oidcStart } from "./oidc";
import {
	claimOrganization,
	ensureSetupToken,
	organizationQuery,
	organizationWrite,
	statement,
} from "./organization-store";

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
});
