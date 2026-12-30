import "../../../../tests/support/connector-safety.js";
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerOrganizationCommands } from "./organization.js";
import { registerOrganizationEmail } from "./organization-email.js";

const presets = [
	{
		id: "resend",
		label: "Resend",
		host: "smtp.resend.com",
		port: 465,
		security: "tls",
		username: "resend",
		passwordLabel: "API key",
	},
	{
		id: "other",
		label: "Other SMTP",
		host: "",
		port: 587,
		security: "starttls",
		username: null,
		passwordLabel: "Password",
	},
];

function fixture(settings: unknown) {
	const calls: { path: string; method: string; body: unknown }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "HEAD") return new Response(null);
			const path = new URL(request.url).pathname;
			const body = request.method === "GET" || request.method === "DELETE" ? null : await request.json();
			calls.push({ path, method: request.method, body });
			if (path === "/api/org/email" && request.method === "GET")
				return Response.json({ configured: settings !== null, presets, settings });
			return Response.json({ ok: true });
		},
	});
	return { calls, server };
}

async function run(
	server: ReturnType<typeof Bun.serve>,
	args: readonly string[],
	prompt?: (message: string) => Promise<string>,
) {
	const output: string[] = [];
	const program = new Command();
	const deps = {
		env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" },
		print: (line: string) => output.push(line),
	};
	registerOrganizationCommands(program, deps);
	registerOrganizationEmail(program, { ...deps, ...(prompt ? { prompt } : {}) });
	await program.parseAsync([...args, "--json"], { from: "user" });
	return output;
}

test("email set fills the Resend preset and prompts for the API key without putting it in argv", async () => {
	const { calls, server } = fixture(null);
	const prompts: string[] = [];
	try {
		await run(server, ["org", "email", "set", "--preset", "resend", "--from", "signet@acme.test"], async (message) => {
			prompts.push(message);
			return "re_prompted_key";
		});
		expect(prompts).toEqual(["API key for resend"]);
		expect(calls.at(-1)).toEqual({
			path: "/api/org/email",
			method: "PUT",
			body: {
				preset: "resend",
				host: "smtp.resend.com",
				port: 465,
				security: "tls",
				username: "resend",
				fromName: "Signet",
				fromAddress: "signet@acme.test",
				replyTo: null,
				password: "re_prompted_key",
			},
		});
	} finally {
		server.stop(true);
	}
});

test("email set keeps the stored password unless asked to change it", async () => {
	const { calls, server } = fixture({
		preset: "resend",
		host: "smtp.resend.com",
		port: 465,
		security: "tls",
		username: "resend",
		passwordSet: true,
		fromName: "Acme",
		fromAddress: "signet@acme.test",
		replyTo: null,
		passwordReset: true,
	});
	try {
		await run(server, ["org", "email", "set", "--from-name", "Acme team", "--password-reset", "off"], async () => {
			throw new Error("must not prompt");
		});
		expect(calls.at(-1)?.body).toEqual({
			preset: "resend",
			host: "smtp.resend.com",
			port: 465,
			security: "tls",
			username: "resend",
			fromName: "Acme team",
			fromAddress: "signet@acme.test",
			replyTo: null,
			passwordReset: false,
		});
	} finally {
		server.stop(true);
	}
});

test("email set asks for the password again when the server changes", async () => {
	const { calls, server } = fixture({
		preset: "resend",
		host: "smtp.resend.com",
		port: 465,
		security: "tls",
		username: "resend",
		passwordSet: true,
		fromName: "Acme",
		fromAddress: "signet@acme.test",
		replyTo: null,
		passwordReset: true,
	});
	try {
		for (const change of [
			["--host", "smtp.elsewhere.test"],
			["--port", "587"],
			["--security", "starttls"],
		]) {
			const prompts: string[] = [];
			await run(server, ["org", "email", "set", ...change], async (message) => {
				prompts.push(message);
				return "re_entered_key";
			});
			expect(prompts).toEqual(["API key for resend"]);
			expect(calls.at(-1)?.body).toMatchObject({ password: "re_entered_key" });
		}
	} finally {
		server.stop(true);
	}
});

test("email set prompts on a username change, refuses without a prompt, and ignores spelling-only host changes", async () => {
	const stored = {
		preset: "other",
		host: "::1",
		port: 2525,
		security: "none",
		username: "mailer",
		passwordSet: true,
		fromName: "Acme",
		fromAddress: "signet@acme.test",
		replyTo: null,
		passwordReset: true,
	};
	const { calls, server } = fixture(stored);
	const errors = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		const prompts: string[] = [];
		await run(server, ["org", "email", "set", "--username", "someone-else"], async (message) => {
			prompts.push(message);
			return "re_entered_password";
		});
		expect(prompts).toEqual(["Password for someone-else"]);
		expect(calls.at(-1)?.body).toMatchObject({ username: "someone-else", password: "re_entered_password" });

		const before = calls.length;
		await run(server, ["org", "email", "set", "--host", "localhost", "--non-interactive"]);
		expect(calls.slice(before).map((call) => call.method)).toEqual(["GET"]);
		expect(JSON.stringify(errors.mock.calls)).toContain("interactive_required");

		for (const host of ["[::1]", "::1"]) {
			await run(server, ["org", "email", "set", "--host", host, "--from-name", "Acme mail"], async () => {
				throw new Error("must not prompt");
			});
			expect(calls.at(-1)?.method).toBe("PUT");
			expect(calls.at(-1)?.body).not.toHaveProperty("password");
		}
	} finally {
		errors.mockRestore();
		server.stop(true);
		process.exitCode = 0;
	}
});

test("email show, test, disable and invites resend call their daemon routes", async () => {
	const { calls, server } = fixture(null);
	try {
		for (const args of [
			["org", "email", "show"],
			["org", "email", "test"],
			["org", "email", "disable"],
			["org", "invites", "resend", "inv_1"],
		])
			await run(server, args);
		expect(calls).toEqual([
			{ path: "/api/org/email", method: "GET", body: null },
			{ path: "/api/org/email/test", method: "POST", body: {} },
			{ path: "/api/org/email", method: "DELETE", body: null },
			{ path: "/api/org/invites/inv_1/resend", method: "POST", body: {} },
		]);
	} finally {
		server.stop(true);
	}
});

test.each<[string, string, number, string]>([
	["with a line feed, as echo writes it", " a secret \n", 64, " a secret "],
	["with CRLF", " a secret \r\n", 64, " a secret "],
	["with a carriage return only", " a secret \r", 64, " a secret "],
	["without a line ending", "\ta secret\t", 64, "\ta secret\t"],
	["with a blank last line", "a secret\n\n", 64, "a secret"],
	["with a byte order mark", "\ufeffa secret\n", 64, "a secret"],
	["of spaces only", "  \n", 64, "  "],
	["at the limit plus CRLF", "12345678\r\n", 8, "12345678"],
	["one byte over the limit", "123456789\n", 8, "stdin_limit"],
	["far over the limit", "x".repeat(4096), 8, "stdin_limit"],
	["empty", "", 8, "stdin_empty"],
	["as a lone line ending", "\r\n", 8, "stdin_empty"],
	["as line endings only", "\n\n", 8, "stdin_empty"],
])("a secret piped %s loses only the line endings at the end", async (_name, input, limit, expected) => {
	const reader = JSON.stringify(join(import.meta.dir, "../lib/stdin-secret.ts"));
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { readSecretFromStdin } = await import(${reader}); process.stdout.write(JSON.stringify(await readSecretFromStdin(${limit}).catch((error) => error.code)));`,
		],
		{ stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" },
	);

	expect(JSON.parse(await new Response(child.stdout).text())).toBe(expected);
});

test("piped email and single sign-on secrets reach the daemon unchanged (#2738)", async () => {
	const { calls, server } = fixture(null);
	const home = await mkdtemp(join(tmpdir(), "signet-stdin-secret-"));
	const send = async (args: readonly string[]) => {
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "../cli.ts"), ...args, "--local", "--json"], {
			env: {
				...process.env,
				HOME: home,
				SIGNET_PATH: join(home, "agents"),
				SIGNET_PORT: String(server.port),
				SIGNET_API_KEY: "fixture",
			},
			stdin: Buffer.from(" piped secret \r\n"),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect({ code, errors }).toMatchObject({ code: 0 });
		return calls.at(-1)?.body;
	};
	try {
		expect(
			await send(["org", "email", "set", "--preset", "resend", "--from", "signet@acme.test", "--password-stdin"]),
		).toMatchObject({ password: " piped secret " });
		expect(
			await send([
				"auth",
				"sso",
				"set",
				"--issuer",
				"https://id.acme.test",
				"--client-id",
				"signet",
				"--client-secret-stdin",
			]),
		).toMatchObject({ clientSecret: " piped secret " });
	} finally {
		server.stop(true);
		await rm(home, { recursive: true, force: true });
	}
}, 60_000);
