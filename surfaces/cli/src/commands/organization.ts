import { readFile } from "node:fs/promises";
import { EVERYONE_GROUP_ID } from "@signet/core";
import { attributeResults, printResultAttribution, resultField } from "../lib/result-attribution.js";
import { SignetError, SignetNetworkError, SignetTimeoutError } from "../../../../libs/sdk/src/index.js";
import { Command } from "commander";
import type { DaemonStreamResult } from "../lib/daemon.js";
import type { NodeTransport } from "../../../../libs/sdk/src/node.js";
import { cliTransport } from "../lib/organization-target.js";
import { authTransport, reportCommandError, type AuthCommandDeps } from "./auth.js";

interface Options {
	url?: string;
	json?: boolean;
	wait?: boolean;
	confirm?: boolean;
	mode?: string;
	transferTo?: string;
	email?: string;
	role?: string;
	team?: string[] | string;
	actor?: string;
	action?: string;
	since?: string;
	as?: string;
	agent?: string;
	audience?: string[];
	newTeam?: string;
	personal?: boolean;
	everyone?: boolean;
	description?: string;
	export?: boolean;
	user?: string;
	kind?: string;
	limit?: string;
	cursor?: string;
	revision?: string;
	plan?: string;
	name?: string;
	auditRetentionDays?: string;
	sessionTtl?: string;
	connectorKeyTtl?: string;
	passwordLogin?: string;
	requireSso?: string;
}
function flag(value: string | undefined, name: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === "on") return true;
	if (value === "off") return false;
	throw new SignetError(`${name} must be on or off`, "invalid_request");
}
function whole(value: string | undefined, name: string): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed)) throw new SignetError(`${name} must be a whole number`, "invalid_request");
	return parsed;
}
export async function waitForOrganizationJob(
	transport: NodeTransport,
	jobId: string,
	timeoutMs = 300_000,
): Promise<unknown> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const job = await transport
			.get<{ status: string; error?: string }>(`/api/org/jobs/${encodeURIComponent(jobId)}`, {
				timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())),
			})
			.catch((error: unknown) => {
				if (error instanceof SignetNetworkError || error instanceof SignetTimeoutError) return null;
				throw error;
			});
		if (!job) {
			await new Promise<void>((resolve) => setTimeout(resolve, 250));
			continue;
		}
		if (job.status === "complete") return job;
		if (job.status === "failed" || job.status === "cancelled" || job.status === "incomplete")
			throw new SignetError(
				`Job ${jobId} ${job.status}: ${job.error ?? "operation did not complete"}`,
				`job_${job.status}`,
			);
		await new Promise<void>((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`Timed out waiting for ${jobId}; the job may still be running. Check signet org jobs ${jobId}.`);
}
export type AuditStream = (path: string, opts?: RequestInit & { timeout?: number }) => Promise<DaemonStreamResult>;
export interface OrganizationCommandDeps extends AuthCommandDeps {
	readonly fetchStream?: AuditStream;
	readonly write?: (chunk: string) => void;
}
export async function exportAudit(
	fetchStream: AuditStream,
	query: URLSearchParams,
	write: (chunk: string) => void,
): Promise<number> {
	const response = await fetchStream(`/api/org/audit/export${query.size ? `?${query}` : ""}`, { timeout: 120_000 });
	if (!response.ok)
		throw new SignetError(
			`Audit export failed${response.status ? ` (HTTP ${response.status})` : ""}: ${response.error ?? response.reason}`,
			"audit_export_failed",
		);
	const body = response.response.body;
	if (!body) throw new SignetError("Audit export returned no body", "audit_export_failed");
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		bytes += chunk.value.byteLength;
		write(decoder.decode(chunk.value, { stream: true }));
	}
	write(decoder.decode());
	return bytes;
}
export function registerOrganizationCommands(program: Command, deps: OrganizationCommandDeps = {}): void {
	const print = deps.print ?? console.log;
	const standard = (command: Command) =>
		command.option("--url <url>", "Instance URL").option("--json", "Machine-readable output");
	const run =
		(work: (transport: NodeTransport, opts: Options, args: readonly string[]) => Promise<unknown>) =>
		async (...args: unknown[]) => {
			const command = args.at(-1);
			if (!(command instanceof Command)) throw new Error("Missing command context");
			const opts = command.optsWithGlobals<Options>();
			try {
				const transport = cliTransport() ?? (await authTransport(opts, deps));
				const result = await work(
					transport,
					opts,
					args.flat().filter((arg): arg is string => typeof arg === "string"),
				);
				if (command.name() === "audit" && !opts.json && typeof result === "object" && result !== null) {
					const entries: unknown = Reflect.get(result, "events");
					if (Array.isArray(entries)) {
						for (const row of await attributeResults(
							entries.filter((item: unknown): item is object => typeof item === "object" && item !== null),
							(body) => transport.post("/api/result-attribution", body),
						)) {
							print(`${resultField(row, "at", "created_at", "createdAt") ?? ""} ${resultField(row, "action") ?? ""}`);
							printResultAttribution(row, print);
						}
						return;
					}
				}
				if (result !== undefined) print(JSON.stringify(result, null, opts.json ? undefined : 2));
			} catch (error) {
				reportCommandError(error, opts.json);
			}
		};
	const org = program.command("org").description("Organization administration");
	const remoteFeatures = org
		.command("remote-features")
		.description("List host feature policy; change it on the server");
	for (const action of ["list", "allow", "deny"] as const) {
		const command = standard(remoteFeatures.command(action === "list" ? action : `${action} <feature>`));
		command.action(
			run((transport, _opts, args) => {
				const path = `/api/org/remote-features${action === "list" ? "" : `/${encodeURIComponent(args[0] ?? "")}`}`;
				return action === "list" ? transport.get(path) : transport.post(path, { allow: action === "allow" });
			}),
		);
	}
	const users = org.command("users").description("Manage organization users");
	const encoded = (args: readonly string[], index = 0) => encodeURIComponent(args[index] ?? "");
	standard(users.command("list")).action(run((transport) => transport.get("/api/org/users")));
	standard(users.command("invite"))
		.option("--email <email>", "Invite email")
		.option("--role <role>", "Organization role", "member")
		.option("--team <ids...>", "Team IDs")
		.action(
			run((transport, opts) =>
				transport.post("/api/org/invites", {
					email: opts.email,
					role: opts.role,
					groupIds: Array.isArray(opts.team) ? opts.team : opts.team ? [opts.team] : [],
				}),
			),
		);
	standard(users.command("invites").description("List invitations")).action(
		run((transport) => transport.get("/api/org/invites")),
	);
	standard(users.command("uninvite <invite>").description("Revoke an invitation")).action(
		run((transport, _opts, args) => transport.request("DELETE", `/api/org/invites/${encoded(args)}`)),
	);
	standard(users.command("role <user> <role>")).action(
		run((transport, _opts, args) =>
			transport.request("PATCH", `/api/org/users/${encoded(args)}`, { body: { role: args[1] } }),
		),
	);
	standard(users.command("reactivate <user>")).action(
		run((transport, _opts, args) => transport.post(`/api/org/users/${encoded(args)}/reactivate`, {})),
	);
	const teams = org.command("teams").description("Manage teams");
	standard(teams.command("list")).action(run((transport) => transport.get("/api/org/groups")));
	standard(teams.command("create <name>"))
		.option("--description <text>", "What the team is for")
		.action(
			run((transport, opts, args) =>
				transport.post("/api/org/groups", {
					name: args[0],
					...(opts.description ? { description: opts.description } : {}),
				}),
			),
		);
	standard(teams.command("show <team>")).action(
		run((transport, _opts, args) => transport.get(`/api/org/groups/${encoded(args)}`)),
	);
	standard(teams.command("delete <team>")).action(
		run((transport, _opts, args) => transport.request("DELETE", `/api/org/groups/${encoded(args)}`)),
	);
	standard(teams.command("rename <team> <name>")).action(
		run((transport, _opts, args) =>
			transport.request("PATCH", `/api/org/groups/${encoded(args)}`, { body: { name: args[1] } }),
		),
	);
	standard(teams.command("add <team> <user>"))
		.option("--role <role>", "Team role", "member")
		.action(
			run((transport, opts, args) =>
				transport.request("PUT", `/api/org/groups/${encoded(args)}/members/${encoded(args, 1)}`, {
					body: { role: opts.role },
				}),
			),
		);
	standard(teams.command("remove <team> <user>")).action(
		run((transport, _opts, args) =>
			transport.request("DELETE", `/api/org/groups/${encoded(args)}/members/${encoded(args, 1)}`),
		),
	);
	const access = standard(
		org.command("access").description("What a person can reach, and why").argument("[user]", "User ID"),
	).action(
		run((transport, _opts, args) => {
			if (!args[0]) throw new Error("Name a user: signet org access <user>");
			return transport.get(`/api/org/access/${encoded(args)}`);
		}),
	);
	standard(access.command("explain <user> <agent>").description("Why a person can or cannot use an agent")).action(
		run((transport, _opts, args) => transport.get(`/api/org/access/${encoded(args)}/agents/${encoded(args, 1)}`)),
	);
	standard(access.command("grant <user> <agent>").description("Let a person use a team agent")).action(
		run((transport, _opts, args) => transport.post(`/api/org/agents/${encoded(args, 1)}/access`, { userId: args[0] })),
	);
	standard(access.command("revoke <user> <agent>").description("Stop a person using a team agent")).action(
		run((transport, _opts, args) =>
			transport.request("DELETE", `/api/org/agents/${encoded(args, 1)}/access/${encoded(args)}`),
		),
	);
	standard(org.command("jobs [id]")).action(
		run((transport, _opts, args) => transport.get(`/api/org/jobs${args[0] ? `/${encoded(args)}` : ""}`)),
	);
	standard(program.command("audit"))
		.option("--actor <id>", "Actor user ID")
		.option("--action <action>", "Audit action")
		.option("--since <iso>", "Inclusive UTC timestamp")
		.option("--export", "Print every matching event as newline-delimited JSON")
		.action(
			run(async (transport, opts) => {
				const query = new URLSearchParams();
				for (const key of ["actor", "action", "since"] as const) if (opts[key]) query.set(key, opts[key]);
				if (!opts.export) return transport.get(`/api/org/audit${query.size ? `?${query}` : ""}`);
				const stream = deps.fetchStream;
				if (!stream) throw new SignetError("Audit export is unavailable in this build", "unsupported");
				await exportAudit(stream, query, deps.write ?? ((chunk) => process.stdout.write(chunk)));
				return undefined;
			}),
		);
	const settings = org
		.command("settings")
		.description("Organization name, sign-in, session lifetimes and audit retention");
	standard(settings.command("show")).action(run((transport) => transport.get("/api/org/settings")));
	standard(settings.command("set"))
		.option("--name <name>", "Organization name")
		.option("--audit-retention-days <days>", "Days to keep audit events")
		.option("--session-ttl <seconds>", "Browser session lifetime in seconds")
		.option("--connector-key-ttl <seconds>", "Connector key lifetime in seconds")
		.option("--password-login <on|off>", "Allow username and password sign-in")
		.option("--require-sso <on|off>", "Require single sign-on")
		.action(
			run((transport, opts) => {
				const body = Object.fromEntries(
					Object.entries({
						name: opts.name,
						auditRetentionDays: whole(opts.auditRetentionDays, "--audit-retention-days"),
						sessionTtlSeconds: whole(opts.sessionTtl, "--session-ttl"),
						connectorKeyTtlSeconds: whole(opts.connectorKeyTtl, "--connector-key-ttl"),
						passwordLogin: flag(opts.passwordLogin, "--password-login"),
						requireSso: flag(opts.requireSso, "--require-sso"),
					}).filter(([, value]) => value !== undefined),
				);
				if (Object.keys(body).length === 0)
					throw new SignetError("Pass at least one setting to change", "invalid_request");
				return transport.request("PATCH", "/api/org/settings", { body });
			}),
		);
	const invites = org.command("invites").description("Pending invitations");
	standard(invites.command("list")).action(run((transport) => transport.get("/api/org/invites")));
	standard(invites.command("revoke <id>")).action(
		run((transport, _opts, args) => transport.request("DELETE", `/api/org/invites/${encoded(args)}`)),
	);
	standard(
		invites
			.command("resend <id>")
			.description("Email a new invitation link and print one to copy; earlier links stop working"),
	).action(run((transport, _opts, args) => transport.post(`/api/org/invites/${encoded(args)}/resend`, {})));
	standard(
		invites
			.command("link <id>")
			.description("Print a new link to copy for a pending invitation; the previous copied link stops working"),
	).action(run((transport, _opts, args) => transport.post(`/api/org/invites/${encoded(args)}/link`, {})));
	const keys = org.command("keys").description("Every API and connector key in the organization");
	standard(keys.command("list"))
		.option("--user <id>", "Only keys owned by this user")
		.option("--kind <kind>", "Only this key kind")
		.action(
			run((transport, opts) => {
				const query = new URLSearchParams();
				if (opts.user) query.set("user", opts.user);
				if (opts.kind) query.set("kind", opts.kind);
				return transport.get(`/api/org/keys${query.size ? `?${query}` : ""}`);
			}),
		);
	standard(keys.command("revoke <ids...>"))
		.option("--wait", "Wait for the tracked job")
		.action(
			run(async (transport, opts, args) => {
				const result = await transport.post<{ jobId?: string }>("/api/org/keys/revoke", { ids: [...args] });
				return opts.wait && result.jobId ? waitForOrganizationJob(transport, result.jobId) : result;
			}),
		);
	standard(keys.command("assign <id> <user>")).action(
		run((transport, _opts, args) =>
			transport.request("PATCH", `/api/org/keys/${encoded(args)}`, { body: { userId: args[1] } }),
		),
	);
	const upgrade = org.command("upgrade").description("Review and run the upgrade of a legacy team workspace");
	standard(upgrade.command("status [job]")).action(
		run((transport, _opts, args) => transport.get(args[0] ? `/api/org/upgrade/${encoded(args)}` : "/api/org/upgrade")),
	);
	const plan = async (path: string | undefined) => {
		if (!path) throw new SignetError("Pass --plan <file> with the upgrade plan JSON", "invalid_request");
		return JSON.parse(await readFile(path, "utf8"));
	};
	standard(upgrade.command("preview"))
		.requiredOption("--plan <file>", "Upgrade plan JSON")
		.action(run(async (transport, opts) => transport.post("/api/org/upgrade/preview", await plan(opts.plan))));
	standard(upgrade.command("revise <job>"))
		.requiredOption("--revision <revision>", "Revision you reviewed")
		.requiredOption("--plan <file>", "Revised upgrade plan JSON")
		.action(
			run(async (transport, opts, args) =>
				transport.request("PUT", `/api/org/upgrade/${encoded(args)}`, {
					body: { revision: opts.revision, plan: await plan(opts.plan) },
				}),
			),
		);
	for (const step of ["confirm", "cancel", "resume"] as const)
		standard(upgrade.command(`${step} <job>`))
			.requiredOption("--revision <revision>", "Revision you reviewed")
			.action(
				run((transport, opts, args) =>
					transport.post(`/api/org/upgrade/${encoded(args)}/${step}`, { revision: opts.revision }),
				),
			);
	const agents = org.command("agents").description("Create and inspect organization agents");
	standard(agents.command("list")).action(run((transport) => transport.get("/api/agents")));
	standard(agents.command("show <agent>").description("Who can use an agent, and why")).action(
		run((transport, _opts, args) => transport.get(`/api/org/agents/${encoded(args)}/access`)),
	);
	standard(agents.command("create <name>").description("Create an agent for everyone, a team, or yourself"))
		.option("--everyone", "Every active person in the organization will use the agent")
		.option("--team <id>", "Existing team that will use the agent")
		.option("--new-team <name>", "Create this team and give it the agent")
		.option("--personal", "Create a personal agent for yourself")
		.action(
			run((transport, opts, args) => {
				const team = opts.everyone ? EVERYONE_GROUP_ID : Array.isArray(opts.team) ? opts.team[0] : opts.team;
				const choices = [
					opts.everyone,
					Array.isArray(opts.team) ? opts.team[0] : opts.team,
					opts.newTeam,
					opts.personal,
				].filter(Boolean).length;
				if (choices !== 1) throw new Error("Choose one of --everyone, --team <id>, --new-team <name> or --personal");
				return transport.post(
					"/api/agents",
					opts.personal
						? { name: args[0], kind: "personal" }
						: team
							? { name: args[0], kind: "team", ownerGroupId: team }
							: { name: args[0], kind: "team", newTeam: { name: opts.newTeam } },
				);
			}),
		);
	const classification = program.command("classification").description("Manage classifications");
	const audience = (values: readonly string[] | undefined) =>
		(values ?? []).map((value) => {
			const separator = value.indexOf(":");
			const kind = value.slice(0, separator);
			const id = value.slice(separator + 1);
			if (separator < 1 || !id || (kind !== "user" && kind !== "group"))
				throw new Error("Audience must be user:<id> or group:<id>");
			return { kind, id };
		});
	standard(classification.command("list")).action(run((transport) => transport.get("/api/classifications")));
	standard(classification.command("create <name>"))
		.option("--audience <principals...>", "user:<id> or group:<id>")
		.action(
			run((transport, opts, args) =>
				transport.post("/api/classifications", { name: args[0], audience: audience(opts.audience) }),
			),
		);
	standard(classification.command("audience <id>"))
		.requiredOption("--audience <principals...>", "Replace audience: user:<id> or group:<id>")
		.action(
			run((transport, opts, args) =>
				transport.request("PUT", `/api/classifications/${encoded(args)}/audience`, { body: audience(opts.audience) }),
			),
		);
	standard(classification.command("jobs").description("List unfinished and failed classification jobs"))
		.option("--limit <count>", "Jobs per page, 1 to 100")
		.option("--cursor <cursor>", "Continue from nextCursor")
		.action(
			run((transport, opts) => {
				const query = new URLSearchParams();
				if (opts.limit) query.set("limit", opts.limit);
				if (opts.cursor) query.set("cursor", opts.cursor);
				return transport.get(`/api/classifications/jobs${query.size ? `?${query}` : ""}`);
			}),
		);
	standard(classification.command("cancel <job>").description("Cancel a job, or retry or undo a failed one")).action(
		run((transport, _opts, args) => transport.post(`/api/classifications/jobs/${encoded(args)}/cancel`, {})),
	);
	standard(program.command("classify <target>"))
		.requiredOption("--as <classification>", "Classification name or ID")
		.option("--agent <id>", "Target agent ID")
		.option("--wait", "Wait for classification completion")
		.action(
			run(async (transport, opts, args) => {
				const input = args[0] ?? "";
				const separator = input.indexOf(":");
				const kind = input.slice(0, separator);
				const id = input.slice(separator + 1);
				if (separator < 1 || !id || !["memory", "session", "source", "agent"].includes(kind))
					throw new Error("Use memory:<id>, session:<key>, source:<id>, or agent:<id>");
				const definitions = await transport.get<{ id: string; name: string }[]>("/api/classifications");
				const classification = definitions.find((item) => item.id === opts.as || item.name === opts.as);
				if (!classification) throw new Error("Classification not found");
				const path = `/api/classifications/${encodeURIComponent(classification.id)}`;
				const target = { kind, id, agentId: opts.agent };
				const preview = await transport.post(`${path}/preview`, { target });
				if (!opts.json) print(`Impact: ${JSON.stringify(preview)}`);
				const job = await transport.post<{ jobId: string }>(`${path}/apply`, { target });
				return { preview, ...job, ...(opts.wait ? { job: await waitForOrganizationJob(transport, job.jobId) } : {}) };
			}),
		);
	standard(users.command("deactivate <user>"))
		.option("--mode <mode>", "keep, transfer or purge", "keep")
		.option("--transfer-to <user>", "New owner of the user's agents")
		.option("--confirm", "Execute the offboarding plan")
		.option("--wait", "Wait for the tracked job")
		.action(
			run(async (transport, opts, args) => {
				const result = await transport.post<{ jobId?: string }>(
					`/api/org/users/${encodeURIComponent(args[0] ?? "")}/deactivate`,
					{ mode: opts.mode, transferTo: opts.transferTo, dryRun: opts.confirm !== true },
				);
				if (opts.wait && result.jobId) return waitForOrganizationJob(transport, result.jobId);
				return result;
			}),
		);
}
