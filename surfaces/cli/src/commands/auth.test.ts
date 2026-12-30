import "../../../../tests/support/connector-safety.js";
import { afterEach, expect, test, spyOn } from "bun:test";
import { Command } from "commander";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LoginStore } from "../../../../libs/sdk/src/node.js";
import { registerOrganizationTarget } from "../lib/organization-target.js";
import { registerAuthCommands } from "./auth.js";
import { reserveClosedPort } from "../../../../tests/support/reserve-port";

test("non-interactive login refuses before opening a browser or touching keychain", async () => {
	let calls = 0;
	const program = new Command();
	registerAuthCommands(program, {
		flagUrl: "https://org.example",
		openBrowser: async () => {
			calls++;
		},
		keyring: {
			get: async () => {
				calls++;
				return { state: "unsupported" as const };
			},
			set: async () => {
				calls++;
				return { state: "unsupported" as const };
			},
		},
	});
	process.exitCode = 0;
	try {
		await program.parseAsync(["login", "--non-interactive"], { from: "user" });
		expect(calls).toBe(0);
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = 0;
	}
});

const homes: string[] = [];
afterEach(async () => {
	for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

for (const all of [false, true]) {
	test(`offline logout clears local credentials and reports unconfirmed revocation; all=${all}`, async () => {
		const home = await mkdtemp(join(tmpdir(), "signet-logout-offline-"));
		homes.push(home);
		const url = `http://127.0.0.1:${await reserveClosedPort()}`;
		const env = { HOME: home };
		const keyring = {
			get: async () => ({ state: "unsupported" as const }),
			set: async () => ({ state: "unsupported" as const }),
		};
		const store = new LoginStore(url, { env, keyring });
		await store.save({
			accessToken: "fixture-access",
			refreshToken: "fixture-refresh",
			accessExpiresAt: new Date(Date.now() + 60000).toISOString(),
			refreshExpiresAt: new Date(Date.now() + 120000).toISOString(),
		});
		const output: string[] = [];
		const program = new Command();
		registerAuthCommands(program, { env, keyring, flagUrl: url, print: (value) => output.push(value) });
		process.exitCode = 0;
		try {
			await program.parseAsync(["logout", "--json", ...(all ? ["--all"] : [])], { from: "user" });
			expect(await store.load()).toBeNull();
			expect(JSON.parse(output[0] ?? "null")).toMatchObject({ authenticated: false, revocationConfirmed: false });
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = 0;
		}
	});
}

for (const fixture of [
	{ name: "foreign approval origin", code: "ABCD-EFGH", foreign: true },
	{ name: "lowercase code", code: "abcd-efgh", foreign: false },
	{ name: "terminal controls", code: "ABCD\u001b[31m", foreign: false },
	{ name: "unbounded code", code: "A".repeat(65), foreign: false },
	{ name: "non-string code", code: 42, foreign: false },
]) {
	test(`device flow refuses ${fixture.name} before printing, opening or polling`, async () => {
		const home = await mkdtemp(join(tmpdir(), "signet-device-response-"));
		homes.push(home);
		let polls = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname.endsWith("/start"))
					return Response.json({
						deviceCode: "fixture-device",
						userCode: fixture.code,
						verificationUriComplete: fixture.foreign
							? "https://other.example/approve"
							: new URL("/approve", request.url).href,
						interval: 0,
						expiresIn: 1,
					});
				polls++;
				return Response.json({ reason: "invalid_credential" }, { status: 401 });
			},
		});
		const printed: string[] = [];
		const opened: string[] = [];
		const program = new Command();
		registerAuthCommands(program, {
			env: { HOME: home },
			flagUrl: server.url.origin,
			print: (value) => printed.push(value),
			openBrowser: async (url) => {
				opened.push(url);
			},
		});
		process.exitCode = 0;
		try {
			await program.parseAsync(["login"], { from: "user" });
			expect(opened).toEqual([]);
			expect(printed).toEqual([]);
			expect(polls).toBe(0);
			expect(process.exitCode).toBe(1);
		} finally {
			server.stop(true);
			process.exitCode = 0;
		}
	});
}

test("device login stores credentials and logout revokes before clearing", async () => {
	const home = await mkdtemp(join(tmpdir(), "signet-auth-"));
	homes.push(home);
	const calls: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			calls.push(path);
			if (path.endsWith("/start"))
				return Response.json({
					deviceCode: "private-device-code",
					userCode: "ABCD-EFGH",
					verificationUriComplete: new URL("/approve", request.url).href,
					interval: 0,
					expiresIn: 10,
				});
			if (path.endsWith("/token"))
				return Response.json({
					accessToken: "private-access",
					refreshToken: "private-refresh",
					accessExpiresAt: new Date(Date.now() + 60000).toISOString(),
					refreshExpiresAt: new Date(Date.now() + 120000).toISOString(),
				});
			if (path.endsWith("/logout")) {
				expect(request.headers.get("authorization")).toBe("Bearer private-access");
				return Response.json({ ok: true });
			}
			return Response.json({ error: "unexpected" }, { status: 404 });
		},
	});
	const env = { HOME: home };
	const keyring = {
		get: async () => ({ state: "unsupported" as const }),
		set: async () => ({ state: "unsupported" as const }),
	};
	const output: string[] = [];
	let opened = "";
	const program = new Command();
	registerAuthCommands(program, {
		env,
		keyring,
		configUrl: server.url.origin,
		print: (value) => output.push(value),
		openBrowser: async (url) => {
			if (opened) throw new Error("fixture browser unavailable");
			opened = url;
		},
	});
	try {
		await program.parseAsync(["login"], { from: "user" });
		const store = new LoginStore(server.url.origin, { env, keyring });
		expect((await store.load())?.credential.refreshToken).toBe("private-refresh");
		expect(opened).toBe(`${server.url.origin}/approve`);
		expect(output.join("\n")).toContain("ABCD-EFGH");
		expect(output.join("\n")).not.toContain("private-");
		await writeFile(`${store.path}.state`, JSON.stringify({ state: "dead", reason: "revoked" }), { mode: 0o600 });
		output.length = 0;
		await program.parseAsync(["login", "--json"], { from: "user" });
		expect(output).toHaveLength(1);
		expect(JSON.parse(output[0] ?? "null").authenticated).toBe(true);
		expect((await store.load())?.credential.refreshToken).toBe("private-refresh");
		await program.parseAsync(["logout"], { from: "user" });
		expect(await store.load()).toBeNull();
		expect(calls).toContain("/api/auth/logout");
	} finally {
		server.stop(true);
	}
});

for (const savedSession of [false, true]) {
	for (const all of [false, true]) {
		test(`logout is clean when the session is absent or expired; saved=${savedSession}; all=${all}`, async () => {
			const home = await mkdtemp(join(tmpdir(), "logout-expired-"));
			homes.push(home);
			let requests = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					requests++;
					return Response.json({ reason: "revoked" }, { status: 401 });
				},
			});
			const keyring = {
				get: async () => ({ state: "unsupported" as const }),
				set: async () => ({ state: "unsupported" as const }),
			};
			const env = { HOME: home };
			const store = new LoginStore(server.url.origin, { env, keyring });
			if (savedSession)
				await store.save({
					accessToken: "expired-access",
					refreshToken: "expired-refresh",
					accessExpiresAt: new Date(Date.now() + 60000).toISOString(),
					refreshExpiresAt: new Date(Date.now() + 120000).toISOString(),
				});
			const printed: string[] = [];
			const program = new Command();
			registerAuthCommands(program, {
				env,
				keyring,
				flagUrl: server.url.origin,
				print: (value) => printed.push(value),
			});
			process.exitCode = 0;
			try {
				await program.parseAsync(["logout", "--json", ...(all ? ["--all"] : [])], { from: "user" });
				expect(process.exitCode).toBe(0);
				expect(await store.load()).toBeNull();
				expect(JSON.parse(printed[0] ?? "null")).toMatchObject({ authenticated: false, revocationConfirmed: false });
				expect(requests).toBe(savedSession ? 1 : 0);
			} finally {
				server.stop(true);
				process.exitCode = 0;
			}
		});
	}
}

for (const status of [401, 403]) {
	test(`global JSON auth failures preserve instance, reason and exit status ${status}`, async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json(
					status === 401
						? { reason: "expired", error: "expired" }
						: { reason: "not_owner", required: "Ask a team owner (payments)" },
					{ status },
				),
		});
		const errors: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation((value) => {
			errors.push(String(value));
			return true;
		});
		const program = new Command().option("--json");
		registerOrganizationTarget(program, { env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" } });
		registerAuthCommands(program, {
			print: () => {
				throw new Error("Error output must not use stdout");
			},
		});
		process.exitCode = 0;
		try {
			await program.parseAsync(["--json", "whoami"], { from: "user" });
			const result = JSON.parse(errors.join(""));
			expect(result).toMatchObject({ status, reason: status === 401 ? "expired" : "not_owner" });
			expect(result.error).toBe(
				status === 401 ? "Session expired for `127.0.0.1`. Run `signet login`." : "Ask a team owner (payments)",
			);
			expect(process.exitCode).toBe(status === 401 ? 3 : 4);
		} finally {
			stderr.mockRestore();
			server.stop(true);
			registerOrganizationTarget(new Command());
			process.exitCode = 0;
		}
	});
}

test("non-interactive connector provisioning refuses before keychain access", async () => {
	const home = await mkdtemp(join(tmpdir(), "connector-no-prompt-"));
	homes.push(home);
	const { registerConnectorCommands } = await import("./connector.js");
	let keychainCalls = 0;
	const program = new Command().option("--non-interactive");
	registerConnectorCommands(program, {
		agentsDir: home,
		env: { HOME: home },
		flagUrl: "https://org.example",
		keyring: {
			get: async () => {
				keychainCalls++;
				throw new Error("keychain must not be called");
			},
			set: async () => {
				keychainCalls++;
				return { state: "unsupported" as const };
			},
		},
	});
	process.exitCode = 0;
	try {
		await program.parseAsync(["--non-interactive", "connect", "codex"], { from: "user" });
		expect(keychainCalls).toBe(0);
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = 0;
	}
});

test("non-interactive secret prompts are refused before secret-store access", async () => {
	const { registerSecretCommands } = await import("./secret.js");
	let calls = 0;
	const program = new Command().option("--non-interactive");
	registerSecretCommands(program, {
		requireDaemon: async () => {
			calls++;
			throw new Error("unexpected secret-store access");
		},
		secretApiCall: async () => {
			throw new Error("unexpected secret write");
		},
	});
	await expect(
		program.parseAsync(["--non-interactive", "secret", "put", "FIXTURE"], { from: "user" }),
	).rejects.toMatchObject({ code: "interactive_required" });
	expect(calls).toBe(0);
});

test("device approval, profile and password commands call the dashboard's daemon routes", async () => {
	const calls: { path: string; method: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const text = await request.text();
			calls.push({ path: new URL(request.url).pathname, method: request.method, body: text ? JSON.parse(text) : null });
			return Response.json({ ok: true });
		},
	});
	const output: string[] = [];
	const errors = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		for (const args of [
			["auth", "approve", "ABCD-EFGH"],
			["auth", "approve", "WXYZ-1234", "--deny"],
			["auth", "profile"],
			["auth", "profile", "--display-name", "Nicholai Vogel"],
			["auth", "password", "--non-interactive"],
		]) {
			const program = new Command();
			program.exitOverride();
			registerAuthCommands(program, {
				env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
				print: (value) => output.push(value),
			});
			await program.parseAsync([...args, "--json"], { from: "user" }).catch(() => undefined);
		}
		expect(calls).toEqual([
			{ path: "/api/auth/device/approve", method: "POST", body: { userCode: "ABCD-EFGH", decision: "approve" } },
			{ path: "/api/auth/device/approve", method: "POST", body: { userCode: "WXYZ-1234", decision: "deny" } },
			{ path: "/api/auth/profile", method: "GET", body: null },
			{ path: "/api/auth/profile", method: "PATCH", body: { displayName: "Nicholai Vogel" } },
		]);
		expect(JSON.stringify(errors.mock.calls)).toContain("interactive_required");
	} finally {
		errors.mockRestore();
		server.stop(true);
		process.exitCode = 0;
	}
});

const ssoProfile = (status: string, account: { canUnlink?: boolean; passwordSet?: boolean } = {}) => ({
	identityProvider: { issuer: "https://idp.example" },
	passwordSet: account.passwordSet ?? true,
	singleSignOn: { status, canUnlink: account.canUnlink ?? false },
});
const ssoLinkCases: readonly { name: string; profiles: readonly unknown[]; says?: string; late?: number }[] = [
	{
		name: "waits until the browser linked the identity",
		profiles: [ssoProfile("unlinked"), ssoProfile("unlinked"), ssoProfile("linked")],
	},
	{ name: "reports an identity that is already linked", profiles: [ssoProfile("linked")] },
	{
		name: "accepts a link that the last read sees after the deadline",
		profiles: [ssoProfile("unlinked"), ssoProfile("unlinked"), ssoProfile("linked")],
		late: 3,
	},
	{
		name: "says after ten minutes that Signet saw no link",
		profiles: [ssoProfile("unlinked")],
		late: 3,
		says: "Signet saw no link within ten minutes. If the browser showed a problem, solve it there and run",
	},
	{
		name: "sends a person with an earlier provider to unlink first",
		profiles: [ssoProfile("other_provider", { canUnlink: true })],
		says: "Run `signet auth sso unlink` first",
	},
	{
		name: "names both settings that block the unlink",
		profiles: [ssoProfile("other_provider")],
		says: "Ask an administrator to turn password sign-in on and Require single sign-on off",
	},
	{
		name: "tells a person without a password how to join again",
		profiles: [ssoProfile("other_provider", { passwordSet: false })],
		says: "clear this account's email address and send you a new invitation",
	},
	{
		name: "stops when the organization has no provider",
		profiles: [ssoProfile("unavailable")],
		says: "has no single sign-on provider",
	},
	{
		name: "says that an older server cannot do it",
		profiles: [{ identityProvider: null }],
		says: "This Signet server is too old",
	},
];
for (const { name, profiles, says, late } of ssoLinkCases)
	test(`auth sso link ${name}`, async () => {
		const calls: string[] = [];
		let reads = 0;
		const realNow = Date.now;
		const clock = spyOn(Date, "now").mockImplementation(
			() => realNow() + (late !== undefined && reads >= late ? 600_001 : 0),
		);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const { pathname } = new URL(request.url);
				calls.push(`${request.method} ${pathname}`);
				if (pathname === "/api/auth/handoff")
					return Response.json({ code: "one-time", expiresAt: new Date(realNow() + 60_000).toISOString() });
				return Response.json(profiles[Math.min(reads++, profiles.length - 1)]);
			},
		});
		const output: string[] = [];
		const opened: string[] = [];
		const errors = spyOn(process.stderr, "write").mockImplementation(() => true);
		const program = new Command();
		registerAuthCommands(program, {
			env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture-bearer" },
			print: (value) => output.push(value),
			openBrowser: async (url) => opened.push(url),
			pollMs: 1,
		});
		process.exitCode = 0;
		try {
			await program.parseAsync(["auth", "sso", "link", "--json"], { from: "user" });
			const shown = errors.mock.calls.map(([line]) => String(line)).join("");
			expect(process.exitCode, shown).toBe(says ? 1 : 0);
			expect(output.map((line) => JSON.parse(line))).toEqual(
				says ? [] : [{ linked: true, issuer: "https://idp.example" }],
			);
			if (says) expect(shown).toContain(says);
			if (says?.includes("new invitation")) expect(shown).not.toContain("sso unlink");
			const address = `${server.url.origin}/#signet-handoff=one-time&view=settings/profile`;
			const waits = JSON.stringify(profiles[0]) === JSON.stringify(ssoProfile("unlinked"));
			expect(opened).toEqual(waits ? [address] : []);
			expect(calls.filter((call) => call === "POST /api/auth/handoff")).toHaveLength(opened.length);
			if (waits) expect(shown).toContain(`${address}\nThe address works once, for one minute. Choose Continue, then`);
			expect(shown).not.toContain("fixture-bearer");
		} finally {
			clock.mockRestore();
			errors.mockRestore();
			server.stop(true);
			process.exitCode = 0;
		}
	});

const longestPassword = ` ${"\u20ac".repeat(1022)} `;
test.each([
	["without a line ending", " a password ", { lines: [" a password "], one: " a password " }],
	["with a trailing blank line", "a password\n\n", { lines: ["a password"], one: "a password" }],
	["with CRLF and a byte order mark", "\ufeffa password\r\n\r\n", { lines: ["a password"], one: "a password" }],
	[
		"twice at the longest size",
		`${longestPassword}\r\n${longestPassword}\r\n`,
		{ lines: [longestPassword, longestPassword] },
	],
	["twice", "old password\nnew password\n", { lines: ["old password", "new password"], one: "stdin_lines" }],
	["empty", "\r\n\n", { lines: "stdin_empty", one: "stdin_empty" }],
])("a password piped %s is read exactly", async (_name, input, expected) => {
	const read = async (call: string) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const reader = await import(${JSON.stringify(join(import.meta.dir, "../lib/stdin-secret.ts"))}); process.stdout.write(JSON.stringify(await reader.${call}.catch((error) => error.code)));`,
			],
			{ stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" },
		);
		return JSON.parse(await new Response(child.stdout).text());
	};
	expect(await read("readPasswordLines(2)")).toEqual(expected.lines);
	if ("one" in expected) expect(await read("readPasswordFromStdin()")).toBe(expected.one);
});

test("auth sso unlink sends the password from stdin and link refuses without a browser", async () => {
	const cli = join(import.meta.dir, "../cli.ts");
	const bodies: unknown[] = [];
	let outdated = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/api/auth/profile")
				return Response.json(outdated ? { identityProvider: null } : ssoProfile("linked", { canUnlink: true }));
			if (pathname !== "/api/auth/identity/unlink") return Response.json({});
			const body = await request.json();
			bodies.push(body);
			return body.password === "right password"
				? Response.json({ singleSignOn: { status: "unlinked", canUnlink: false } })
				: Response.json(
						{ error: "The password is wrong", reason: "wrong_password", required: "The password is wrong" },
						{ status: 403 },
					);
		},
	});
	const home = await mkdtemp(join(tmpdir(), "signet-sso-unlink-"));
	homes.push(home);
	const run = async (args: string[], stdin: string) => {
		const child = Bun.spawn([process.execPath, cli, ...args], {
			env: { PATH: process.env.PATH, HOME: home, SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
			stdin: Buffer.from(stdin),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		return { code: await child.exited, stdout, stderr };
	};
	try {
		const wrong = await run(["auth", "sso", "unlink", "--password-stdin"], "wrong password\n");
		expect(wrong).toMatchObject({ code: 4, stderr: "The password is wrong\n" });
		const right = await run(["auth", "sso", "unlink", "--password-stdin"], "right password\n");
		expect(right, right.stderr).toMatchObject({ code: 0 });
		expect(right.stdout).toContain("Unlinked");
		expect(bodies).toEqual([{ password: "wrong password" }, { password: "right password" }]);
		const longest = ` ${"\u20ac".repeat(1022)} `;
		await run(["auth", "sso", "unlink", "--password-stdin"], `${longest}\r\n`);
		expect(bodies.splice(2)).toEqual([{ password: longest }]);
		outdated = true;
		const old = await run(["auth", "sso", "unlink", "--password-stdin"], "right password\n");
		expect(old.code).toBe(1);
		expect(old.stderr).toContain("This Signet server is too old");
		expect(bodies).toHaveLength(2);
		const link = await run(["--non-interactive", "auth", "sso", "link", "--json"], "");
		expect(link.code).toBe(1);
		expect(link.stderr).toContain("interactive_required");
	} finally {
		server.stop(true);
	}
}, 60_000);
