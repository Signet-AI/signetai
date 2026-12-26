import "../../../../tests/support/connector-safety.js";
import { expect, test } from "bun:test";
import { Command } from "commander";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportAudit, registerOrganizationCommands } from "./organization.js";

test("admin commands preserve typed payloads and audit filters", async () => {
	const calls: { path: string; method: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			calls.push({
				path: new URL(request.url).pathname + new URL(request.url).search,
				method: request.method,
				body: request.method === "GET" ? null : await request.json(),
			});
			return Response.json({ ok: true });
		},
	});
	try {
		for (const args of [
			["org", "users", "list"],
			["org", "users", "invite", "--email", "bob@example.com", "--role", "member", "--team", "grp_eng"],
			["org", "users", "role", "usr_bob", "readonly"],
			["org", "users", "reactivate", "usr_bob"],
			["org", "teams", "create", "payments"],
			["org", "teams", "add", "grp_eng", "usr_bob", "--role", "owner"],
			["org", "access", "usr_bob"],
			["audit", "--actor", "usr_bob", "--action", "user.deactivated", "--since", "2026-11-01T00:00:00Z"],
		]) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: () => {},
			});
			await program.parseAsync([...args, "--json"], { from: "user" });
		}
		expect(calls).toEqual([
			{ path: "/api/org/users", method: "GET", body: null },
			{
				path: "/api/org/invites",
				method: "POST",
				body: { email: "bob@example.com", role: "member", groupIds: ["grp_eng"] },
			},
			{ path: "/api/org/users/usr_bob", method: "PATCH", body: { role: "readonly" } },
			{ path: "/api/org/users/usr_bob/reactivate", method: "POST", body: {} },
			{ path: "/api/org/groups", method: "POST", body: { name: "payments" } },
			{ path: "/api/org/groups/grp_eng/members/usr_bob", method: "PUT", body: { role: "owner" } },
			{ path: "/api/org/access/usr_bob", method: "GET", body: null },
			{
				path: "/api/org/audit?actor=usr_bob&action=user.deactivated&since=2026-11-01T00%3A00%3A00Z",
				method: "GET",
				body: null,
			},
		]);
	} finally {
		server.stop(true);
	}
});

test("classify previews impact before dispatch and waits for terminal status", async () => {
	const calls: string[] = [];
	const output: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			calls.push(path);
			if (path === "/api/classifications") return Response.json([{ id: "cls_hr", name: "HR" }]);
			if (path.endsWith("/preview")) return Response.json({ evidence: 1, derived: 14 });
			if (path.endsWith("/apply")) return Response.json({ jobId: "job_classify" }, { status: 202 });
			return Response.json({ id: "job_classify", status: "complete" });
		},
	});
	try {
		const program = new Command();
		registerOrganizationCommands(program, {
			env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
			print: (value) => output.push(value),
		});
		await program.parseAsync(["classify", "memory:mem_1", "--agent", "agent_a", "--as", "HR", "--wait", "--json"], {
			from: "user",
		});
		expect(calls).toEqual([
			"/api/classifications",
			"/api/classifications/cls_hr/preview",
			"/api/classifications/cls_hr/apply",
			"/api/org/jobs/job_classify",
		]);
		expect(JSON.parse(output.at(-1) ?? "null")).toMatchObject({
			preview: { derived: 14 },
			jobId: "job_classify",
			job: { status: "complete" },
		});
	} finally {
		server.stop(true);
	}
});

test("classification definition commands keep audience principals explicit", async () => {
	const calls: { path: string; method: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			calls.push({
				path: `${url.pathname}${url.search}`,
				method: request.method,
				body: request.method === "GET" ? null : await request.json(),
			});
			return Response.json([]);
		},
	});
	try {
		for (const args of [
			["classification", "create", "HR", "--audience", "group:grp_hr", "user:usr_carol"],
			["classification", "audience", "cls_hr", "--audience", "group:grp_hr"],
			["classification", "list"],
			["classification", "jobs"],
			["classification", "jobs", "--limit", "20", "--cursor", "next"],
			["classification", "cancel", "job_1"],
			["org", "agents", "list"],
		]) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: () => {},
			});
			await program.parseAsync([...args, "--json"], { from: "user" });
		}
		expect(calls).toEqual([
			{
				path: "/api/classifications",
				method: "POST",
				body: {
					name: "HR",
					audience: [
						{ kind: "group", id: "grp_hr" },
						{ kind: "user", id: "usr_carol" },
					],
				},
			},
			{ path: "/api/classifications/cls_hr/audience", method: "PUT", body: [{ kind: "group", id: "grp_hr" }] },
			{ path: "/api/classifications", method: "GET", body: null },
			{ path: "/api/classifications/jobs", method: "GET", body: null },
			{ path: "/api/classifications/jobs?limit=20&cursor=next", method: "GET", body: null },
			{ path: "/api/classifications/jobs/job_1/cancel", method: "POST", body: {} },
			{ path: "/api/agents", method: "GET", body: null },
		]);
	} finally {
		server.stop(true);
	}
});

test("offboarding defaults to preview and --confirm --wait follows the job", async () => {
	const calls: { path: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const body = request.method === "GET" ? null : await request.json();
			calls.push({ path, body });
			if (path.endsWith("/deactivate"))
				return Response.json(body.dryRun ? { plan: { counts: { keys: 2 } } } : { jobId: "job_offboard" });
			return Response.json({ id: "job_offboard", status: "complete" });
		},
	});
	try {
		const output: string[] = [];
		for (const flags of [[], ["--confirm", "--wait"]]) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: (value) => output.push(value),
			});
			await program.parseAsync(["org", "users", "deactivate", "usr_member", ...flags, "--json"], { from: "user" });
		}
		expect(calls).toEqual([
			{ path: "/api/org/users/usr_member/deactivate", body: { mode: "keep", dryRun: true } },
			{ path: "/api/org/users/usr_member/deactivate", body: { mode: "keep", dryRun: false } },
			{ path: "/api/org/jobs/job_offboard", body: null },
		]);
		expect(JSON.parse(output.at(-1) ?? "null").status).toBe("complete");
	} finally {
		server.stop(true);
	}
});

test("remote feature commands use the same explicit target as organization administration", async () => {
	const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ selected: true }) });
	const decoy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ selected: false }) });
	const previous = process.env.SIGNET_DAEMON_URL;
	process.env.SIGNET_DAEMON_URL = decoy.url.origin;
	try {
		for (const args of [["list"], ["allow", "git.sync"], ["deny", "git.sync"]]) {
			const output: string[] = [];
			const program = new Command();
			registerOrganizationCommands(program, { env: {}, print: (value) => output.push(value) });
			await program.parseAsync(["org", "remote-features", ...args, "--url", target.url.origin, "--json"], {
				from: "user",
			});
			expect(output.map((value) => JSON.parse(value))).toEqual([{ selected: true }]);
		}
	} finally {
		if (previous === undefined) delete process.env.SIGNET_DAEMON_URL;
		else process.env.SIGNET_DAEMON_URL = previous;
		await target.stop(true);
		await decoy.stop(true);
	}
});

async function recordCalls(commands: readonly (readonly string[])[], respond = () => Response.json({ ok: true })) {
	const calls: { path: string; method: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const text = await request.text();
			calls.push({
				path: new URL(request.url).pathname + new URL(request.url).search,
				method: request.method,
				body: text ? JSON.parse(text) : null,
			});
			return respond();
		},
	});
	try {
		for (const args of commands) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: () => {},
			});
			await program.parseAsync([...args, "--json"], { from: "user" });
		}
	} finally {
		server.stop(true);
	}
	return calls;
}

test("team, agent and access commands are thin transports over the daemon operations", async () => {
	expect(
		await recordCalls([
			["org", "teams", "create", "Research", "--description", "Lab work"],
			["org", "agents", "create", "Payments bot", "--team", "grp_platform"],
			["org", "agents", "create", "Research assistant", "--new-team", "Research"],
			["org", "agents", "create", "My notes", "--personal"],
			["org", "agents", "create", "Support bot", "--everyone"],
			["org", "agents", "show", "agent-pay"],
			["org", "access", "usr_bob"],
			["org", "access", "explain", "usr_bob", "agent-pay"],
			["org", "access", "grant", "usr_bob", "agent-pay"],
			["org", "access", "revoke", "usr_bob", "agent-pay"],
			["org", "users", "invites"],
			["org", "users", "uninvite", "inv_1"],
		]),
	).toEqual([
		{ path: "/api/org/groups", method: "POST", body: { name: "Research", description: "Lab work" } },
		{
			path: "/api/agents",
			method: "POST",
			body: { name: "Payments bot", kind: "team", ownerGroupId: "grp_platform" },
		},
		{
			path: "/api/agents",
			method: "POST",
			body: { name: "Research assistant", kind: "team", newTeam: { name: "Research" } },
		},
		{ path: "/api/agents", method: "POST", body: { name: "My notes", kind: "personal" } },
		{ path: "/api/agents", method: "POST", body: { name: "Support bot", kind: "team", ownerGroupId: "everyone" } },
		{ path: "/api/org/agents/agent-pay/access", method: "GET", body: null },
		{ path: "/api/org/access/usr_bob", method: "GET", body: null },
		{ path: "/api/org/access/usr_bob/agents/agent-pay", method: "GET", body: null },
		{ path: "/api/org/agents/agent-pay/access", method: "POST", body: { userId: "usr_bob" } },
		{ path: "/api/org/agents/agent-pay/access/usr_bob", method: "DELETE", body: null },
		{ path: "/api/org/invites", method: "GET", body: null },
		{ path: "/api/org/invites/inv_1", method: "DELETE", body: null },
	]);
});

test("agent create refuses an ambiguous owner before calling the daemon", async () => {
	const calls: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			calls.push(new URL(request.url).pathname);
			return Response.json({ ok: true });
		},
	});
	const errors: string[] = [];
	const originalWrite = process.stderr.write;
	const originalExit = process.exitCode;
	process.stderr.write = (chunk: string | Uint8Array) => {
		errors.push(String(chunk));
		return true;
	};
	try {
		for (const flags of [[], ["--team", "grp_a", "--personal"], ["--everyone", "--team", "grp_a"]]) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: () => {},
			});
			await program.parseAsync(["org", "agents", "create", "Ambiguous", ...flags, "--json"], { from: "user" });
		}
		expect(calls).toEqual([]);
		expect(errors.join("\n")).toContain("--new-team");
		expect(errors.join("\n")).toContain("--everyone");
		expect(process.exitCode).toBe(1);
	} finally {
		process.stderr.write = originalWrite;
		process.exitCode = originalExit ?? 0;
		server.stop(true);
	}
});

test("access revoke and team remove print the daemon's owner refusal", async () => {
	const refusals: Record<string, { error: string; reason: string }> = {
		"/api/org/agents/agent-pay/access/usr_alice": {
			error:
				"Alice is an owner of Platform. Removing their access would remove an owner; change their role in Platform first",
			reason: "team_owner",
		},
		"/api/org/groups/grp_platform/members/usr_alice": {
			error: "Platform needs at least one owner. Make someone else an owner of Platform first, or delete the team",
			reason: "last_owner",
		},
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const refusal = refusals[new URL(request.url).pathname];
			return refusal ? Response.json(refusal, { status: 409 }) : Response.json({ ok: true });
		},
	});
	const errors: string[] = [];
	const originalWrite = process.stderr.write;
	const originalExit = process.exitCode;
	process.stderr.write = (chunk: string | Uint8Array) => {
		errors.push(String(chunk));
		return true;
	};
	try {
		for (const args of [
			["org", "access", "revoke", "usr_alice", "agent-pay"],
			["org", "teams", "remove", "grp_platform", "usr_alice"],
		]) {
			const program = new Command();
			registerOrganizationCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: () => {},
			});
			await program.parseAsync(args, { from: "user" });
		}
		expect(errors.join("")).toContain("Alice is an owner of Platform");
		expect(errors.join("")).toContain("Platform needs at least one owner");
		expect(process.exitCode).toBe(1);
	} finally {
		process.stderr.write = originalWrite;
		process.exitCode = originalExit ?? 0;
		server.stop(true);
	}
});

test("settings, invitation and key commands call the same daemon routes as the dashboard", async () => {
	expect(
		await recordCalls([
			["org", "settings", "show"],
			["org", "settings", "set", "--name", "Acme", "--audit-retention-days", "30", "--password-login", "off"],
			["org", "invites", "list"],
			["org", "invites", "revoke", "inv_1"],
			["org", "keys", "list", "--user", "usr_bob", "--kind", "connector"],
			["org", "keys", "revoke", "key_1", "key_2"],
			["org", "keys", "assign", "key_1", "usr_bob"],
		]),
	).toEqual([
		{ path: "/api/org/settings", method: "GET", body: null },
		{
			path: "/api/org/settings",
			method: "PATCH",
			body: { name: "Acme", auditRetentionDays: 30, passwordLogin: false },
		},
		{ path: "/api/org/invites", method: "GET", body: null },
		{ path: "/api/org/invites/inv_1", method: "DELETE", body: null },
		{ path: "/api/org/keys?user=usr_bob&kind=connector", method: "GET", body: null },
		{ path: "/api/org/keys/revoke", method: "POST", body: { ids: ["key_1", "key_2"] } },
		{ path: "/api/org/keys/key_1", method: "PATCH", body: { userId: "usr_bob" } },
	]);
	const originalExit = process.exitCode;
	try {
		const refused = await recordCalls([["org", "settings", "set", "--password-login", "maybe"]]);
		expect(refused).toEqual([]);
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = originalExit ?? 0;
	}
});

test("upgrade review commands send the reviewed revision and plan", async () => {
	const plan = join(tmpdir(), `upgrade-plan-${process.pid}.json`);
	await writeFile(plan, JSON.stringify({ agents: [{ id: "legacy", owner: "usr_alice" }] }));
	try {
		expect(
			await recordCalls([
				["org", "upgrade", "status"],
				["org", "upgrade", "status", "job_1"],
				["org", "upgrade", "preview", "--plan", plan],
				["org", "upgrade", "revise", "job_1", "--revision", "r1", "--plan", plan],
				["org", "upgrade", "confirm", "job_1", "--revision", "r2"],
				["org", "upgrade", "cancel", "job_1", "--revision", "r2"],
			]),
		).toEqual([
			{ path: "/api/org/upgrade", method: "GET", body: null },
			{ path: "/api/org/upgrade/job_1", method: "GET", body: null },
			{ path: "/api/org/upgrade/preview", method: "POST", body: { agents: [{ id: "legacy", owner: "usr_alice" }] } },
			{
				path: "/api/org/upgrade/job_1",
				method: "PUT",
				body: { revision: "r1", plan: { agents: [{ id: "legacy", owner: "usr_alice" }] } },
			},
			{ path: "/api/org/upgrade/job_1/confirm", method: "POST", body: { revision: "r2" } },
			{ path: "/api/org/upgrade/job_1/cancel", method: "POST", body: { revision: "r2" } },
		]);
	} finally {
		await rm(plan, { force: true });
	}
});

test("audit export streams the daemon's NDJSON through the CLI's daemon stream", async () => {
	const requested: string[] = [];
	const written: string[] = [];
	const lines = '{"action":"user.invited"}\n{"action":"user.deactivated"}\n';
	const program = new Command();
	registerOrganizationCommands(program, {
		env: { SIGNET_DAEMON_URL: "http://127.0.0.1:9", SIGNET_API_KEY: "fixture" },
		print: () => {},
		write: (chunk) => written.push(chunk),
		fetchStream: async (path) => {
			requested.push(path);
			return { ok: true, response: new Response(lines, { headers: { "content-type": "application/x-ndjson" } }) };
		},
	});
	await program.parseAsync(["audit", "--export", "--action", "user.invited"], { from: "user" });
	expect(requested).toEqual(["/api/org/audit/export?action=user.invited"]);
	expect(written.join("")).toBe(lines);
	await expect(
		exportAudit(
			async () => ({ ok: false, reason: "http", status: 403, error: "permission" }),
			new URLSearchParams(),
			() => {},
		),
	).rejects.toThrow("Audit export failed (HTTP 403): permission");
});
