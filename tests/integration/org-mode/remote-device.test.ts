import { expect, test } from "bun:test";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { OrgDaemon, repo } from "./daemon";
import { id, record, request, success, text } from "./http";
import { claimSolo, cliEntry, secureRequest, tlsProxy, trustLoopbackProxies } from "./remote-fixture";

test("public URL verification proves the HTTPS origin and refuses replay, wrong host and plain HTTP", async () => {
	const daemon = await OrgDaemon.create(trustLoopbackProxies);
	const proxy = await tlsProxy(daemon);
	try {
		const { bearer } = await claimSolo(daemon);
		const start = async (publicUrl: string) =>
			request(daemon.origin, "/api/org/public-url/verify", { bearer }, "POST", { publicUrl });

		const plain = await start(`http://127.0.0.1:${new URL(proxy.origin).port}`);
		expect(plain.status).toBe(400);
		expect(record(plain.body).reason).toBe("public_url_not_https");

		const first = record(success(await start(proxy.origin), "verify"));
		const overHttp = await request(daemon.origin, "/api/org/public-url/confirm", { bearer }, "POST", {
			nonce: first.nonce,
		});
		expect(overHttp.status).toBe(400);
		expect(record(overHttp.body).reason).toBe("public_url_not_https");
		const consumed = await secureRequest(proxy.origin, "/api/org/public-url/confirm", bearer, "POST", {
			nonce: first.nonce,
		});
		expect(consumed.status).toBe(409);
		expect(consumed.body.reason).toBe("invalid_nonce");

		const second = record(success(await start(proxy.origin), "verify"));
		const wrongHost = await request(
			daemon.origin,
			"/api/org/public-url/confirm",
			{ bearer },
			"POST",
			{ nonce: second.nonce },
			{ "x-forwarded-proto": "https", "x-forwarded-host": "evil.example.ts.net" },
		);
		expect(wrongHost.status).toBe(409);
		expect(record(wrongHost.body).reason).toBe("public_url_mismatch");

		const third = record(success(await start(proxy.origin), "verify"));
		const confirmed = await secureRequest(proxy.origin, "/api/org/public-url/confirm", bearer, "POST", {
			nonce: third.nonce,
		});
		expect(confirmed.status).toBe(200);
		expect(confirmed.body).toEqual({ verified: true, publicUrl: proxy.origin });
		const replay = await secureRequest(proxy.origin, "/api/org/public-url/confirm", bearer, "POST", {
			nonce: third.nonce,
		});
		expect(replay.status).toBe(409);
		expect(replay.body.reason).toBe("invalid_nonce");
		expect(record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl).toBe(
			proxy.origin,
		);

		const forged = await secureRequest(proxy.origin, "/api/auth/whoami");
		expect(forged.status === 401 || forged.body.authenticated === false).toBe(true);

		for (let i = 0; i < 2; i++)
			expect(success(await request(daemon.origin, "/api/org/public-url", { bearer }, "DELETE"), "clear")).toEqual({
				publicUrl: null,
			});
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
	} finally {
		proxy.stop();
		await daemon.dispose();
	}
}, 60_000);

test("a laptop joins over a serve-style HTTPS origin, connects, and is refused after revocation", async () => {
	const daemon = await OrgDaemon.create(trustLoopbackProxies);
	const proxy = await tlsProxy(daemon);
	try {
		const { bearer } = await claimSolo(daemon);
		const started = record(
			success(
				await request(daemon.origin, "/api/org/public-url/verify", { bearer }, "POST", { publicUrl: proxy.origin }),
				"verify",
			),
		);
		expect(
			(await secureRequest(proxy.origin, "/api/org/public-url/confirm", bearer, "POST", { nonce: started.nonce }))
				.status,
		).toBe(200);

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
