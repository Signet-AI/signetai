import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { browser, record, request, success, until } from "./http";

async function setMode(daemon: OrgDaemon, mode: "local" | "hybrid" | "team"): Promise<void> {
	const path = join(daemon.workspace, "agent.yaml");
	const text = await readFile(path, "utf8");
	await writeFile(path, text.replace(/auth:\n {2}mode: \w+/, `auth:\n  mode: ${mode}`));
}

test("a claimed organization refuses an auth downgrade live and at boot", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const claimed = await request(daemon.origin, "/api/org/claim", {}, "POST", {
			setupToken: await daemon.setupToken(),
			organizationName: "Downgrade proof",
			admin: { username: "admin", displayName: "Admin", password: crypto.randomUUID() + crypto.randomUUID() },
		});
		success(claimed, "claim");
		const admin = browser(claimed);
		expect((await request(daemon.origin, "/api/memories")).status).toBe(401);
		for (const mode of ["local", "hybrid"] as const) {
			await setMode(daemon, mode);
			await until(
				async () =>
					record(record((await request(daemon.origin, "/health")).body).organizationMode).refusedMode === mode,
				`refused ${mode} hot reload`,
				15_000,
			);
			expect((await request(daemon.origin, "/api/memories")).status).toBe(401);
			expect((await request(daemon.origin, "/api/auth/whoami", admin)).status).toBe(200);
		}
		await daemon.restart();
		const health = record((await request(daemon.origin, "/health")).body);
		expect(health.status).toBe("degraded");
		expect(record(health.organizationMode)).toMatchObject({ requiresTeam: true, blocked: true });
		for (const path of ["/api/memories", "/api/auth/whoami", "/api/agents"]) {
			const blocked = await request(daemon.origin, path);
			expect(blocked.status).toBe(503);
			expect(record(blocked.body).reason).toBe("organization_requires_team_mode");
		}
		await setMode(daemon, "team");
		await daemon.restart();
		expect(record(record((await request(daemon.origin, "/health")).body).organizationMode).blocked).toBe(false);
		expect((await request(daemon.origin, "/api/auth/whoami", admin)).status).toBe(200);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 180_000);
