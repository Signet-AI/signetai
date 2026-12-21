import { password as passwordPrompt } from "../lib/prompts.js";
import { Command } from "commander";
import { SignetError } from "../../../../libs/sdk/src/index.js";
import type { NodeTransport } from "../../../../libs/sdk/src/node.js";
import { cliTransport } from "../lib/organization-target.js";
import { readSecretFromStdin } from "../lib/stdin-secret.js";
import { authTransport, reportCommandError, type AuthCommandDeps } from "./auth.js";

interface EmailOptions {
	readonly url?: string;
	readonly json?: boolean;
	readonly preset?: string;
	readonly host?: string;
	readonly port?: string;
	readonly security?: string;
	readonly username?: string | false;
	readonly from?: string;
	readonly fromName?: string;
	readonly replyTo?: string;
	readonly passwordStdin?: boolean;
	readonly changePassword?: boolean;
	readonly passwordReset?: string;
	readonly nonInteractive?: boolean;
}

interface Preset {
	readonly id: string;
	readonly label: string;
	readonly host: string;
	readonly port: number;
	readonly security: string;
	readonly username: string | null;
	readonly passwordLabel: string;
}

interface EmailStatus {
	readonly configured: boolean;
	readonly presets: readonly Preset[];
	readonly settings: {
		readonly preset: string;
		readonly host: string;
		readonly port: number;
		readonly security: string;
		readonly username: string | null;
		readonly passwordSet: boolean;
		readonly fromName: string;
		readonly fromAddress: string;
		readonly replyTo: string | null;
		readonly passwordReset: boolean;
	} | null;
}

export interface EmailCommandDeps extends AuthCommandDeps {
	readonly prompt?: (message: string) => Promise<string>;
}

function onOff(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === "on") return true;
	if (value === "off") return false;
	throw new SignetError("--password-reset must be on or off", "invalid_request");
}

function port(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535)
		throw new SignetError("--port must be a whole number from 1 to 65535", "invalid_request");
	return parsed;
}

function bareHost(host: string): string {
	const lower = host.trim().toLowerCase();
	return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

export function serverChanged(current: EmailStatus["settings"], body: Record<string, unknown>): boolean {
	if (!current) return true;
	return (
		bareHost(String(body.host)) !== bareHost(current.host) ||
		body.port !== current.port ||
		body.security !== current.security ||
		(body.username ?? null) !== current.username
	);
}

async function secretFor(
	opts: EmailOptions,
	current: EmailStatus["settings"],
	prepared: ReturnType<typeof emailSettingsBody>,
	deps: EmailCommandDeps,
): Promise<string | undefined> {
	const { preset, username } = prepared;
	if (!username) return undefined;
	if (opts.passwordStdin) return readSecretFromStdin(4096);
	const needed = opts.changePassword || !current?.passwordSet || serverChanged(current, prepared.body);
	if (!needed) return undefined;
	if (opts.nonInteractive || (!deps.prompt && !process.stdin.isTTY))
		throw new SignetError(
			`Pass the ${preset.passwordLabel.toLowerCase()} with --password-stdin in non-interactive mode`,
			"interactive_required",
		);
	const ask = deps.prompt ?? ((message: string) => passwordPrompt({ message, mask: true }));
	const value = await ask(`${preset.passwordLabel} for ${username}`);
	if (!value) throw new SignetError(`${preset.passwordLabel} is required`, "invalid_request");
	return value;
}

export function emailSettingsBody(
	opts: EmailOptions,
	status: EmailStatus,
): { readonly body: Record<string, unknown>; readonly preset: Preset; readonly username: string | null } {
	const current = status.settings;
	const presetId = opts.preset ?? current?.preset;
	if (!presetId)
		throw new SignetError(
			`Choose a provider with --preset (${status.presets.map((preset) => preset.id).join(", ")})`,
			"invalid_request",
		);
	const preset = status.presets.find((entry) => entry.id === presetId);
	if (!preset) throw new SignetError(`Unknown preset ${presetId}`, "invalid_request");
	const switching = current?.preset !== preset.id;
	const host = opts.host ?? (switching ? preset.host : current?.host) ?? "";
	if (!host) throw new SignetError("Pass --host for this provider", "invalid_request");
	const username =
		opts.username === false ? null : (opts.username ?? (switching ? preset.username : current?.username) ?? null);
	const fromAddress = opts.from ?? current?.fromAddress;
	if (!fromAddress) throw new SignetError("Pass --from with the address email is sent from", "invalid_request");
	return {
		preset,
		username,
		body: {
			preset: preset.id,
			host,
			port: port(opts.port) ?? (switching ? preset.port : current?.port) ?? preset.port,
			security: opts.security ?? (switching ? preset.security : current?.security) ?? preset.security,
			username,
			fromName: opts.fromName ?? current?.fromName ?? "Signet",
			fromAddress,
			replyTo: opts.replyTo ?? current?.replyTo ?? null,
			...(onOff(opts.passwordReset) === undefined ? {} : { passwordReset: onOff(opts.passwordReset) }),
		},
	};
}

export function registerOrganizationEmail(program: Command, deps: EmailCommandDeps = {}): void {
	const org = program.commands.find((command) => command.name() === "org");
	if (!org) throw new Error("org command is not registered");
	const print = deps.print ?? console.log;
	const standard = (command: Command) =>
		command.option("--url <url>", "Instance URL").option("--json", "Machine-readable output");
	const run =
		(work: (transport: NodeTransport, opts: EmailOptions) => Promise<unknown>) =>
		async (...args: unknown[]) => {
			const command = args.at(-1);
			if (!(command instanceof Command)) throw new Error("Missing command context");
			const opts = command.optsWithGlobals<EmailOptions>();
			try {
				const transport = cliTransport() ?? (await authTransport(opts, deps));
				const result = await work(transport, opts);
				print(JSON.stringify(result, null, opts.json ? undefined : 2));
			} catch (error) {
				reportCommandError(error, opts.json);
			}
		};
	const email = org.command("email").description("Send invitations and password reset links by email");
	standard(email.command("show").description("Show the email setup; the password is never shown")).action(
		run((transport) => transport.get("/api/org/email")),
	);
	standard(email.command("set").description("Set up SMTP from a provider preset"))
		.option("--preset <id>", "resend, postmark, ses, mailgun, google, fastmail or other")
		.option("--host <host>", "SMTP host (the preset fills it in)")
		.option("--port <port>", "SMTP port (the preset fills it in)")
		.option("--security <mode>", "tls, starttls, or none (none only to a server on this machine)")
		.option("--username <name>", "SMTP username (Resend uses resend)")
		.option("--no-username", "Send without signing in to the SMTP server")
		.option("--from <address>", "Address email is sent from")
		.option("--from-name <name>", "Sender name")
		.option("--reply-to <address>", "Reply-to address")
		.option("--password-stdin", "Read the password or API key from stdin")
		.option("--change-password", "Prompt for a new password or API key")
		.option("--password-reset <on|off>", "Let people reset a forgotten password by email")
		.option("--non-interactive", "Never prompt")
		.action(
			run(async (transport, opts) => {
				const status = await transport.get<EmailStatus>("/api/org/email");
				const prepared = emailSettingsBody(opts, status);
				const password = await secretFor(opts, status.settings, prepared, deps);
				return transport.request("PUT", "/api/org/email", {
					body: { ...prepared.body, ...(password ? { password } : {}) },
				});
			}),
		);
	standard(email.command("test").description("Send a test email to your own address")).action(
		run((transport) => transport.post("/api/org/email/test", {})),
	);
	standard(
		email.command("disable").description("Stop sending email, cancel queued messages and remove the stored password"),
	).action(run((transport) => transport.request("DELETE", "/api/org/email")));
}
