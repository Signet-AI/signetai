import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { OrgDaemon, repo } from "./daemon";
import { type Credential, record, request, success, text } from "./http";
import { enableRemote, type RemoteSetupError } from "../../../surfaces/cli/src/commands/remote";
import { convert, personalDaemon, seedPersonalWorkspace, waitConverted } from "./conversion-support";
import { claimSolo, cliEntry, connectProxy, fakeTailscale, tailnetHost, tlsProxy } from "./remote-fixture";

async function hostCli(env: NodeJS.ProcessEnv, args: string[]) {
	const child = Bun.spawn([process.execPath, cliEntry, ...args], {
		cwd: repo,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 60_000,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
}

async function hostEnvironment(daemon: OrgDaemon, extra: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
	const root = join(daemon.root, "host-cli");
	await mkdir(root, { recursive: true });
	const fake = await fakeTailscale(root);
	return {
		...buildHermeticEnvironment({ PATH: `${fake.bin}:${process.env.PATH ?? ""}` }, root),
		SIGNET_PATH: join(root, "untouched-workspace"),
		SIGNET_DAEMON_URL: daemon.origin,
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/no-bus`,
		FAKE_TAILSCALE_STATE: fake.state,
		FAKE_TAILSCALE_LOG: fake.log,
		...extra,
	};
}

async function login(daemon: OrgDaemon, env: NodeJS.ProcessEnv, admin: Credential): Promise<void> {
	const child = Bun.spawn([process.execPath, cliEntry, "login", "--url", daemon.origin, "--device-code", "--json"], {
		cwd: repo,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	let stderr = "";
	let approved = false;
	const approval = (async () => {
		const reader = child.stderr.getReader();
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			stderr += new TextDecoder().decode(chunk.value);
			const code = /Enter code: ([A-Z0-9-]+)/.exec(stderr)?.[1];
			if (code && !approved) {
				approved = true;
				success(
					await request(daemon.origin, "/api/auth/device/approve", admin, "POST", {
						userCode: code,
						decision: "approve",
					}),
					"approve host CLI",
				);
			}
		}
	})();
	const [, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	await approval;
	expect(code, stderr).toBe(0);
}

test("remote enable on a local-mode workspace prints the convert command and changes nothing", async () => {
	const daemon = await OrgDaemon.create(async (host) => {
		const path = join(host.workspace, "agent.yaml");
		await writeFile(path, (await readFile(path, "utf8")).replace("mode: team", "mode: local"));
	});
	try {
		const env = await hostEnvironment(daemon);
		const before = await readFile(join(daemon.workspace, "agent.yaml"), "utf8");
		const result = await hostCli(env, ["remote", "enable"]);
		expect(result.code, result.stderr).toBe(2);
		expect(result.stderr).toContain("signet org convert");
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toBe(before);
		expect(await Bun.file(text(env.FAKE_TAILSCALE_LOG)).exists()).toBe(false);
		expect(record(success(await request(daemon.origin, "/api/auth/whoami"), "whoami")).mode).toBe("local");
	} finally {
		await daemon.dispose();
	}
}, 60_000);

test("remote enable and disable drive tailscale serve idempotently and never touch funnel", async () => {
	const daemon = await OrgDaemon.create();
	const serve = await tlsProxy(daemon);
	const tunnel = await connectProxy(serve.port);
	try {
		const { admin, bearer } = await claimSolo(daemon);
		const env = await hostEnvironment(daemon, {
			NODE_EXTRA_CA_CERTS: serve.cert,
			HTTPS_PROXY: tunnel.url,
			NO_PROXY: "127.0.0.1,localhost",
		});
		const log = text(env.FAKE_TAILSCALE_LOG);
		const state = text(env.FAKE_TAILSCALE_STATE);
		const backend = `http://127.0.0.1:${daemon.port}`;

		const signedOut = await hostCli(env, ["remote", "enable", "--json"]);
		expect(signedOut.code, signedOut.stderr).toBe(3);
		expect(signedOut.stderr).toContain(`signet login --url ${daemon.origin}`);

		await login(daemon, env, admin);
		const enabled = await hostCli(env, ["remote", "enable", "--json"]);
		expect(enabled.code, enabled.stderr).toBe(0);
		expect(JSON.parse(enabled.stdout)).toMatchObject({
			enabled: true,
			publicUrl: `https://${tailnetHost}`,
			exposure: "tailscale-serve",
			serve: "configured",
			joinCommand: `signet setup --join https://${tailnetHost}`,
		});
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toMatch(/trustedProxies:[\s\S]*127\.0\.0\.1/);
		expect(record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl).toBe(
			`https://${tailnetHost}`,
		);

		const invalid = await request(daemon.origin, "/api/org/operator/settings", { bearer }, "PATCH", {
			section: "trustedProxies",
			value: ["not-an-address"],
		});
		expect(invalid.status).toBe(400);
		expect(record(invalid.body).reason).toBe("invalid_trusted_proxies");

		const again = await hostCli(env, ["remote", "enable", "--json"]);
		expect(again.code, again.stderr).toBe(0);
		expect(JSON.parse(again.stdout)).toMatchObject({ serve: "unchanged", publicUrl: `https://${tailnetHost}` });
		const calls = (await readFile(log, "utf8")).trim().split("\n");
		expect(calls.filter((call) => call.startsWith("serve --bg"))).toEqual([`serve --bg --https=443 ${backend}`]);
		expect(calls.some((call) => call.includes("funnel"))).toBe(false);
		expect(serve.requests).toContain("POST /api/org/public-url/confirm");

		const configured = await readFile(state, "utf8");
		await writeFile(
			state,
			JSON.stringify({ ...JSON.parse(configured), AllowFunnel: { [`${tailnetHost}:443`]: true } }),
		);
		const funnel = await hostCli(env, ["remote", "enable"]);
		expect(funnel.code).toBe(1);
		expect(funnel.stderr).toContain("Funnel");
		await writeFile(state, configured);

		const disabled = await hostCli(env, ["remote", "disable", "--json"]);
		expect(disabled.code, disabled.stderr).toBe(0);
		expect(JSON.parse(disabled.stdout)).toEqual({ enabled: false, serve: "removed", publicUrl: null });
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
		const twice = await hostCli(env, ["remote", "disable", "--json"]);
		expect(twice.code, twice.stderr).toBe(0);
		expect(JSON.parse(twice.stdout)).toEqual({ enabled: false, serve: "absent", publicUrl: null });
		const final = (await readFile(log, "utf8")).trim().split("\n");
		expect(final.filter((call) => call === "serve --https=443 off")).toHaveLength(1);
		expect(final.some((call) => call.includes("funnel"))).toBe(false);
	} finally {
		tunnel.stop();
		serve.stop();
		await daemon.dispose();
	}
}, 180_000);

test("remote enable on a personal workspace chains convert, the host sign-in check and enable", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const fake = await fakeTailscale(join(daemon.root, "chain"));
		const env: NodeJS.ProcessEnv = {
			...daemon.env,
			PATH: `${fake.bin}:${daemon.env.PATH ?? ""}`,
			SIGNET_DAEMON_URL: daemon.origin,
			FAKE_TAILSCALE_STATE: fake.state,
			FAKE_TAILSCALE_LOG: fake.log,
		};
		const declined = await enableRemote(
			{ json: true },
			{ env, interactive: true, confirm: async () => false, convert: async () => {}, print: () => {} },
		).catch((error: RemoteSetupError) => error);
		expect(declined).toMatchObject({ exitCode: 2, reason: "local_mode" });
		const unpiped = await enableRemote(
			{ json: true, yes: true },
			{ env, interactive: false, convert: async () => {}, print: () => {} },
		).catch((error: RemoteSetupError) => error);
		expect(unpiped).toMatchObject({ exitCode: 2, reason: "password_required" });
		expect(await Bun.file(fake.log).exists()).toBe(false);

		const steps: string[] = [];
		const failed = await enableRemote(
			{ yes: true, passwordStdin: true },
			{
				env,
				interactive: false,
				confirmAttempts: 1,
				print: (line) => steps.push(line),
				convert: async (options) => {
					expect(options).toMatchObject({ passwordStdin: true, nonInteractive: true });
					const converted = await convert(daemon);
					expect(converted.code, converted.stderr).toBe(0);
					await daemon.restart();
				},
			},
		).catch((error: Error) => error);
		expect(steps).toEqual([
			"Step 1 of 3: turning this Signet into an organization…",
			"Step 2 of 3: checking this machine's sign-in…",
			"Step 3 of 3: enabling remote access…",
		]);
		expect(failed).toBeInstanceOf(Error);
		expect((await readFile(fake.log, "utf8")).trim().split("\n")).toContain(
			`serve --bg --https=443 http://127.0.0.1:${daemon.port}`,
		);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toMatch(/trustedProxies:[\s\S]*127\.0\.0\.1/);
		expect(record(success(await request(daemon.origin, "/api/auth/methods"), "methods")).mode).toBe("team");
		expect((await waitConverted(daemon)).phase).toBe("complete");
	} finally {
		await daemon.dispose();
	}
}, 240_000);
