import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeDbAccessor } from "../db/owner/accessor";
import * as ownerRuntime from "../db/owner/runtime";
import { type FakeSmtpServer, startFakeSmtp } from "./test-support/fake-smtp";
import { registerOrganizationRoutes } from "../http/routes/organization-routes";
import { remoteAccessStatus } from "../http/server/remote-access";
import { logger } from "../runtime/logging/logger";
import { getSecret, invalidateSecretsCache, setSecretKeyringAdapterForTests } from "../secrets/secrets";
import { parseAuthConfig } from "./config";
import { createIdentityMiddleware } from "./identity-middleware";
import {
	drainEmailOutbox,
	type OutboxRunOptions,
	OUTBOX_MAX_ATTEMPTS,
	requestPasswordReset,
	retryDelayMs,
	settleResetRequests,
	startEmailRuntime,
	stopEmailRuntime,
} from "./organization-email";
import {
	digest,
	ensureSetupToken,
	NO_PUBLIC_URL_MAIL,
	organizationQuery,
	organizationWrite,
	setOrganizationPublicUrl,
	statement,
} from "./organization-store";
import { generateSecret } from "./tokens";

const PASSWORD = "re_test_fixture_api_key_value";
const DAEMON_PORT = 3999;
const LINK_BASE = "https://signet.acme.test";
let dir = "";
let app: Hono;
let setup = "";
let admin = "";
let smtp: FakeSmtpServer | null = null;
const initialSignetPath = process.env.SIGNET_PATH;
const config = parseAuthConfig({ mode: "team" }, "/isolated");

function keyring() {
	let stored: string | undefined;
	return {
		platform: "test",
		service: "ai.signet.secrets",
		account: "test",
		async get() {
			return stored === undefined ? { state: "missing" as const } : { state: "found" as const, value: stored };
		},
		async set(value: string) {
			stored = value;
			return { state: "found" as const, value };
		},
		async getStatus() {
			return stored === undefined ? { state: "missing" as const } : { state: "found" as const, value: stored };
		},
	};
}

async function call(path: string, method = "GET", body?: unknown, bearer = admin) {
	return app.request(path, {
		method,
		headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}
function sessionCookie(response: Response): string {
	return (
		response.headers
			.getSetCookie()
			.find((cookie) => /^(__Host-)?signet_session_[0-9a-f]{16}=/.test(cookie))
			?.split(";")[0]
			?.replace(/^[^=]*=/, "") ?? ""
	);
}
async function claim() {
	const res = await call(
		"/api/org/claim",
		"POST",
		{
			setupToken: setup,
			organizationName: "Acme",
			admin: { username: "admin", displayName: "Ada Admin", email: "admin@acme.test", password: "admin password 1" },
		},
		"",
	);
	expect(res.status).toBe(200);
	admin = sessionCookie(res);
	return res.json();
}
async function member(username: string, email: string | null = null) {
	const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
	const accepted = await call(
		"/api/auth/invites/accept",
		"POST",
		{
			token: new URL(invite.inviteUrl).pathname.split("/").pop(),
			username,
			displayName: username,
			password: "member password 1",
		},
		"",
	);
	expect(accepted.status).toBe(200);
	const token = sessionCookie(accepted);
	const identity = await (await call("/api/auth/whoami", "GET", undefined, token)).json();
	if (email) await organizationWrite([statement("UPDATE users SET email=? WHERE id=?", [email, identity.user.id])]);
	return { token, userId: identity.user.id };
}
async function configure(server: FakeSmtpServer, extra: Record<string, unknown> = {}, published = true) {
	const res = await call("/api/org/email", "PUT", {
		preset: "other",
		host: "127.0.0.1",
		port: server.port,
		security: "none",
		username: "resend",
		password: PASSWORD,
		fromName: "Acme Signet",
		fromAddress: "signet@acme.test",
		...extra,
	});
	expect(res.status).toBe(200);
	if (published) await organizationWrite([statement("UPDATE organization SET public_url=? WHERE id=1", [LINK_BASE])]);
	return res.json();
}
function server(): FakeSmtpServer {
	if (!smtp) throw new Error("Fake SMTP server is not running");
	return smtp;
}
function linkFrom(text: string, kind: "invite" | "reset"): string {
	const match = new RegExp(`https?://\\S+/auth/${kind}/[A-Za-z0-9_-]+`).exec(text);
	if (!match) throw new Error(`No ${kind} link in email`);
	return match[0];
}
function drain(options: OutboxRunOptions = {}) {
	return drainEmailOutbox(options);
}
async function storedTokenCandidates(): Promise<string[]> {
	const tables = await organizationQuery<readonly { name: string }[]>(
		statement("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'", [], "all"),
	);
	const found = new Set<string>();
	for (const { name } of tables) {
		const rows = await organizationQuery<readonly unknown[]>(statement(`SELECT * FROM "${name}"`, [], "all"));
		for (const match of JSON.stringify(rows).matchAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g))
			found.add(match[0]);
	}
	return [...found];
}
async function usableStoredTokens(): Promise<string[]> {
	const hashes = new Set(
		(
			await organizationQuery<readonly { token_hash: string }[]>(
				statement(
					"SELECT token_hash FROM password_reset_tokens UNION ALL SELECT token_hash FROM user_invites UNION ALL SELECT mail_token_hash FROM user_invites WHERE mail_token_hash IS NOT NULL",
					[],
					"all",
				),
			)
		).map((row) => row.token_hash),
	);
	return (await storedTokenCandidates()).filter((candidate) => hashes.has(digest(candidate)));
}
async function outbox() {
	return organizationQuery<
		readonly {
			id: string;
			kind: string;
			status: string;
			attempts: number;
			next_attempt_at: string;
			last_error: string | null;
			body_text: string | null;
			ref_id: string;
			recipient: string;
		}[]
	>(statement("SELECT * FROM email_outbox ORDER BY created_at", [], "all"));
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-email-"));
	process.env.SIGNET_PATH = dir;
	setSecretKeyringAdapterForTests(keyring());
	await initTestDbAccessor((await import("@signet/core")).resolveWorkspaceLayout(dir).database, { agentsDir: dir });
	writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\nembedding:\n  provider: none\n");
	setup = (await ensureSetupToken()) ?? "";
	admin = "";
	app = new Hono();
	app.use("*", createIdentityMiddleware(config, generateSecret()));
	registerOrganizationRoutes(app, config, dir, DAEMON_PORT);
});
afterEach(async () => {
	mock.restore();
	await stopEmailRuntime();
	await smtp?.close();
	smtp = null;
	(await import("./organization-mode-guard")).setOrganizationRequiresTeam(false);
	await (await import("../db/owner/runtime")).closeDbOwner();
	await closeDbAccessor();
	setSecretKeyringAdapterForTests(null);
	invalidateSecretsCache();
	rmSync(dir, { recursive: true, force: true });
	if (initialSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = initialSignetPath;
});

describe("organization email settings", () => {
	test("stores the SMTP password in Signet Secrets and never returns or logs it", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: "a different key", authFailureEcho: true });
		const logged: unknown[] = [];
		for (const level of ["debug", "info", "warn", "error"] as const)
			spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(args);
			});
		await claim();
		const configured = await configure(smtp);
		expect(JSON.stringify(configured)).not.toContain(PASSWORD);
		expect(configured.settings).toMatchObject({ host: "127.0.0.1", username: "resend", passwordSet: true });
		const row = await organizationQuery<{ password_ref: string } & Record<string, unknown>>(
			statement("SELECT * FROM email_settings WHERE id=1", [], "get"),
		);
		expect(JSON.stringify(row)).not.toContain(PASSWORD);
		expect(row.password_ref).toMatch(/^SIGNET_SMTP_[0-9a-f]{32}$/);
		expect(await getSecret(row.password_ref)).toBe(PASSWORD);
		expect(readFileSync(join(dir, "agent.yaml"), "utf8")).not.toContain(PASSWORD);
		const shown = await (await call("/api/org/email")).json();
		expect(JSON.stringify(shown)).not.toContain(PASSWORD);
		const failed = await call("/api/org/email/test", "POST", {});
		expect(failed.status).toBe(502);
		const failure = await failed.json();
		expect(failure.reason).toBe("email_send_failed");
		expect(failure.error).toContain("535");
		expect(failure.error).toContain("[redacted]");
		expect(JSON.stringify(failure)).not.toContain(PASSWORD);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "new@acme.test" });
		await drain({ sendDeadlineMs: 5_000 });
		const [message] = await outbox();
		expect(message?.status).toBe("failed");
		expect(message?.last_error).toContain("[redacted]");
		expect(message?.last_error).not.toContain(PASSWORD);
		const audit = await organizationQuery<readonly { detail_json: string | null }[]>(
			statement("SELECT detail_json FROM audit_events", [], "all"),
		);
		expect(JSON.stringify(audit)).not.toContain(PASSWORD);
		expect(JSON.stringify(logged)).not.toContain(PASSWORD);
		expect(logged.length).toBeGreaterThan(0);
	});

	test("keeps the stored password when settings change without one and retires it on disable", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		const first = await organizationQuery<{ password_ref: string }>(
			statement("SELECT password_ref FROM email_settings WHERE id=1", [], "get"),
		);
		const { password: _password, ...withoutPassword } = {
			preset: "other",
			host: "127.0.0.1",
			port: smtp.port,
			security: "none",
			username: "resend",
			password: "",
			fromName: "Acme team",
			fromAddress: "team@acme.test",
		};
		expect((await call("/api/org/email", "PUT", withoutPassword)).status).toBe(200);
		const second = await organizationQuery<{ password_ref: string; from_name: string }>(
			statement("SELECT password_ref,from_name FROM email_settings WHERE id=1", [], "get"),
		);
		expect(second).toEqual({ password_ref: first.password_ref, from_name: "Acme team" });
		const sent = await call("/api/org/email/test", "POST", {});
		expect(await sent.json()).toEqual({ sent: true, to: "admin@acme.test" });
		expect(smtp.received[0]?.user).toBe("resend");
		expect(smtp.received[0]?.to).toEqual(["admin@acme.test"]);
		const disabled = await (await call("/api/org/email", "DELETE")).json();
		expect(disabled.configured).toBe(false);
		await expect(getSecret(first.password_ref)).rejects.toThrow();
		expect((await (await call("/api/org/email")).json()).configured).toBe(false);
	});

	test("never points the stored password at a new server without it being entered again", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		const attacker = await startFakeSmtp();
		try {
			await claim();
			await configure(smtp);
			const stored = {
				preset: "other",
				host: "127.0.0.1",
				port: smtp.port,
				security: "none",
				username: "resend",
				fromName: "Acme Signet",
				fromAddress: "signet@acme.test",
			};
			const before = await organizationQuery<Record<string, unknown>>(
				statement("SELECT * FROM email_settings WHERE id=1", [], "get"),
			);
			for (const change of [
				{ port: attacker.port },
				{ host: "localhost", port: attacker.port },
				{ host: "localhost" },
				{ username: "someone-else" },
				{ security: "starttls" },
			]) {
				const refused = await call("/api/org/email", "PUT", { ...stored, ...change });
				expect(refused.status, JSON.stringify(change)).toBe(400);
				expect((await refused.json()).reason).toBe("smtp_password_required");
				expect(
					await organizationQuery<Record<string, unknown>>(
						statement("SELECT * FROM email_settings WHERE id=1", [], "get"),
					),
				).toEqual(before);
			}
			expect((await call("/api/org/email/test", "POST", {})).status).toBe(200);
			expect(attacker.sessions).toBe(0);
			expect(attacker.logins).toEqual([]);
			expect(smtp.logins.map((login) => login.pass)).toEqual([PASSWORD]);
			expect((await call("/api/org/email", "PUT", { ...stored, fromName: "Renamed" })).status).toBe(200);
			const moved = await call("/api/org/email", "PUT", {
				...stored,
				port: attacker.port,
				password: "a key the admin typed",
			});
			expect(moved.status).toBe(200);
			expect((await call("/api/org/email/test", "POST", {})).status).toBe(200);
			expect(attacker.logins).toEqual([{ user: "resend", pass: "a key the admin typed" }]);
			expect(attacker.sessions).toBe(1);
		} finally {
			await attacker.close();
		}
	});

	test("accepts the bracketed IPv6 loopback and stores it as an address that connects", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD, host: "::1" });
		await claim();
		const configured = await configure(smtp, { host: "[::1]" });
		expect(configured.settings.host).toBe("::1");
		const sent = await call("/api/org/email/test", "POST", {});
		expect(await sent.json()).toEqual({ sent: true, to: "admin@acme.test" });
		expect(smtp.received.length).toBe(1);
	});

	test("refuses unencrypted delivery to a remote host and narrowed or non-admin callers", async () => {
		await claim();
		const remote = await call("/api/org/email", "PUT", {
			preset: "other",
			host: "smtp.example.com",
			port: 25,
			security: "none",
			fromName: "Acme",
			fromAddress: "signet@acme.test",
		});
		expect(remote.status).toBe(400);
		const alice = await member("alice");
		expect((await call("/api/org/email", "GET", undefined, alice.token)).status).toBe(403);
		expect((await call("/api/org/email/test", "POST", {}, alice.token)).status).toBe(403);
		expect(
			(
				await call(
					"/api/org/email",
					"PUT",
					{
						preset: "other",
						host: "127.0.0.1",
						port: 2525,
						security: "none",
						fromName: "A",
						fromAddress: "a@acme.test",
					},
					alice.token,
				)
			).status,
		).toBe(403);
		expect((await call("/api/org/email", "DELETE", undefined, alice.token)).status).toBe(403);
	});
});

describe("organization email outbox", () => {
	test("emails the invitation link, records its status and resends with a new link", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" })
		).json();
		expect(created.email).toEqual({ status: "queued", to: "bob@acme.test" });
		expect(typeof created.inviteId).toBe("string");
		expect(await drain()).toMatchObject({ sent: 1, failed: 0 });
		const [email] = smtp.received;
		expect(email?.to).toEqual(["bob@acme.test"]);
		expect(email?.from).toBe("signet@acme.test");
		expect(email?.raw).toContain("Subject: Join Acme on Signet");
		expect(email?.text).toContain("Ada Admin invited you to join Acme on Signet as a member.");
		expect(created.inviteUrl.startsWith(`${LINK_BASE}/auth/invite/`)).toBe(true);
		const link = linkFrom(email?.text ?? "", "invite");
		expect(link.startsWith(`${LINK_BASE}/auth/invite/`)).toBe(true);
		const token = link.split("/").pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(200);
		const [row] = await outbox();
		expect(row).toMatchObject({ status: "sent", body_text: null, attempts: 1 });
		const listed = await (await call("/api/org/invites")).json();
		expect(listed.invites[0]).toMatchObject({ id: created.inviteId, email_status: "sent", email_error: null });
		const resent = await (await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {})).json();
		expect(resent.email.status).toBe("queued");
		expect(resent.inviteUrl.startsWith(`${LINK_BASE}/auth/invite/`)).toBe(true);
		expect(resent.inviteUrl).not.toBe(created.inviteUrl);
		for (const replaced of [token, created.inviteUrl.split("/").pop()])
			expect((await call("/api/auth/invites/lookup", "POST", { token: replaced }, "")).status).toBe(404);
		expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(404);
		await drain();
		const resentToken = linkFrom(smtp.received[1]?.text ?? "", "invite")
			.split("/")
			.pop();
		expect(resentToken).not.toBe(token);
		expect((await call("/api/auth/invites/lookup", "POST", { token: resentToken }, "")).status).toBe(200);
		const noAddress = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		expect(noAddress.email).toEqual({ status: "not_sent", reason: "no_address" });
		expect((await call(`/api/org/invites/${noAddress.inviteId}/resend`, "POST", {})).status).toBe(409);
		const alice = await member("alice-resend");
		expect((await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {}, alice.token)).status).toBe(403);
	});

	test("builds a copied invitation link from the daemon's own address, never the request Host", async () => {
		await claim();
		const created = await app.request("http://evil.test/api/org/invites", {
			method: "POST",
			headers: { "content-type": "application/json", host: "evil.test", authorization: `Bearer ${admin}` },
			body: JSON.stringify({ role: "member", groupIds: [] }),
		});
		expect(created.status).toBe(201);
		const body = await created.json();
		expect(body.inviteUrl.startsWith(`http://127.0.0.1:${DAEMON_PORT}/auth/invite/`)).toBe(true);
		expect(body.linkWarning).toContain(`http://127.0.0.1:${DAEMON_PORT}`);
	});

	test("reports invitations as not emailed when email is not configured and warns about local links", async () => {
		await claim();
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "carol@acme.test" })
		).json();
		expect(created.email).toEqual({ status: "not_sent", reason: "email_not_configured" });
		expect(created.linkWarning).toContain("only works on this machine");
		expect((await outbox()).length).toBe(0);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		const published = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		expect(published.linkWarning).toBeNull();
		expect(published.inviteUrl.startsWith("https://signet.acme.test/auth/invite/")).toBe(true);
	});

	test("retries transient failures with backoff and fails permanent ones with the reason", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		smtp.failNext(1, 451);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "dan@acme.test" });
		let clock = Date.now() + 1;
		const now = () => clock;
		expect(await drain({ now })).toMatchObject({ sent: 0, retried: 1 });
		let [row] = await outbox();
		expect(row).toMatchObject({ status: "queued", attempts: 1 });
		expect(row?.last_error).toContain("451");
		expect(Date.parse(row?.next_attempt_at ?? "")).toBe(clock + retryDelayMs(1));
		expect(await drain({ now })).toMatchObject({ sent: 0, retried: 0 });
		clock += retryDelayMs(1);
		expect(await drain({ now })).toMatchObject({ sent: 1 });
		[row] = await outbox();
		expect(row).toMatchObject({ status: "sent", attempts: 2, last_error: null });
		smtp.failNext(1, 550);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "erin@acme.test" });
		clock = Math.max(clock, Date.now() + 1);
		expect(await drain({ now })).toMatchObject({ failed: 1 });
		const rejected = (await outbox()).at(-1);
		expect(rejected).toMatchObject({ status: "failed", attempts: 1, body_text: null });
		expect(rejected?.last_error).toContain("550");
		const listed = await (await call("/api/org/invites")).json();
		expect(listed.invites[0]).toMatchObject({ email_status: "failed" });
		expect(listed.invites[0].email_error).toContain("550");
		smtp.failNext(100, 451);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "fay@acme.test" });
		clock = Math.max(clock, Date.now() + 1);
		for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt++) {
			await drain({ now });
			clock += retryDelayMs(attempt);
		}
		expect((await outbox()).at(-1)).toMatchObject({ status: "failed", attempts: OUTBOX_MAX_ATTEMPTS });
	});

	test("bounds every send with a deadline and releases claimed mail on cancellation", async () => {
		smtp = await startFakeSmtp({ silent: true });
		await claim();
		await configure(smtp, { username: null, password: undefined });
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "gil@acme.test" });
		const started = Date.now();
		expect(await drain({ sendDeadlineMs: 300 })).toMatchObject({ retried: 1 });
		expect(Date.now() - started).toBeLessThan(5_000);
		const [timedOut] = await outbox();
		expect(timedOut?.status).toBe("queued");
		expect(timedOut?.last_error).toMatch(/ETIMEDOUT|timeout/i);
		await organizationWrite([statement("UPDATE email_outbox SET next_attempt_at=?", [new Date().toISOString()])]);
		const controller = new AbortController();
		const running = drain({ sendDeadlineMs: 60_000, signal: controller.signal });
		await new Promise((resolve) => setTimeout(resolve, 200));
		const cancelledAt = Date.now();
		controller.abort();
		await running;
		expect(Date.now() - cancelledAt).toBeLessThan(2_000);
		const [released] = await outbox();
		expect(released).toMatchObject({ status: "queued", attempts: 1 });
		expect(Date.parse(released?.next_attempt_at ?? "")).toBeLessThanOrEqual(Date.now());
	});

	test("a send interrupted after minting leaves no usable link behind and the retry mints again", async () => {
		const stalled = await startFakeSmtp({ silent: true });
		try {
			smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
			await claim();
			await configure(stalled, { username: null, password: undefined });
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "kim@acme.test" });
			const hash = async () =>
				(
					await organizationQuery<{ mail_token_hash: string | null }>(
						statement("SELECT mail_token_hash FROM user_invites", [], "get"),
					)
				).mail_token_hash;
			const queuedHash = await hash();
			const controller = new AbortController();
			const connectedBefore = stalled.connections;
			const running = drain({ sendDeadlineMs: 60_000, signal: controller.signal });
			for (
				let waited = 0;
				waited < 1_000 && (stalled.connections === connectedBefore || (await hash()) === queuedHash);
				waited++
			)
				await new Promise((resolve) => setTimeout(resolve, 20));
			controller.abort();
			await running;
			const mintedHash = await hash();
			expect(mintedHash).not.toBe(queuedHash);
			expect(await usableStoredTokens()).toEqual([]);
			expect((await outbox())[0]).toMatchObject({ status: "queued", body_text: null });
			await configure(server());
			await organizationWrite([statement("UPDATE email_outbox SET next_attempt_at=?", [new Date().toISOString()])]);
			expect(await drain()).toMatchObject({ sent: 1 });
			expect(await hash()).not.toBe(mintedHash);
			const token = linkFrom(server().received[0]?.text ?? "", "invite")
				.split("/")
				.pop();
			expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(200);
			expect(
				(await organizationQuery<{ n: number }>(statement("SELECT count(*) AS n FROM user_invites", [], "get"))).n,
			).toBe(1);
		} finally {
			await stalled.close();
		}
	}, 30_000);

	test("a run stops at its deadline, aborting the send in flight and releasing what it claimed", async () => {
		smtp = await startFakeSmtp({ silent: true });
		await claim();
		await configure(smtp, { username: null, password: undefined });
		for (const name of ["ann", "ben", "cat"])
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: `${name}@acme.test` });
		const started = Date.now();
		const result = await drain({ sendDeadlineMs: 5_000, runDeadlineMs: 1_000 });
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(result).toMatchObject({ sent: 0, failed: 0 });
		const rows = await outbox();
		expect(rows.map((row) => [row.status, row.attempts])).toEqual([
			["queued", 0],
			["queued", 0],
			["queued", 0],
		]);
		for (const row of rows) expect(Date.parse(row.next_attempt_at)).toBeLessThanOrEqual(Date.now());
	}, 30_000);

	test("expires mail that could not be sent before its link expired", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "hal@acme.test" });
		await organizationWrite([
			statement("UPDATE email_outbox SET expires_at=?", [new Date(Date.now() - 1).toISOString()]),
		]);
		expect(await drain()).toMatchObject({ expired: 1, sent: 0 });
		expect((await outbox())[0]).toMatchObject({ status: "failed", body_text: null });
		expect(smtp.received.length).toBe(0);
	});

	test("never emails an invitation that expired while its email was queued", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		smtp.failNext(1, 451);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "jay@acme.test" });
		let clock = Date.now() + 1;
		const now = () => clock;
		expect(await drain({ now })).toMatchObject({ sent: 0, retried: 1 });
		const expiredAt = new Date(clock).toISOString();
		await organizationWrite([
			statement("UPDATE user_invites SET expires_at=? WHERE used_at IS NULL AND expires_at>?", [expiredAt, expiredAt]),
		]);
		clock += retryDelayMs(1);
		expect(await drain({ now })).toMatchObject({ sent: 0, expired: 1 });
		expect((await outbox())[0]).toMatchObject({ status: "failed", body_text: null });
		expect(smtp.received.length).toBe(0);
	});

	test("without a public URL an emailed invitation is not sent and the administrator copies its link", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp, {}, false);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" })
		).json();
		expect(created.email).toEqual({ status: "not_sent", reason: "no_public_url" });
		expect(created.inviteUrl.startsWith(`http://127.0.0.1:${DAEMON_PORT}/auth/invite/`)).toBe(true);
		expect(await outbox()).toEqual([]);
		const token = created.inviteUrl.split("/").pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(200);
		const resent = await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {});
		expect(resent.status).toBe(409);
		expect((await resent.json()).reason).toBe("public_url_required");
		expect(await drain()).toMatchObject({ sent: 0 });
		expect(smtp.received.length).toBe(0);
	});

	test("an emailed invitation also gives the administrator a working link and mail carries only the public URL", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" })
		).json();
		expect(created.email).toEqual({ status: "queued", to: "bob@acme.test" });
		expect(created.inviteUrl.startsWith("https://signet.acme.test/auth/invite/")).toBe(true);
		const copied = created.inviteUrl.split("/").pop();
		expect(await drainEmailOutbox()).toMatchObject({ sent: 1 });
		const mailed = linkFrom(smtp.received[0]?.text ?? "", "invite");
		expect(mailed.startsWith("https://signet.acme.test/auth/invite/")).toBe(true);
		const token = mailed.split("/").pop();
		expect(token).not.toBe(copied);
		expect(await usableStoredTokens()).toEqual([]);
		for (const held of [copied, token])
			expect((await call("/api/auth/invites/lookup", "POST", { token: held }, "")).status).toBe(200);
		const accepted = await call(
			"/api/auth/invites/accept",
			"POST",
			{ token, username: "bob", displayName: "Bob", password: "member password 1" },
			"",
		);
		expect(accepted.status).toBe(200);
		for (const held of [copied, token])
			expect((await call("/api/auth/invites/lookup", "POST", { token: held }, "")).status).toBe(404);
	});

	test("never mails a link when the public URL disappeared while the mail waited", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" });
		await organizationWrite([statement("UPDATE organization SET public_url=NULL WHERE id=1")]);
		expect(await drain()).toMatchObject({ sent: 0 });
		expect(smtp.received.length).toBe(0);
		expect((await outbox())[0]).toMatchObject({
			status: "cancelled",
			last_error: "Not sent: set a public URL (Settings > Devices > Remote access)",
		});
	});

	test("turning email off or clearing the public URL marks waiting invitation mail not sent and keeps the invitation usable", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		smtp.failNext(1, 451);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" })
		).json();
		expect(await drain()).toMatchObject({ retried: 1 });
		expect((await outbox())[0]).toMatchObject({ status: "queued", attempts: 1 });
		expect((await call("/api/org/email", "DELETE")).status).toBe(200);
		const listed = async () =>
			(await (await call("/api/org/invites")).json()).invites.find(
				(invite: { id: string }) => invite.id === created.inviteId,
			);
		expect(await listed()).toMatchObject({ email_status: "cancelled", email_error: "Not sent: email was turned off" });
		const copied = created.inviteUrl.split("/").pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token: copied }, "")).status).toBe(200);
		const relinked = await call(`/api/org/invites/${created.inviteId}/link`, "POST", {});
		expect(relinked.status).toBe(200);
		const link = await relinked.json();
		expect(link.inviteUrl.startsWith(`${LINK_BASE}/auth/invite/`)).toBe(true);
		expect((await call("/api/auth/invites/lookup", "POST", { token: copied }, "")).status).toBe(404);
		expect(
			(await call("/api/auth/invites/lookup", "POST", { token: link.inviteUrl.split("/").pop() }, "")).status,
		).toBe(200);
		expect((await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {})).status).toBe(409);
		await configure(smtp);
		expect((await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {})).status).toBe(200);
		await organizationWrite([statement("UPDATE email_outbox SET next_attempt_at=?", [new Date().toISOString()])]);
		expect(await drain()).toMatchObject({ sent: 1 });
		expect(await listed()).toMatchObject({ email_status: "sent" });
		const alice = await member("alice-link");
		expect((await call(`/api/org/invites/${created.inviteId}/link`, "POST", {}, alice.token)).status).toBe(403);

		smtp.failNext(1, 451);
		const second = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "cy@acme.test" })
		).json();
		await drain();
		await setOrganizationPublicUrl(null, null);
		const waiting = (await outbox()).find((row) => row.ref_id === second.inviteId);
		expect(waiting).toMatchObject({ status: "cancelled", last_error: NO_PUBLIC_URL_MAIL });
		expect(
			(await call("/api/auth/invites/lookup", "POST", { token: second.inviteUrl.split("/").pop() }, "")).status,
		).toBe(200);
	});

	test("accepts a public URL only as an HTTPS origin, or HTTP on loopback, and stores it normalized", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp, {}, false);
		const stored = async () =>
			(
				await organizationQuery<{ public_url: string | null }>(
					statement("SELECT public_url FROM organization WHERE id=1", [], "get"),
				)
			).public_url;
		for (const publicUrl of [
			"javascript:alert(1)",
			"ftp://pub.example.test",
			"http://pub.example.test",
			"https://u:pw@pub.example.test",
			"https://u:pw@pub.example.test/sub/?q=1#h",
			"https://pub.example.test/sub",
			"https://pub.example.test/?q=1",
			"https://pub.example.test/#h",
			"https://pub.example.test?",
			"not a url",
			"https://pub.example.test:0",
			"https://pub.example.test\u0000",
			"https://pub.example.test/\u0000",
			"https://pub.example.test\t",
		]) {
			const refused = await call("/api/org/settings", "PATCH", { publicUrl });
			expect(refused.status, publicUrl).toBe(400);
			expect((await refused.json()).reason, publicUrl).toBe("invalid_public_url");
			expect(await stored(), publicUrl).toBeNull();
		}
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "http://127.0.0.1:3872/" })).status).toBe(200);
		expect(await stored()).toBe("http://127.0.0.1:3872");
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "https://Pub.Example.test/" })).status).toBe(200);
		expect(await stored()).toBe("https://pub.example.test");
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "dave@acme.test" })
		).json();
		expect(created.inviteUrl).toMatch(/^https:\/\/pub\.example\.test\/auth\/invite\/[A-Za-z0-9_-]{43}$/);
		expect(await drain()).toMatchObject({ sent: 1 });
		expect(linkFrom(smtp.received[0]?.text ?? "", "invite")).toMatch(
			/^https:\/\/pub\.example\.test\/auth\/invite\/[A-Za-z0-9_-]{43}$/,
		);
	});

	test("a stored public URL that is not a valid origin is treated as unset when links are built", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp, {}, false);
		const legacy = "https://u:pw@pub.example.test/sub/?q=1";
		await organizationWrite([statement("UPDATE organization SET public_url=? WHERE id=1", [legacy])]);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "erin@acme.test" })
		).json();
		expect(created.email).toEqual({ status: "not_sent", reason: "no_public_url" });
		expect(created.inviteUrl.startsWith(`http://127.0.0.1:${DAEMON_PORT}/auth/invite/`)).toBe(true);
		expect((await (await call("/api/org/email")).json()).publicUrl).toBeNull();
		expect((await call(`/api/org/invites/${created.inviteId}/resend`, "POST", {})).status).toBe(409);
		expect(await drain()).toMatchObject({ sent: 0 });
		expect(smtp.received.length).toBe(0);
		expect(
			(
				await organizationQuery<{ public_url: string | null }>(
					statement("SELECT public_url FROM organization WHERE id=1", [], "get"),
				)
			).public_url,
		).toBe(legacy);
	});

	test("a stored public URL that is not a valid origin is unset for the origin gate, settings and remote status", async () => {
		await claim();
		let attempt = 0;
		const login = (origin: string) =>
			app.request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json", origin },
				body: JSON.stringify({ username: `nobody${++attempt}`, password: "wrong password 1" }),
			});
		const noTailscale = { workspace: dir, port: DAEMON_PORT, run: async () => Promise.reject(new Error("absent")) };
		expect((await login("http://evil.example.com")).status).toBe(403);
		for (const [stored, origin] of [
			["http://evil.example.com/x", "http://evil.example.com"],
			["http://evil.example.com", "http://evil.example.com"],
			["not a url", "http://evil.example.com"],
			["https://u:pw@pub.example.test/sub/?q=1", "https://pub.example.test"],
		] as const) {
			await organizationWrite([statement("UPDATE organization SET public_url=? WHERE id=1", [stored])]);
			expect((await login(origin)).status, stored).toBe(403);
			expect(await (await call("/api/org/settings")).json(), stored).toMatchObject({
				publicUrl: null,
				publicUrlInvalid: true,
			});
			expect(await remoteAccessStatus(noTailscale), stored).toMatchObject({
				enabled: false,
				publicUrl: null,
				publicUrlInvalid: true,
			});
		}
		await organizationWrite([statement("UPDATE organization SET public_url=? WHERE id=1", [LINK_BASE])]);
		expect((await login(LINK_BASE)).status).toBe(401);
		expect(await (await call("/api/org/settings")).json()).toMatchObject({
			publicUrl: LINK_BASE,
			publicUrlInvalid: false,
		});
		expect(await remoteAccessStatus(noTailscale)).toMatchObject({
			enabled: true,
			publicUrl: LINK_BASE,
			publicUrlInvalid: false,
		});
	});

	test("mail the server accepted while email was turned off ends sent with a working link", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		const held = smtp.holdAfterData();
		const delivered = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "frank@acme.test" })
		).json();
		const waiting = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "gina@acme.test" })
		).json();
		const running = drain();
		await held.reached;
		const disabled = await call("/api/org/email", "DELETE");
		expect(disabled.status).toBe(200);
		expect((await disabled.json()).cancelledMessages).toBe(1);
		const during = await outbox();
		expect(during.find((row) => row.ref_id === delivered.inviteId)?.status).toBe("queued");
		expect(during.find((row) => row.ref_id === waiting.inviteId)).toMatchObject({
			status: "cancelled",
			last_error: "Not sent: email was turned off",
		});
		held.release();
		await running;
		const rows = await outbox();
		expect(rows.find((row) => row.ref_id === delivered.inviteId)).toMatchObject({ status: "sent", last_error: null });
		expect(rows.find((row) => row.ref_id === waiting.inviteId)).toMatchObject({
			status: "cancelled",
			last_error: "Not sent: email was turned off",
		});
		expect(smtp.received.map((email) => email.to)).toEqual([["frank@acme.test"]]);
		const token = linkFrom(smtp.received[0]?.text ?? "", "invite")
			.split("/")
			.pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(200);
		const listed = (await (await call("/api/org/invites")).json()).invites;
		expect(listed.find((invite: { id: string }) => invite.id === delivered.inviteId)).toMatchObject({
			email_status: "sent",
			email_error: null,
		});
		expect(listed.find((invite: { id: string }) => invite.id === waiting.inviteId)).toMatchObject({
			email_status: "cancelled",
			email_error: "Not sent: email was turned off",
		});
	}, 30_000);

	test("concurrent accepts through both links create one account and the others get the used-invite answer", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "bob@acme.test" })
		).json();
		expect(await drain()).toMatchObject({ sent: 1 });
		const copied = created.inviteUrl.split("/").pop();
		const mailed = linkFrom(smtp.received[0]?.text ?? "", "invite")
			.split("/")
			.pop();
		const accept = async (token: string, username: string) => {
			const response = await call(
				"/api/auth/invites/accept",
				"POST",
				{ token, username, displayName: username, password: "member password 1" },
				"",
			);
			return { status: response.status, body: await response.text() };
		};
		const results = await Promise.all([
			accept(copied, "bob1"),
			accept(mailed, "bob2"),
			accept(copied, "bob3"),
			accept(mailed, "bob4"),
		]);
		const used = await accept(copied, "bob5");
		expect(used.status).toBe(404);
		expect(results.filter((result) => result.status === 200)).toHaveLength(1);
		expect(results.filter((result) => result.status !== 200)).toEqual([used, used, used]);
		expect((await organizationQuery<{ n: number }>(statement("SELECT count(*) AS n FROM users", [], "get"))).n).toBe(2);
	}, 30_000);

	test("a drain that saw email off never cancels mail queued after email was turned back on", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		const original = ownerRuntime.dbOwnerTransaction;
		let invited: { inviteId: string } | null = null;
		const transaction = spyOn(ownerRuntime, "dbOwnerTransaction").mockImplementation(async (statements, options) => {
			if (options.operation === "email.outbox.email_off" && !invited) {
				transaction.mockRestore();
				await configure(server());
				invited = await (
					await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "hana@acme.test" })
				).json();
			}
			return original(statements, options);
		});
		expect(await drain()).toMatchObject({ sent: 0 });
		expect(invited).not.toBeNull();
		expect((await outbox()).map((row) => [row.ref_id, row.status, row.last_error])).toEqual([
			[invited?.inviteId, "queued", null],
		]);
		expect(await drain()).toMatchObject({ sent: 1 });
		expect(smtp.received.map((email) => email.to)).toEqual([["hana@acme.test"]]);
	});

	test("a drain that saw no public URL never cancels mail queued after one was set, and counts both passes", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "old@acme.test" });
		await organizationWrite([
			statement("UPDATE email_outbox SET expires_at=?", [new Date(Date.now() - 1).toISOString()]),
			statement("UPDATE organization SET public_url=NULL WHERE id=1"),
		]);
		const original = ownerRuntime.dbOwnerTransaction;
		let invited: { inviteId: string } | null = null;
		const transaction = spyOn(ownerRuntime, "dbOwnerTransaction").mockImplementation(async (statements, options) => {
			if (options.operation === "email.outbox.no_public_url" && !invited) {
				transaction.mockRestore();
				await organizationWrite([
					statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1"),
				]);
				invited = await (
					await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "hana@acme.test" })
				).json();
			}
			return original(statements, options);
		});
		expect(await drain()).toMatchObject({ sent: 0, expired: 1 });
		expect(invited).not.toBeNull();
		expect(
			(await outbox()).filter((row) => row.status === "queued").map((row) => [row.ref_id, row.last_error]),
		).toEqual([[invited?.inviteId, null]]);
		expect(await drain()).toMatchObject({ sent: 1 });
		expect(smtp.received.map((email) => email.to)).toEqual([["hana@acme.test"]]);
	});

	test("revoking an invitation cancels its queued email", async () => {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await claim();
		await configure(smtp);
		const created = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "ivy@acme.test" })
		).json();
		expect((await call(`/api/org/invites/${created.inviteId}`, "DELETE")).status).toBe(200);
		expect((await outbox())[0]).toMatchObject({ status: "cancelled", body_text: null });
		await drain();
		expect(smtp.received.length).toBe(0);
	});
});

describe("password reset by email", () => {
	async function resetReady() {
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		const claimed = await claim();
		await configure(smtp);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		startEmailRuntime();
		return claimed;
	}

	test("sign-in offers reset only when email is configured and enabled", async () => {
		await claim();
		const methods = async () => {
			const listed = (await (await call("/api/auth/methods", "GET", undefined, "")).json()).providers.find(
				(provider: { id: string }) => provider.id === "password",
			);
			const anonymous = (await (await call("/api/auth/whoami", "GET", undefined, "")).json()).providers.find(
				(provider: { id: string }) => provider.id === "password",
			);
			expect(anonymous).toEqual(listed);
			return listed;
		};
		expect((await methods()).passwordReset).toBeUndefined();
		expect((await call("/api/auth/password-reset/request", "POST", { email: "admin@acme.test" }, "")).status).toBe(404);
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await configure(smtp);
		expect((await methods()).passwordReset).toBe(true);
		await configure(smtp, { passwordReset: false });
		expect((await methods()).passwordReset).toBeUndefined();
	});

	test("reset stays hidden and is refused like email off until a public URL is set", async () => {
		await claim();
		await member("bob", "bob@acme.test");
		const offered = async () =>
			(await (await call("/api/auth/methods", "GET", undefined, "")).json()).providers.find(
				(provider: { id: string }) => provider.id === "password",
			).passwordReset;
		const request = async () => {
			const response = await call("/api/auth/password-reset/request", "POST", { email: "bob@acme.test" }, "");
			return { status: response.status, body: await response.text() };
		};
		const emailOff = await request();
		expect(emailOff.status).toBe(404);
		smtp = await startFakeSmtp({ user: "resend", pass: PASSWORD });
		await configure(smtp, {}, false);
		startEmailRuntime();
		expect(await offered()).toBeUndefined();
		expect(await request()).toEqual(emailOff);
		await settleResetRequests();
		expect(await outbox()).toEqual([]);
		await organizationWrite([statement("UPDATE organization SET public_url='https://signet.acme.test' WHERE id=1")]);
		expect(await offered()).toBe(true);
		expect((await request()).status).toBe(202);
	});

	test("clearing or changing the public URL in settings voids reset links and cancels waiting mail at once", async () => {
		await resetReady();
		await member("bob", "bob@acme.test");
		const live = async () =>
			(
				await organizationQuery<{ n: number }>(
					statement("SELECT count(*) AS n FROM password_reset_tokens WHERE used_at IS NULL", [], "get"),
				)
			).n;
		const mailed = async (count: number) =>
			linkFrom((await server().waitFor(count))[count - 1]?.text ?? "", "reset")
				.split("/")
				.pop() ?? "";
		const complete = async (token: string) =>
			(await call("/api/auth/password-reset/complete", "POST", { token, password: "brand new password" }, "")).status;
		expect((await call("/api/auth/password-reset/request", "POST", { email: "bob@acme.test" }, "")).status).toBe(202);
		const first = await mailed(1);
		expect(await live()).toBe(1);
		expect((await call("/api/org/settings", "PATCH", { publicUrl: null })).status).toBe(200);
		expect(await live()).toBe(0);
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "https://signet.acme.test" })).status).toBe(200);
		expect(await complete(first)).toBe(400);

		expect((await call("/api/auth/password-reset/request", "POST", { email: "bob@acme.test" }, "")).status).toBe(202);
		const second = await mailed(2);
		expect(second.length).toBe(43);
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "https://signet.acme.test/" })).status).toBe(200);
		expect(await live()).toBe(1);
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "https://other.acme.test" })).status).toBe(200);
		expect(await live()).toBe(0);
		expect(await complete(second)).toBe(400);

		await stopEmailRuntime();
		server().failNext(1, 451);
		const invited = await (
			await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "gina@acme.test" })
		).json();
		expect(await drain()).toMatchObject({ retried: 1 });
		expect((await outbox()).find((row) => row.ref_id === invited.inviteId)).toMatchObject({ status: "queued" });
		expect((await call("/api/org/settings", "PATCH", { publicUrl: null })).status).toBe(200);
		expect((await outbox()).find((row) => row.ref_id === invited.inviteId)).toMatchObject({
			status: "cancelled",
			last_error: NO_PUBLIC_URL_MAIL,
		});
	}, 30_000);

	test("emails a single-use link that revokes every session of that person", async () => {
		await resetReady();
		const bob = await member("bob", "bob@acme.test");
		const second = await call("/api/auth/login", "POST", { username: "bob", password: "member password 1" }, "");
		const otherSession = sessionCookie(second);
		for (const session of [bob.token, otherSession])
			expect((await call("/api/auth/profile", "GET", undefined, session)).status).toBe(200);
		const accepted = await call("/api/auth/password-reset/request", "POST", { email: "Bob@Acme.test" }, "");
		expect(accepted.status).toBe(202);
		expect(await accepted.json()).toEqual({ accepted: true });
		const [email] = await server().waitFor(1);
		expect(email?.to).toEqual(["bob@acme.test"]);
		expect(email?.raw).toContain("Subject: Reset your Acme password");
		const link = linkFrom(email?.text ?? "", "reset");
		expect(link.startsWith("https://signet.acme.test/auth/reset/")).toBe(true);
		const token = link.split("/").pop() ?? "";
		const stored = await organizationQuery<readonly { token_hash: string }[]>(
			statement("SELECT token_hash FROM password_reset_tokens", [], "all"),
		);
		expect(JSON.stringify(stored)).not.toContain(token);
		const done = await call("/api/auth/password-reset/complete", "POST", { token, password: "brand new password" }, "");
		expect(done.status).toBe(200);
		expect(await done.json()).toEqual({ reset: true, revokedSessions: 2 });
		for (const session of [bob.token, otherSession]) {
			expect((await call("/api/auth/profile", "GET", undefined, session)).status).toBe(401);
		}
		expect((await call("/api/auth/login", "POST", { username: "bob", password: "member password 1" }, "")).status).toBe(
			401,
		);
		expect(
			(await call("/api/auth/login", "POST", { username: "bob", password: "brand new password" }, "")).status,
		).toBe(200);
		const reused = await call(
			"/api/auth/password-reset/complete",
			"POST",
			{ token, password: "another new password" },
			"",
		);
		expect(reused.status).toBe(400);
		expect((await reused.json()).reason).toBe("invalid_reset_token");
	});

	test("no table holds a usable reset or invitation link while its email waits", async () => {
		await resetReady();
		await member("lee", "lee@acme.test");
		await queuedReset("lee@acme.test");
		server().failNext(1, 451);
		await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "mo@acme.test" });
		for (let waited = 0; waited < 100; waited++) {
			const rows = await outbox();
			if (rows.length === 2 && rows.every((row) => row.status === "queued" && row.attempts === 1)) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const queued = await outbox();
		expect(queued.map((row) => [row.kind, row.status, row.attempts, row.body_text])).toEqual([
			["password_reset", "queued", 1, null],
			["invite", "queued", 1, null],
		]);
		expect(await usableStoredTokens()).toEqual([]);
		expect(await retryNow()).toMatchObject({ sent: 2 });
		const reset = server().received.find((email) => email.to[0] === "lee@acme.test");
		const invite = server().received.find((email) => email.to[0] === "mo@acme.test");
		const inviteToken = linkFrom(invite?.text ?? "", "invite")
			.split("/")
			.pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token: inviteToken }, "")).status).toBe(200);
		expect(
			await redeem(
				linkFrom(reset?.text ?? "", "reset")
					.split("/")
					.pop() ?? "",
			),
		).toBe(200);
		expect(await usableStoredTokens()).toEqual([]);
	});

	test("a retry after a delivery that was not confirmed mints a new link and kills the earlier one", async () => {
		await resetReady();
		await member("ned", "ned@acme.test");
		server().failAfterData(1);
		await call("/api/auth/password-reset/request", "POST", { email: "ned@acme.test" }, "");
		const [lost] = await server().waitFor(1);
		expect(await waitQueued("ned@acme.test")).toMatchObject({ status: "queued", attempts: 1 });
		await retryNow();
		const [, delivered] = await server().waitFor(2);
		const first =
			linkFrom(lost?.text ?? "", "reset")
				.split("/")
				.pop() ?? "";
		const second =
			linkFrom(delivered?.text ?? "", "reset")
				.split("/")
				.pop() ?? "";
		expect(second).not.toBe(first);
		const live = await organizationQuery<{ n: number }>(
			statement("SELECT count(*) AS n FROM password_reset_tokens WHERE used_at IS NULL", [], "get"),
		);
		expect(live.n).toBe(1);
		expect(await redeem(first)).toBe(400);
		expect(await redeem(second)).toBe(200);
	});

	test("a later request, even from someone else, leaves the earlier link working until it expires", async () => {
		await resetReady();
		await member("cy", "cy@acme.test");
		await requestPasswordReset({ email: "cy@acme.test" }, "203.0.113.10");
		const victim = linkFrom((await server().waitFor(1))[0]?.text ?? "", "reset")
			.split("/")
			.pop();
		await requestPasswordReset({ email: "cy@acme.test" }, "198.51.100.66");
		const attacker = linkFrom((await server().waitFor(2))[1]?.text ?? "", "reset")
			.split("/")
			.pop();
		expect(attacker).not.toBe(victim);
		const kept = await call(
			"/api/auth/password-reset/complete",
			"POST",
			{ token: victim, password: "victim new password" },
			"",
		);
		expect(kept.status).toBe(200);
		expect(
			(await call("/api/auth/password-reset/complete", "POST", { token: attacker, password: "x".repeat(16) }, ""))
				.status,
		).toBe(400);
		await requestPasswordReset({ email: "cy@acme.test" }, "203.0.113.10");
		const latest = linkFrom((await server().waitFor(3))[2]?.text ?? "", "reset")
			.split("/")
			.pop();
		await organizationWrite([
			statement("UPDATE password_reset_tokens SET expires_at=?", [new Date(Date.now() - 1).toISOString()]),
		]);
		const expired = await call(
			"/api/auth/password-reset/complete",
			"POST",
			{ token: latest, password: "brand new password" },
			"",
		);
		expect(expired.status).toBe(400);
		expect((await expired.json()).reason).toBe("invalid_reset_token");
	});

	async function queuedReset(address: string) {
		server().failNext(1, 451);
		await call("/api/auth/password-reset/request", "POST", { email: address }, "");
		return waitQueued(address);
	}
	async function waitQueued(address: string) {
		await settleResetRequests();
		for (let waited = 0; waited < 100; waited++) {
			const [row] = (await outbox()).filter((entry) => entry.kind === "password_reset" && entry.recipient === address);
			if (row?.attempts === 1 && row.status === "queued" && row.last_error) return row;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error("The reset email never reached its retry state");
	}
	async function settleSends() {
		for (let waited = 0; waited < 100; waited++) {
			if (!(await outbox()).some((row) => row.status === "queued" && !row.last_error)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error("An email is still being sent");
	}
	async function retryNow() {
		await organizationWrite([
			statement("UPDATE email_outbox SET next_attempt_at=? WHERE status='queued' AND last_error IS NOT NULL", [
				new Date().toISOString(),
			]),
		]);
		return drain();
	}

	test("mail queued while another message is being delivered goes out right after it", async () => {
		await resetReady();
		await member("ann", "ann@acme.test");
		await member("ben", "ben@acme.test");
		const held = server().holdAfterData();
		await requestPasswordReset({ email: "ann@acme.test" }, "203.0.113.1");
		await held.reached;
		await requestPasswordReset({ email: "ben@acme.test" }, "203.0.113.2");
		await settleResetRequests();
		await new Promise((resolve) => setTimeout(resolve, 200));
		held.release();
		expect((await server().waitFor(2, 5_000))[1]?.to).toEqual(["ben@acme.test"]);
		await settleSends();
	});

	test("a fourth live link retires the oldest one and cancels its queued email", async () => {
		await resetReady();
		await member("gus", "gus@acme.test");
		const oldest = await queuedReset("gus@acme.test");
		const links: string[] = [];
		for (let index = 1; index <= 3; index++) {
			await stopEmailRuntime();
			startEmailRuntime();
			await requestPasswordReset({ email: "gus@acme.test" }, `203.0.113.${index}`);
			links.push(
				linkFrom((await server().waitFor(index))[index - 1]?.text ?? "", "reset")
					.split("/")
					.pop() ?? "",
			);
			await settleSends();
		}
		const live = await organizationQuery<{ n: number }>(
			statement(
				"SELECT count(*) AS n FROM password_reset_tokens WHERE used_at IS NULL AND expires_at>?",
				[new Date().toISOString()],
				"get",
			),
		);
		expect(live.n).toBe(3);
		expect((await outbox()).find((row) => row.id === oldest.id)).toMatchObject({ status: "cancelled" });
		expect(await retryNow()).toMatchObject({ sent: 0 });
		expect(server().received.length).toBe(3);
		const done = await call(
			"/api/auth/password-reset/complete",
			"POST",
			{ token: links[0], password: "brand new password" },
			"",
		);
		expect(done.status).toBe(200);
	}, 30_000);

	test("changing the password cancels a reset email still waiting to retry and voids its link", async () => {
		await resetReady();
		const hal = await member("hal", "hal@acme.test");
		const queued = await queuedReset("hal@acme.test");
		const changed = await call(
			"/api/auth/password",
			"POST",
			{ currentPassword: "member password 1", password: "changed password 1" },
			hal.token,
		);
		expect(changed.status).toBe(200);
		expect((await outbox()).find((row) => row.id === queued.id)).toMatchObject({
			status: "cancelled",
			body_text: null,
		});
		expect(await retryNow()).toMatchObject({ sent: 0 });
		expect(server().received.length).toBe(0);
		const open = await organizationQuery<{ n: number }>(
			statement("SELECT count(*) AS n FROM password_reset_tokens WHERE used_at IS NULL", [], "get"),
		);
		expect(open.n).toBe(0);
	});

	test("a completed reset cancels any other reset email for that person", async () => {
		await resetReady();
		await member("ida", "ida@acme.test");
		await call("/api/auth/password-reset/request", "POST", { email: "ida@acme.test" }, "");
		const [email] = await server().waitFor(1);
		const token = linkFrom(email?.text ?? "", "reset")
			.split("/")
			.pop();
		const at = new Date().toISOString();
		await organizationWrite([
			statement(
				"INSERT INTO email_outbox (id,kind,ref_id,recipient,subject,body_text,body_html,status,attempts,next_attempt_at,expires_at,created_at,updated_at) SELECT 'eml_stale','password_reset',ref_id,recipient,subject,body_text,body_html,'queued',1,?,expires_at,?,? FROM email_outbox WHERE kind='password_reset'",
				[new Date(Date.now() + 60_000).toISOString(), at, at],
			),
		]);
		const done = await call("/api/auth/password-reset/complete", "POST", { token, password: "brand new password" }, "");
		expect(done.status).toBe(200);
		expect((await outbox()).find((row) => row.id === "eml_stale")).toMatchObject({ status: "cancelled" });
		expect(await retryNow()).toMatchObject({ sent: 0 });
		expect(server().received.length).toBe(1);
	});

	test("never emails a reset link whose account was deactivated while it waited", async () => {
		await resetReady();
		const jo = await member("jo", "jo@acme.test");
		const queued = await queuedReset("jo@acme.test");
		await organizationWrite([statement("UPDATE users SET status='deactivated' WHERE id=?", [jo.userId])]);
		expect(await retryNow()).toMatchObject({ sent: 0, expired: 1 });
		expect((await outbox()).find((row) => row.id === queued.id)).toMatchObject({ status: "failed", body_text: null });
		expect(server().received.length).toBe(0);
	});

	test("never emails a reset link after an administrator turned reset off", async () => {
		await resetReady();
		await member("kai", "kai@acme.test");
		const queued = await queuedReset("kai@acme.test");
		await configure(server(), { passwordReset: false, password: undefined });
		expect((await outbox()).find((row) => row.id === queued.id)).toMatchObject({
			status: "cancelled",
			body_text: null,
		});
		expect(await retryNow()).toMatchObject({ sent: 0 });
		expect(server().received.length).toBe(0);
	});

	async function mailedToken(address: string, count: number): Promise<string> {
		await call("/api/auth/password-reset/request", "POST", { email: address }, "");
		const email = (await server().waitFor(count))[count - 1];
		await settleSends();
		expect(email?.to).toEqual([address]);
		return (
			linkFrom(email?.text ?? "", "reset")
				.split("/")
				.pop() ?? ""
		);
	}
	async function redeem(token: string) {
		return (await call("/api/auth/password-reset/complete", "POST", { token, password: "attacker chosen pw" }, ""))
			.status;
	}

	const accountChanges: readonly (readonly [string, (userId: string) => Promise<void>])[] = [
		[
			"an address change",
			async (userId) => {
				expect((await call(`/api/org/users/${userId}`, "PATCH", { email: "moved@acme.test" })).status).toBe(200);
			},
		],
		[
			"deactivation, even after reactivation",
			async (userId) => {
				expect(
					(await call(`/api/org/users/${userId}/deactivate`, "POST", { mode: "keep", dryRun: false })).status,
				).toBe(202);
				expect((await call(`/api/org/users/${userId}/reactivate`, "POST", {})).status).toBe(200);
			},
		],
		[
			"switching reset off and on again",
			async () => {
				await configure(server(), { passwordReset: false, password: undefined });
				await configure(server(), { passwordReset: true, password: undefined });
			},
		],
		[
			"turning email off and on again",
			async () => {
				expect((await call("/api/org/email", "DELETE")).status).toBe(200);
				await configure(server());
			},
		],
	];
	for (const [change, apply] of accountChanges)
		test(`${change} voids an emailed reset link for good`, async () => {
			await resetReady();
			const dave = await member("dave", "dave@acme.test");
			const token = await mailedToken("dave@acme.test", 1);
			await apply(dave.userId);
			expect(await redeem(token)).toBe(400);
			const open = await organizationQuery<{ n: number }>(
				statement("SELECT count(*) AS n FROM password_reset_tokens WHERE used_at IS NULL", [], "get"),
			);
			expect(open.n).toBe(0);
		});

	test("voiding a link cancels its queued email in the same change", async () => {
		await resetReady();
		const hana = await member("hana", "hana@acme.test");
		const queued = await queuedReset("hana@acme.test");
		expect((await call(`/api/org/users/${hana.userId}`, "PATCH", { email: "hana-new@acme.test" })).status).toBe(200);
		expect((await outbox()).find((row) => row.id === queued.id)).toMatchObject({ status: "cancelled" });
		const ian = await member("ian", "ian@acme.test");
		const second = await queuedReset("ian@acme.test");
		expect(
			(await call(`/api/org/users/${ian.userId}/deactivate`, "POST", { mode: "keep", dryRun: false })).status,
		).toBe(202);
		expect((await outbox()).find((row) => row.id === second.id)).toMatchObject({ status: "cancelled" });
		await member("jill", "jill@acme.test");
		const third = await queuedReset("jill@acme.test");
		await configure(server(), { passwordReset: false, password: undefined });
		expect((await outbox()).find((row) => row.id === third.id)).toMatchObject({ status: "cancelled" });
		expect(await retryNow()).toMatchObject({ sent: 0 });
		expect(server().received.length).toBe(0);
	});

	test("answers identically for unknown, deactivated and single sign-on accounts (A14)", async () => {
		await resetReady();
		await member("dee", "dee@acme.test");
		await member("sso-only", "sso@acme.test");
		const gone = await member("gone", "gone@acme.test");
		await organizationWrite([
			statement("UPDATE users SET password_hash=NULL WHERE username='sso-only'"),
			statement("UPDATE users SET status='deactivated' WHERE id=?", [gone.userId]),
		]);
		const shape = async (address: string) => {
			const response = await call("/api/auth/password-reset/request", "POST", { email: address }, "");
			return {
				status: response.status,
				body: await response.text(),
				headers: [...response.headers.entries()].filter(([name]) => name !== "date").sort(),
			};
		};
		const known = await shape("dee@acme.test");
		expect(known.status).toBe(202);
		for (const other of ["nobody@acme.test", "sso@acme.test", "gone@acme.test"])
			expect(await shape(other)).toEqual(known);
		await settleResetRequests();
		await server().waitFor(1);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(server().received.map((email) => email.to[0])).toEqual(["dee@acme.test"]);
	});

	test("request latency does not depend on whether the account exists", async () => {
		await resetReady();
		const known: string[] = [];
		for (let index = 0; index < 8; index++) {
			const address = `timing${index}@acme.test`;
			await member(`timing-${index}`, address);
			known.push(address);
		}
		const sample = async (address: string, client: string) => {
			await settleResetRequests();
			const started = performance.now();
			await requestPasswordReset({ email: address }, client);
			return performance.now() - started;
		};
		const existing: number[] = [];
		const missing: number[] = [];
		for (let round = 0; round < 8; round++) {
			existing.push(await sample(known[round] ?? "", `10.0.0.${round}`));
			missing.push(await sample(`ghost${round}@acme.test`, `10.0.1.${round}`));
		}
		const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
		expect(Math.abs(median(existing) - median(missing))).toBeLessThan(5);
		await settleResetRequests();
	});

	test("an anonymous flood mails an address at most three times an hour and keeps the victim's link", async () => {
		await resetReady();
		await member("vic", "vic@acme.test");
		await requestPasswordReset({ email: "vic@acme.test" }, "203.0.113.200");
		const [first] = await server().waitFor(1);
		const victim = linkFrom(first?.text ?? "", "reset")
			.split("/")
			.pop();
		const answers = new Set<string>();
		for (let index = 0; index < 20; index++)
			answers.add(JSON.stringify(await requestPasswordReset({ email: "vic@acme.test" }, `198.51.100.${index}`)));
		await settleResetRequests();
		await settleSends();
		expect([...answers]).toEqual([JSON.stringify({ accepted: true })]);
		expect(server().received.filter((email) => email.to[0] === "vic@acme.test").length).toBe(3);
		setSystemTime(new Date(Date.now() + 20 * 60_000));
		try {
			await requestPasswordReset({ email: "vic@acme.test" }, "198.51.100.99");
			await settleResetRequests();
		} finally {
			setSystemTime();
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(server().received.filter((email) => email.to[0] === "vic@acme.test").length).toBe(3);
		const done = await call(
			"/api/auth/password-reset/complete",
			"POST",
			{ token: victim, password: "victim new password" },
			"",
		);
		expect(done.status).toBe(200);
	});

	test("rate-limits per address without revealing it and per client with 429", async () => {
		await resetReady();
		await member("eve", "eve@acme.test");
		for (let index = 0; index < 4; index++)
			expect(await requestPasswordReset({ email: "eve@acme.test" }, `192.0.2.${index}`)).toEqual({ accepted: true });
		await settleResetRequests();
		expect((await outbox()).filter((row) => row.kind === "password_reset").length).toBe(3);
		for (let index = 0; index < 10; index++)
			await requestPasswordReset({ email: `n${index}@acme.test` }, "198.51.100.7");
		await expect(requestPasswordReset({ email: "n11@acme.test" }, "198.51.100.7")).rejects.toMatchObject({
			status: 429,
		});
		await settleResetRequests();
	});

	test("an administrator can turn reset off, which also voids outstanding links", async () => {
		await resetReady();
		await member("fin", "fin@acme.test");
		await call("/api/auth/password-reset/request", "POST", { email: "fin@acme.test" }, "");
		const [email] = await server().waitFor(1);
		const token = linkFrom(email?.text ?? "", "reset")
			.split("/")
			.pop();
		await configure(server(), { passwordReset: false, password: undefined });
		expect((await call("/api/auth/password-reset/request", "POST", { email: "fin@acme.test" }, "")).status).toBe(404);
		expect(
			(await call("/api/auth/password-reset/complete", "POST", { token, password: "brand new password" }, "")).status,
		).toBe(400);
	});
});
