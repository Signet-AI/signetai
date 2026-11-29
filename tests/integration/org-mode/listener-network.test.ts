import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";

test("daemon listener separates trusted forwarded clients and honors HTTPS origin", async () => {
	const daemon = await OrgDaemon.create(async (host) => {
		const path = join(host.workspace, "agent.yaml");
		await writeFile(
			path,
			(await readFile(path, "utf8")).replace("mode: team", "mode: team\n  trustedProxies: [127.0.0.1]"),
		);
	});
	try {
		const claim = await fetch(`${daemon.origin}/api/org/claim`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				setupToken: await daemon.setupToken(),
				organizationName: "Listener fixture",
				admin: { username: "admin", displayName: "Admin", password: "listener-fixture-password" },
			}),
		});
		expect(claim.status).toBe(200);
		await claim.text();
		const login = async (client: string) => {
			const response = await fetch(`${daemon.origin}/api/auth/login`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-forwarded-for": client,
					"x-forwarded-proto": "https",
					"x-forwarded-host": "org.example.com",
					origin: "https://org.example.com",
				},
				body: JSON.stringify({ username: "listener-fixture", password: "invalid" }),
			});
			await response.text();
			return response.status;
		};
		expect(await login("203.0.113.1")).toBe(401);
		for (let i = 0; i < 4; i++) expect(await login("203.0.113.1")).toBe(401);
		expect(await login("203.0.113.1")).toBe(429);
		expect(await login("203.0.113.99")).toBe(401);
	} finally {
		await daemon.dispose();
	}
}, 30_000);
