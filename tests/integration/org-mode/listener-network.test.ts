import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { isTailnetAddress } from "../../../platform/core/src/network";
import { bodyText, convertOverSocket, login, personalDaemon, setMode, socketRequest } from "./conversion-support";
import { OrgDaemon } from "./daemon";
import { record, request, until } from "./http";
import { claimSolo } from "./remote-fixture";

function lanAddress(): string | undefined {
	return Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.find((entry) => !entry.internal && entry.family === "IPv4" && !isTailnetAddress(entry.address))?.address;
}

async function reachable(url: string): Promise<boolean> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
		await response.text();
		return true;
	} catch {
		return false;
	}
}

test("health reports the loopback listener it actually bound", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const health = await (await fetch(`${daemon.origin}/health`)).json();
		expect(health.binding).toEqual({ addresses: ["127.0.0.1"], status: "loopback", reason: null });
	} finally {
		await daemon.dispose();
	}
}, 30_000);

test("organization status reports the port the daemon listens on", async () => {
	const daemon = await OrgDaemon.create();
	try {
		expect(daemon.port).not.toBe(3850);
		const { bearer } = await claimSolo(daemon);
		const status = await request(daemon.origin, "/api/status", { bearer });
		expect(status.status).toBe(200);
		expect(record(status.body).port).toBe(daemon.port);
	} finally {
		await daemon.dispose();
	}
}, 60_000);

test("local-mode tailscale refuses the open bind and stays on loopback", async () => {
	const lan = lanAddress();
	expect(lan).toBeString();
	const daemon = await OrgDaemon.create(async (host) => {
		delete host.env.SIGNET_BIND;
		const path = join(host.workspace, "agent.yaml");
		await writeFile(
			path,
			`${(await readFile(path, "utf8")).replace("mode: team", "mode: local")}network:\n  mode: tailscale\n`,
		);
	});
	try {
		const health = await (await fetch(`${daemon.origin}/health`)).json();
		expect(health.binding).toEqual({ addresses: ["127.0.0.1"], status: "refused", reason: "auth_mode_local" });
		expect(await reachable(`http://${lan}:${daemon.port}/health/live`)).toBe(false);
	} finally {
		await daemon.dispose();
	}
}, 30_000);

test("team-mode tailscale never listens on the wildcard or a LAN address", async () => {
	const lan = lanAddress();
	expect(lan).toBeString();
	const daemon = await OrgDaemon.create(async (host) => {
		delete host.env.SIGNET_BIND;
		const path = join(host.workspace, "agent.yaml");
		await writeFile(path, `${await readFile(path, "utf8")}network:\n  mode: tailscale\n`);
	});
	try {
		const health = await (await fetch(`${daemon.origin}/health`)).json();
		expect(health.binding.addresses).not.toContain("0.0.0.0");
		expect(health.binding.addresses[0]).toBe("127.0.0.1");
		expect(["tailnet", "unavailable"]).toContain(health.binding.status);
		for (const address of health.binding.addresses.slice(1)) expect(isTailnetAddress(address)).toBe(true);
		expect(await reachable(`http://${lan}:${daemon.port}/health/live`)).toBe(false);
	} finally {
		await daemon.dispose();
	}
}, 30_000);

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

test("bad remote policy cannot prevent local or claimed organization boot", async () => {
	const daemon = await OrgDaemon.create(async (host) => {
		const path = join(host.workspace, "agent.yaml");
		await writeFile(path, (await readFile(path, "utf8")).replace("mode: team", "mode: local"));
		await writeFile(join(host.workspace, "remote-host-features.json"), "corrupt", { mode: 0o644 });
	});
	try {
		expect((await (await fetch(`${daemon.origin}/health`)).json()).remoteFeatures).toBe("ignored");
		await daemon.stop();
		const config = join(daemon.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("mode: local", "mode: team"));
		await daemon.start();
		const claim = await fetch(`${daemon.origin}/api/org/claim`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				setupToken: await daemon.setupToken(),
				organizationName: "Policy fixture",
				admin: { username: "admin", displayName: "Admin", password: "policy-fixture-password" },
			}),
		});
		expect(claim.status).toBe(200);
		await claim.text();
		await daemon.restart();
		expect((await (await fetch(`${daemon.origin}/health`)).json()).remoteFeatures).toBe(
			"invalid(remote_features_file_unsafe)",
		);
	} finally {
		await daemon.dispose();
	}
}, 30_000);

async function lanStatus(url: string): Promise<string> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
		await response.text();
		return String(response.status);
	} catch {
		return "ECONN";
	}
}

function watchLan(url: string): { stop(): Promise<string[]> } {
	const seen: string[] = [];
	let running = true;
	const loop = (async () => {
		while (running) {
			const status = await lanStatus(url);
			if (seen.at(-1) !== status) seen.push(status);
			await Bun.sleep(2);
		}
	})();
	return {
		stop: async () => {
			running = false;
			await loop;
			return seen;
		},
	};
}

test("a hot reload to local mode closes the open listener before local authority applies", async () => {
	const lan = lanAddress();
	expect(lan).toBeString();
	const daemon = await OrgDaemon.create(async (host) => {
		host.env.SIGNET_BIND = "0.0.0.0";
	});
	try {
		const url = `http://${lan}:${daemon.port}/api/memories?limit=1`;
		expect(record((await request(daemon.origin, "/health")).body).binding).toEqual({
			addresses: ["0.0.0.0"],
			status: "open",
			reason: null,
		});
		expect(await lanStatus(url)).toBe("401");
		const watch = watchLan(url);
		await setMode(daemon, "local");
		await until(
			async () => record((await request(daemon.origin, "/api/mode").catch(() => ({ body: {} }))).body).mode === "local",
			"hot reload applies local mode",
			20_000,
		);
		await Bun.sleep(300);
		const seen = await watch.stop();
		expect(seen).not.toContain("200");
		expect(seen.at(-1)).toBe("ECONN");
		expect(record((await request(daemon.origin, "/health")).body).binding).toEqual({
			addresses: ["127.0.0.1"],
			status: "refused",
			reason: "auth_mode_local",
		});
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);
		const forwarded = await request(daemon.origin, "/api/memories?limit=1", {}, "GET", undefined, {
			"x-forwarded-for": "10.0.0.10",
		});
		expect(forwarded.status).toBe(403);
		expect(record(forwarded.body).reason).toBe("local_mode_loopback_only");
	} finally {
		await daemon.dispose();
	}
}, 120_000);

test("reverting a conversion never serves a non-loopback peer with local authority", async () => {
	const lan = lanAddress();
	expect(lan).toBeString();
	const daemon = await personalDaemon(async (host) => {
		host.env.SIGNET_BIND = "0.0.0.0";
	});
	try {
		expect(record(record((await request(daemon.origin, "/health")).body).binding).status).toBe("refused");
		const jobId = await convertOverSocket(daemon);
		const url = `http://${lan}:${daemon.port}/api/memories?limit=1`;
		expect(["401", "403"]).toContain(await lanStatus(url));
		const watch = watchLan(url);
		const reverted = await socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {});
		expect(reverted.status, bodyText(reverted)).toBe(200);
		await Bun.sleep(500);
		const seen = await watch.stop();
		expect(seen).not.toContain("200");
		expect(seen.at(-1)).toBe("ECONN");
		expect(record((await request(daemon.origin, "/api/mode")).body).mode).toBe("local");
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("a conversion over the local socket never lends host identity to network clients", async () => {
	const lan = lanAddress();
	expect(lan).toBeString();
	const daemon = await personalDaemon(async (host) => {
		host.env.SIGNET_BIND = "0.0.0.0";
	});
	try {
		await convertOverSocket(daemon);
		expect(record((await request(daemon.origin, "/health")).body).binding).toMatchObject({ status: "open" });
		const peer = await fetch(`http://${lan}:${daemon.port}/api/memories?limit=1`);
		const peerBody = await peer.text();
		expect(peer.status, peerBody).toBe(401);
		const anonymous = await request(daemon.origin, "/api/auth/whoami");
		expect(record(anonymous.body).authenticated, bodyText(anonymous)).toBe(false);
		const alice = await login(daemon, "alice");
		const signedIn = record((await request(daemon.origin, "/api/auth/whoami", alice)).body);
		expect(record(signedIn.credential).kind).not.toBe("local");
		expect(record(signedIn.user).username).toBe("alice");
	} finally {
		await daemon.dispose();
	}
}, 600_000);
