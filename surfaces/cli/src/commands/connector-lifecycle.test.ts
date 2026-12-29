import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home = "";
let workspace = "";
let bin = "";
let server: ReturnType<typeof Bun.serve>;
let requests = 0;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "connector-cli-"));
	workspace = join(home, "work", "agents");
	bin = join(home, "bin");
	for (const dir of [join(workspace, "skills"), bin, join(home, ".claude"), join(home, ".openclaw"), join(home, "tmp")])
		mkdirSync(dir, { recursive: true });
	for (const name of ["agent.yaml", "AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"])
		writeFileSync(join(workspace, name), name === "agent.yaml" ? "name: test\n" : `# ${name}\n`);
	for (const name of ["npm", "bun", "pnpm", "yarn"]) {
		writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n");
		chmodSync(join(bin, name), 0o755);
	}
	requests = 0;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			if (new URL(request.url).pathname.startsWith("/api/")) requests++;
			return Response.json({ mode: "local" });
		},
	});
});

afterEach(() => {
	server.stop(true);
	rmSync(home, { recursive: true, force: true });
});

async function signet(...args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const script = `import { Command } from "commander"; import { registerConnectorCommands } from ${JSON.stringify(new URL("./connector.ts", import.meta.url).pathname)}; const p = new Command(); registerConnectorCommands(p, { agentsDir: ${JSON.stringify(join(home, ".agents"))}, version: "0.0.1" }); await p.parseAsync(${JSON.stringify([...args, "--url", server.url.origin, "--json"])}, { from: "user" });`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: new URL("../../", import.meta.url).pathname,
		env: {
			PATH: `${bin}:/usr/bin:/bin`,
			HOME: home,
			TMPDIR: join(home, "tmp"),
			SIGNET_HOOK_COMMAND: "/opt/signet/bin/signet",
			SIGNET_DAEMON_URL: server.url.origin,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

function connections(): unknown {
	return JSON.parse(readFileSync(join(home, ".config", "signet", "connectors.json"), "utf-8"));
}

function report(stdout: string): unknown {
	return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
}

test.skipIf(process.platform === "win32").each(["connect", "disconnect"])(
	"%s kimi names both homes before it asks the daemon anything",
	async (verb) => {
		const homes = [join(home, ".kimi-code"), join(home, ".kimi")];
		for (const dir of homes) mkdirSync(dir);

		const result = await signet(verb, "kimi", "--path", workspace);

		expect(result.code).not.toBe(0);
		for (const dir of homes) expect(result.stdout + result.stderr).toContain(dir);
		expect(requests).toBe(0);
		for (const dir of homes) expect(readdirSync(dir)).toEqual([]);
	},
);

const legacyOpenClaw = `${JSON.stringify({ hooks: { internal: { entries: { "signet-memory": { enabled: true } } } } })}\n`;

test.skipIf(process.platform === "win32")(
	"disconnect claude-code finishes when settings.json already existed",
	async () => {
		const settings = join(home, ".claude", "settings.json");
		writeFileSync(settings, '{"model":"opus"}\n');
		const connected = await signet("connect", "claude-code", "--path", workspace);
		expect(connected.code, connected.stderr).toBe(0);
		expect(connections()).toHaveProperty("claude-code");

		const result = await signet("disconnect", "claude-code", "--path", workspace);

		expect(result.stderr).toBe("");
		expect(result.code).toBe(0);
		expect(report(result.stdout)).toMatchObject({ harness: "claude-code", disconnected: true });
		expect(connections()).toEqual({});
		expect(JSON.parse(readFileSync(settings, "utf-8"))).toEqual({ model: "opus" });
	},
);

test.skipIf(process.platform === "win32")(
	"disconnect openclaw removes its hook files from the given workspace",
	async () => {
		writeFileSync(join(home, ".openclaw", "openclaw.json"), legacyOpenClaw);
		const connected = await signet("connect", "openclaw", "--path", workspace);
		expect(connected.code, connected.stderr).toBe(0);
		const hooks = join(workspace, "hooks", "agent-memory");
		expect(existsSync(join(hooks, "HOOK.md"))).toBe(true);

		const result = await signet("disconnect", "openclaw", "--path", workspace);

		expect(result.code, result.stderr).toBe(0);
		expect(existsSync(hooks)).toBe(false);
	},
);

test.skipIf(process.platform === "win32")(
	"connect openclaw fails when its plugin package cannot be installed",
	async () => {
		const config = join(home, ".openclaw", "openclaw.json");
		writeFileSync(config, "{}\n");
		const result = await signet("connect", "openclaw", "--path", workspace);
		expect(result.code).not.toBe(0);
		expect(readFileSync(config, "utf-8")).toBe("{}\n");
	},
);

test.skipIf(process.platform === "win32")(
	"connect openclaw leaves the config alone when no backup can be saved",
	async () => {
		const config = join(home, ".openclaw", "openclaw.json");
		writeFileSync(config, legacyOpenClaw);
		mkdirSync(`${config}.signet-backup`);
		mkdirSync(join(home, ".config", "signet"), { recursive: true, mode: 0o700 });
		writeFileSync(join(home, ".config", "signet", "connector-installs"), "not a directory");
		const result = await signet("connect", "openclaw", "--path", workspace);
		expect(readFileSync(config, "utf-8")).toBe(legacyOpenClaw);
		expect(result.code).not.toBe(0);
	},
);

test.skipIf(process.platform === "win32")("connect reports the file it left alone", async () => {
	const own = join(home, ".gemini", "GEMINI.md");
	mkdirSync(join(home, ".gemini"));
	writeFileSync(own, "mine\n");

	const result = await signet("connect", "gemini", "--path", workspace);

	expect(result.code, result.stderr).toBe(0);
	expect(report(result.stdout)).toMatchObject({ harness: "gemini", warnings: [expect.stringContaining(own)] });
	expect(readFileSync(own, "utf-8")).toBe("mine\n");
});

test.skipIf(process.platform === "win32")("disconnect refuses another workspace's install", async () => {
	const settings = join(home, ".claude", "settings.json");
	expect((await signet("connect", "claude-code", "--path", workspace)).code).toBe(0);
	const before = [readFileSync(settings, "utf-8"), connections()];

	const result = await signet("disconnect", "claude-code");

	expect(result.code).not.toBe(0);
	expect(result.stdout + result.stderr).toContain(workspace);
	expect([readFileSync(settings, "utf-8"), connections()]).toEqual(before);
});

test.skipIf(process.platform === "win32")("disconnect lists the files it left in place", async () => {
	expect((await signet("connect", "claude-code", "--path", workspace)).code).toBe(0);
	const state = join(home, ".claude.json");
	writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf-8")), numStartups: 2 }));

	const result = await signet("disconnect", "claude-code", "--path", workspace);

	expect(report(result.stdout)).toMatchObject({ disconnected: true, kept: [state] });
	expect(JSON.parse(readFileSync(state, "utf-8"))).toEqual({ numStartups: 2 });
});

test.skipIf(process.platform === "win32").each(["connect", "disconnect"])(
	"a damaged backup stops %s, and moving the record away lets it finish",
	async (command) => {
		const settings = join(home, ".claude", "settings.json");
		writeFileSync(settings, '{"model":"opus"}\n');
		expect((await signet("connect", "claude-code", "--path", workspace)).code).toBe(0);
		const connected = readFileSync(settings, "utf-8");
		const installs = join(home, ".config", "signet", "connector-installs");
		const [record = ""] = readdirSync(installs);
		const [backup = ""] = readdirSync(join(installs, record, "backups"));
		writeFileSync(join(installs, record, "backups", backup), "damaged");

		const refused = await signet(command, "claude-code", "--path", workspace);

		expect(refused.code).not.toBe(0);
		const output = refused.stdout + refused.stderr;
		expect(output).toContain(join(installs, record, "backups", backup));
		expect(output).toContain(`Move ${join(installs, record)} away`);
		expect(readFileSync(settings, "utf-8")).toBe(connected);

		renameSync(join(installs, record), join(home, "moved"));
		const finished = await signet(command, "claude-code", "--path", workspace);
		expect(finished.code, finished.stderr).toBe(0);
		if (command === "connect") expect((await signet("disconnect", "claude-code", "--path", workspace)).code).toBe(0);
		expect(JSON.parse(readFileSync(settings, "utf-8"))).toEqual({ model: "opus" });
	},
);

test.skipIf(process.platform === "win32")(
	"organization onboarding asks for this version's OpenClaw plugin",
	async () => {
		const config = join(home, ".openclaw", "openclaw.json");
		const log = join(home, "requested");
		writeFileSync(config, "{}\n");
		for (const name of ["npm", "bun", "pnpm", "yarn"])
			writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> '${log}'\nexit 1\n`);
		const script = `import { onboardOrganizationHarnesses } from ${JSON.stringify(new URL("../features/organization-onboarding.ts", import.meta.url).pathname)};
		await onboardOrganizationHarnesses(
			{ transport: { get: async () => ({ mode: "team", agents: {} }) }, target: { url: process.env.SIGNET_DAEMON_URL, origin: process.env.SIGNET_DAEMON_URL }, options: {}, json: false },
			{ agentsDir: ${JSON.stringify(workspace)}, version: "1.2.3", interactive: true, print() {}, confirm: async (question) => question.includes("openclaw") },
		);`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: new URL("../../", import.meta.url).pathname,
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				HOME: home,
				TMPDIR: join(home, "tmp"),
				SIGNET_DAEMON_URL: server.url.origin,
			},
			stderr: "pipe",
		});
		const stderr = await new Response(child.stderr).text();
		await child.exited;
		expect(existsSync(log) ? readFileSync(log, "utf-8") : stderr).toContain("signet-memory-openclaw@1.2.3");
	},
);
