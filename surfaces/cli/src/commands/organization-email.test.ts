import "../../../../tests/support/connector-safety.js";
import { expect, spyOn, test } from "bun:test";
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
