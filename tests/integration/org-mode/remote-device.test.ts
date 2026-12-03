import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { OrgDaemon, repo } from "./daemon";
import { id, record, request, success, text } from "./http";
import { socketRequest } from "./conversion-support";
import { claimSolo, cliEntry, secureRequest, type TlsProxy, tlsProxy } from "./remote-fixture";

async function proxiedDaemon(): Promise<{ daemon: OrgDaemon; proxy: TlsProxy }> {
	let proxy: TlsProxy | undefined;
	const daemon = await OrgDaemon.create(async (host) => {
		host.env.XDG_RUNTIME_DIR = await mkdtemp(join(tmpdir(), ""));
		proxy = await tlsProxy(host);
		host.env.NODE_EXTRA_CA_CERTS = proxy.cert;
	});
	if (!proxy) throw new Error("TLS proxy was not created");
	return { daemon, proxy };
}

test("the daemon proves a public URL over HTTPS before saving it and refuses forged or replayed checks", async () => {
	const { daemon, proxy } = await proxiedDaemon();
	try {
		const { bearer } = await claimSolo(daemon);
		const enable = (publicUrl: string) => socketRequest(daemon, "/api/org/remote/enable", "POST", { publicUrl });

		const plain = await enable(`http://127.0.0.1:${new URL(proxy.origin).port}`);
		expect(plain.status).toBe(400);
		expect(record(plain.body).reason).toBe("public_url_not_https");

		const forged = await request(daemon.origin, "/api/org/remote/probe", {}, "POST", { nonce: "x".repeat(43) });
		expect(forged.status).toBe(409);
		expect(record(forged.body).reason).toBe("invalid_nonce");
		const forgedOverHttps = await secureRequest(proxy.origin, "/api/org/remote/probe", undefined, "POST", {
			nonce: "y".repeat(43),
		});
		expect(forgedOverHttps.status).toBe(409);

		const unreachable = await enable("https://127.0.0.1:9");
		expect(unreachable.status).toBe(503);
		expect(record(unreachable.body).reason).toBe("public_url_unverified");
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();

		const enabled = await enable(proxy.origin);
		expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
		expect(record(enabled.body)).toMatchObject({
			enabled: true,
			publicUrl: proxy.origin,
			exposure: "public-url",
			serve: "not-used",
		});
		expect(proxy.requests).toContain("POST /api/org/remote/probe");
		expect(record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl).toBe(
			proxy.origin,
		);
		const viaPublicUrl = await secureRequest(proxy.origin, "/api/org/remote/enable", bearer, "POST", {});
		expect(viaPublicUrl.status).toBe(403);

		const forgedWhoami = await secureRequest(proxy.origin, "/api/auth/whoami");
		expect(forgedWhoami.status === 401 || forgedWhoami.body.authenticated === false).toBe(true);

		for (let i = 0; i < 2; i++) {
			const disabled = await socketRequest(daemon, "/api/org/remote/disable", "POST", {});
			expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
			expect(record(disabled.body).publicUrl).toBeNull();
		}
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
	} finally {
		proxy.stop();
		await daemon.dispose();
	}
}, 120_000);

test("a laptop joins over a serve-style HTTPS origin, connects, and is refused after revocation", async () => {
	const { daemon, proxy } = await proxiedDaemon();
	try {
		const { bearer } = await claimSolo(daemon);
		expect((await socketRequest(daemon, "/api/org/remote/enable", "POST", { publicUrl: proxy.origin })).status).toBe(
			200,
		);

		const root = join(daemon.root, "laptop");
		await mkdir(root);
		const env: NodeJS.ProcessEnv = {
			...buildHermeticEnvironment({ PATH: process.env.PATH }, root),
			SIGNET_PATH: join(root, "untouched-workspace"),
			NODE_EXTRA_CA_CERTS: proxy.cert,
			DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/no-bus`,
		};
		delete env.SIGNET_DAEMON_URL;
		const cli = (args: string[]) =>
			Bun.spawn([process.execPath, cliEntry, ...args], {
				cwd: repo,
				env,
				stdout: "pipe",
				stderr: "pipe",
				timeout: 30_000,
			});

		const join_ = cli(["--json", "setup", "--join", proxy.origin, "--device-code"]);
		let stderr = "";
		let approved = false;
		const approval = (async () => {
			const reader = join_.stderr.getReader();
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				stderr += new TextDecoder().decode(chunk.value);
				const code = /Enter code: ([A-Z0-9-]+)/.exec(stderr)?.[1];
				if (code && !approved) {
					approved = true;
					expect(stderr).toContain(`Open ${proxy.origin}/`);
					success(
						await request(daemon.origin, "/api/auth/device/approve", { bearer }, "POST", {
							userCode: code,
							decision: "approve",
						}),
						"approve laptop",
					);
				}
			}
		})();
		const [joined, joinCode] = await Promise.all([new Response(join_.stdout).text(), join_.exited]);
		await approval;
		expect(joinCode, stderr).toBe(0);
		expect(JSON.parse(joined)).toMatchObject({ authenticated: true, url: proxy.origin });

		const whoami = async () => {
			const child = cli(["whoami", "--url", proxy.origin, "--json"]);
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { out, err, code };
		};
		const before = await whoami();
		expect(before.code, before.err).toBe(0);
		expect(record(record(JSON.parse(before.out)).identity).authenticated).toBe(true);

		const connect = cli(["connect", "codex", "--url", proxy.origin]);
		const [, connectErr, connectCode] = await Promise.all([
			new Response(connect.stdout).text(),
			new Response(connect.stderr).text(),
			connect.exited,
		]);
		expect(connectCode, connectErr).toBe(0);
		const keyRoot = join(text(env.HOME), ".config/signet/keys");
		const origins = await readdir(keyRoot);
		expect(origins.length).toBe(1);
		const connectorKey = (await readFile(join(keyRoot, origins[0] ?? "", "codex.key"), "utf8")).trim();
		expect((await secureRequest(proxy.origin, "/api/auth/whoami", connectorKey)).body.authenticated).toBe(true);

		const devices = success(await request(daemon.origin, "/api/auth/devices", { bearer }), "list devices");
		const laptop = (Array.isArray(devices.devices) ? devices.devices : [])
			.map(record)
			.filter((entry) => entry.revoked_at === null || entry.revoked_at === undefined)
			.find((entry) => entry.name !== "main-acceptance");
		expect(laptop).toBeDefined();
		success(await request(daemon.origin, `/api/auth/devices/${id(laptop)}`, { bearer }, "DELETE"), "revoke laptop");

		const after = await whoami();
		expect(after.code, after.err).toBe(3);
		expect((await secureRequest(proxy.origin, "/api/auth/whoami", connectorKey)).body.authenticated).toBe(false);
		expect((await secureRequest(proxy.origin, "/api/auth/profile", connectorKey)).status).toBe(401);
		expect(proxy.requests).toContain("POST /api/auth/device/token");
	} finally {
		proxy.stop();
		await daemon.dispose();
	}
}, 120_000);
