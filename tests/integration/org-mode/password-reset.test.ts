import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { cli, convert, invite, login, password, personalDaemon, waitConverted } from "./conversion-support";
import { record, request, success, text } from "./http";

const replacement = "a brand new passphrase for the solo owner";

test("solo password reset works only on the private socket while one user exists", async () => {
	const daemon = await personalDaemon();
	try {
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await waitConverted(daemon);
		const alice = await login(daemon, "alice");
		expect((await request(daemon.origin, "/api/auth/sessions", alice)).status).toBe(200);
		const flow = record(
			(await request(daemon.origin, "/api/auth/device/start", {}, "POST", { client: "cli", deviceName: "laptop" }))
				.body,
		);
		const approved = await request(daemon.origin, "/api/auth/device/approve", alice, "POST", {
			userCode: flow.userCode,
			decision: "approve",
		});
		expect(approved.status).toBe(200);
		const device = record(
			(await request(daemon.origin, "/api/auth/device/token", {}, "POST", { deviceCode: flow.deviceCode })).body,
		);
		const laptop = { bearer: text(device.accessToken) };
		expect((await request(daemon.origin, "/api/auth/sessions", laptop)).status).toBe(200);

		const overTcp = await request(daemon.origin, "/api/org/password-reset", alice, "POST", { password: replacement });
		expect(overTcp.status).toBe(403);
		expect(record(overTcp.body).reason).toBe("host_operation_local_only");
		const anonymous = await request(daemon.origin, "/api/org/password-reset", {}, "POST", { password: replacement });
		expect(anonymous.status).toBe(401);

		const reset = await cli(daemon, ["org", "password", "reset", "--password-stdin", "--json"], replacement);
		expect(reset.code, reset.stderr + reset.stdout).toBe(0);
		const revoked = record(JSON.parse(reset.stdout.trim().split("\n").at(-1) ?? "{}")).revokedSessions;
		expect(revoked).toBeGreaterThanOrEqual(2);
		expect((await request(daemon.origin, "/api/auth/sessions", alice)).status).toBe(401);
		expect((await request(daemon.origin, "/api/auth/sessions", laptop)).status).toBe(401);
		expect(
			(await request(daemon.origin, "/api/auth/refresh", {}, "POST", { refreshToken: text(device.refreshToken) }))
				.status,
		).toBe(401);
		const live = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		try {
			expect(
				live
					.query(
						"SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users)",
					)
					.get(),
			).toEqual({ n: 0 });
		} finally {
			live.close();
		}
		const stale = await request(daemon.origin, "/api/auth/login", {}, "POST", { username: "alice", password });
		expect(stale.status).toBe(401);
		const fresh = await login(daemon, "alice", replacement);

		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		try {
			const audit = db
				.query("SELECT target_kind,detail_json FROM audit_events WHERE action='user.password_reset'")
				.all()
				.map((row) => record(row));
			expect(audit).toHaveLength(1);
			expect(audit[0]?.target_kind).toBe("user");
			expect(JSON.stringify(audit[0])).not.toContain(replacement);
		} finally {
			db.close();
		}

		await invite(daemon, fresh, "bob", "member");
		const refusal = async () => {
			const refused = await cli(
				daemon,
				["org", "password", "reset", "--password-stdin", "--json"],
				`${replacement} again`,
			);
			expect(refused.code).not.toBe(0);
			const output = refused.stdout + refused.stderr;
			expect(output).toContain("password_reset_requires_single_user");
			expect(output).not.toContain("ask another admin");
			return output;
		};
		expect(await refusal()).toContain("can set it up in Settings > Email");

		success(
			await request(daemon.origin, "/api/org/settings", fresh, "PATCH", { publicUrl: daemon.origin }),
			"public URL",
		);
		success(
			await request(daemon.origin, "/api/org/email", fresh, "PUT", {
				preset: "other",
				host: "127.0.0.1",
				port: 9,
				security: "none",
				username: null,
				fromName: "Signet",
				fromAddress: "signet@example.test",
				passwordReset: true,
			}),
			"email settings",
		);
		expect(await refusal()).toContain("Forgot password?");
		await login(daemon, "alice", replacement);
	} finally {
		await daemon.dispose();
	}
}, 300_000);
