import { password as passwordPrompt } from "../lib/prompts.js";
import type { Command } from "commander";
import { SignetApiError, SignetError } from "../../../../libs/sdk/src/index.js";
import { cliTransportContext, resolveCliTarget } from "../lib/organization-target.js";
import { createCliNodeTransport } from "../lib/socket-transport.js";
import { readSecretFromStdin } from "../lib/stdin-secret.js";
import { reportCommandError } from "./auth.js";

interface ResetOptions {
	readonly passwordStdin?: boolean;
	readonly json?: boolean;
	readonly nonInteractive?: boolean;
}

export interface PasswordResetDeps {
	readonly print?: (line: string) => void;
	readonly prompt?: (message: string) => Promise<string>;
}

async function newPassword(options: ResetOptions, deps: PasswordResetDeps): Promise<string> {
	if (options.passwordStdin) return readSecretFromStdin(1024);
	if (options.nonInteractive || (!deps.prompt && !process.stdin.isTTY))
		throw new SignetError("Pass --password-stdin in non-interactive mode", "interactive_required");
	const ask = deps.prompt ?? ((message: string) => passwordPrompt({ message, mask: true }));
	const first = await ask("New organization password (12+ characters)");
	const second = await ask("Repeat it");
	if (first !== second) throw new SignetError("Passwords do not match", "password_mismatch");
	return first;
}

export function registerOrganizationPassword(program: Command, deps: PasswordResetDeps = {}): void {
	const org = program.commands.find((command) => command.name() === "org");
	if (!org) throw new Error("org command is not registered");
	org
		.command("password")
		.description("Recover your organization password on this machine")
		.command("reset")
		.description("Reset your password over the private local socket while you are the only user")
		.option("--password-stdin", "Read the new password from stdin")
		.option("--json", "Machine-readable output")
		.option("--non-interactive", "Never prompt")
		.action(async (options: ResetOptions) => {
			const print = deps.print ?? console.log;
			try {
				const secret = await newPassword(options, deps);
				const target = await resolveCliTarget({ local: true });
				const host = createCliNodeTransport(target, cliTransportContext(target), { retries: 0 });
				const result = await host.post<{ userId: string; revokedSessions: number }>("/api/org/password-reset", {
					password: secret,
				});
				if (options.json) print(JSON.stringify(result));
				else
					print(
						`Password reset. Signed out ${result.revokedSessions} session${result.revokedSessions === 1 ? "" : "s"} (browsers, CLI and desktop devices); sign in again with the new password. API keys still work; list or revoke them with \`signet api-key list\`.`,
					);
			} catch (error) {
				const body = error instanceof SignetApiError ? error.body : null;
				const reason = typeof body === "object" && body !== null ? Reflect.get(body, "reason") : undefined;
				reportCommandError(
					error instanceof SignetApiError && typeof reason === "string" && error.status !== 401
						? new SignetError(error.message, reason)
						: error,
					options.json,
				);
			}
		});
}
