import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { storedTranscripts } from "../../../platform/daemon/test-support/transcript-evidence";
import { workspaceSocketPath } from "../../../platform/core/src/local-endpoint";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { OrgDaemon, repo } from "./daemon";
import { type Credential, type Reply, record, request, success, text, until } from "./http";

export const soulMarker = "claimantSoulMarkerQuokka";
export const userMarker = "claimantUserMarkerQuokka";
export const memoryMarker = "personalMemoryMarkerQuokka";
export const researchMarker = "researchMemoryMarkerQuokka";
export const scratchMarker = "unregisteredAgentMarkerQuokka";
export const documentMarker = "personalDocumentMarkerQuokka";
export const transcriptMarker = "personalTranscriptMarkerQuokka";
export const password = "correct horse battery staple quokka";

export async function setMode(daemon: OrgDaemon, mode: "local" | "team"): Promise<void> {
	const path = join(daemon.workspace, "agent.yaml");
	const yaml = await readFile(path, "utf8");
	await writeFile(path, yaml.replace(/auth:\n {2}mode: \w+/, `auth:\n  mode: ${mode}`));
}

export async function personalDaemon(prepare?: (daemon: OrgDaemon) => Promise<void>): Promise<OrgDaemon> {
	return OrgDaemon.create(async (daemon) => {
		daemon.env.XDG_RUNTIME_DIR = await mkdtemp(join(tmpdir(), ""));
		await setMode(daemon, "local");
		const config = join(daemon.workspace, "agent.yaml");
		await writeFile(
			config,
			(await readFile(config, "utf8")).replace("capabilities:\n  identity:\n    mode: off\n", ""),
		);
		await writeFile(join(daemon.workspace, "SOUL.md"), `# Soul\n\n${soulMarker}\n`);
		await writeFile(join(daemon.workspace, "USER.md"), `# User\n\n${userMarker}\n`);
		await writeFile(join(daemon.workspace, "IDENTITY.md"), "# Identity\n\nname: Personal\n");
		await writeFile(join(daemon.workspace, "AGENTS.md"), "# Personal instructions\n");
		await prepare?.(daemon);
	});
}

export async function seedPersonalWorkspace(daemon: OrgDaemon): Promise<void> {
	success(await request(daemon.origin, "/api/agents", {}, "POST", { name: "research" }), "create research agent");
	for (const [agentId, content] of [
		["default", `Owner prefers dark roast ${memoryMarker}.`],
		["research", `Research finding ${researchMarker} is 4100.`],
		["scratchpad", `Unregistered agent note ${scratchMarker}.`],
	] as const)
		success(
			await request(daemon.origin, "/api/memory/remember", {}, "POST", { agentId, content }),
			`remember ${agentId}`,
		);
	const document = await request(daemon.origin, "/api/documents", {}, "POST", {
		agentId: "default",
		source_type: "text",
		content: `Personal document ${documentMarker} about the garden.`,
	});
	assert(document.status >= 200 && document.status < 300, `document: ${JSON.stringify(document.body)}`);
	success(
		await request(daemon.origin, "/api/hooks/session-start", {}, "POST", {
			agentId: "default",
			sessionKey: "personal-session",
			harness: "claude-code",
		}),
		"session start",
	);
	success(
		await request(daemon.origin, "/api/hooks/stop", {}, "POST", {
			agentId: "default",
			sessionKey: "personal-session",
			harness: "claude-code",
			lastAssistantMessage: `Transcript evidence ${transcriptMarker}.`,
		}),
		"transcript capture",
	);
	await until(
		async () => {
			const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
			try {
				return Boolean(db.query("SELECT 1 FROM memory_artifacts WHERE session_key='personal-session'").get());
			} finally {
				db.close();
			}
		},
		"transcript artifact capture settles",
		30_000,
	);
}

export async function manualSnapshot(daemon: OrgDaemon): Promise<string> {
	const snapshot = join(daemon.root, `snapshot-${crypto.randomUUID()}`);
	await mkdir(join(snapshot, "data"), { recursive: true });
	const copy = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
	copy.exec(`VACUUM INTO '${join(snapshot, "data/signet.db").replaceAll("'", "''")}'`);
	copy.close();
	await writeFile(join(snapshot, "agent.yaml"), "version: 1\n");
	await writeFile(join(snapshot, "workspace-layout.json"), JSON.stringify({ version: 2 }));
	return snapshot;
}

export async function convertOverSocket(daemon: OrgDaemon): Promise<string> {
	const snapshot = await manualSnapshot(daemon);
	const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
	const jobId = text(prepared.jobId);
	const steps = [
		[
			"commit",
			{
				setupToken: prepared.setupToken,
				organizationName: "Remote Co",
				admin: { username: "alice", displayName: "Alice", password },
				hostFeatures: [],
			},
		],
		["ack", { keyIds: [], sessionStored: true }],
		["cutover", {}],
	] as const;
	for (const [step, body] of steps) {
		const reply = await socketRequest(daemon, `/api/org/convert/${jobId}/${step}`, "POST", body);
		assert.equal(reply.status, 200, `${step}: ${JSON.stringify(reply.body)}`);
	}
	await waitConverted(daemon);
	return jobId;
}

export function socketRequest(
	daemon: OrgDaemon,
	path: string,
	method = "GET",
	body?: object,
): Promise<{ status: number; body: unknown }> {
	const socketPath = workspaceSocketPath(daemon.workspace, daemon.env);
	return new Promise((resolve, reject) => {
		const req = httpRequest({ socketPath, path, method, headers: { "content-type": "application/json" } }, (res) => {
			let raw = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				raw += chunk;
			});
			res.on("end", () => {
				try {
					resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
				} catch (error) {
					reject(error);
				}
			});
			res.on("error", reject);
		});
		const deadline = setTimeout(() => req.destroy(new Error("Socket request deadline")), 120_000);
		req.once("close", () => clearTimeout(deadline));
		req.on("error", reject);
		req.end(body ? JSON.stringify(body) : undefined);
	});
}

export async function cli(
	daemon: OrgDaemon,
	args: readonly string[],
	stdin = "",
): Promise<{ code: number; stdout: string; stderr: string }> {
	const env = { ...daemon.env };
	delete env.SIGNET_DAEMON_ENTRYPOINT;
	delete env.SIGNET_DAEMON_URL;
	const child = Bun.spawn([process.execPath, join(repo, "surfaces/cli/src/cli.ts"), ...args], {
		cwd: repo,
		env,
		stdin: new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}

export async function convert(daemon: OrgDaemon, extra: readonly string[] = []) {
	return cli(
		daemon,
		[
			"org",
			"convert",
			"--username",
			"alice",
			"--display-name",
			"Alice",
			"--org-name",
			"Alice Co",
			"--password-stdin",
			"--harness",
			"claude-code",
			"--backup-root",
			join(daemon.root, "backups"),
			"--json",
			"--non-interactive",
			...extra,
		],
		password,
	);
}

export async function waitConverted(daemon: OrgDaemon): Promise<Record<string, unknown>> {
	let latest: Record<string, unknown> = {};
	await until(
		async () => {
			const reply = await socketRequest(daemon, "/api/org/convert").catch(() => null);
			if (reply?.status !== 200 || typeof reply.body !== "object" || reply.body === null) return false;
			const conversion = Reflect.get(reply.body, "conversion");
			if (typeof conversion !== "object" || conversion === null) return false;
			latest = record(conversion);
			return latest.phase === "complete";
		},
		"conversion labeling completes",
		120_000,
	);
	return latest;
}

const VOLATILE = new Set(["compartment_id", "embedding_compartment_id", "in_flight_jobs", "updated_at"]);
const EVIDENCE = ["memories", "session_transcripts", "memory_artifacts", "documents"] as const;
export function evidenceRows(daemon: OrgDaemon): Record<string, unknown[]> {
	const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
	try {
		const result: Record<string, unknown[]> = {};
		for (const table of EVIDENCE) {
			if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
			const rows =
				table === "session_transcripts"
					? storedTranscripts(db)
					: db.query(`SELECT * FROM ${table} ORDER BY rowid`).all();
			result[table] = rows.map((row) =>
				Object.fromEntries(Object.entries(record(row)).filter(([column]) => !VOLATILE.has(column))),
			);
		}
		return result;
	} finally {
		db.close();
	}
}
export function compartmentCount(daemon: OrgDaemon, table: string): number {
	const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
	try {
		return Number(record(db.query(`SELECT count(*) AS n FROM ${table} WHERE compartment_id IS NOT NULL`).get()).n);
	} finally {
		db.close();
	}
}

export async function login(daemon: OrgDaemon, username: string, secret = password): Promise<Credential> {
	const reply = await request(daemon.origin, "/api/auth/login", {}, "POST", { username, password: secret });
	success(reply, `login ${username}`);
	const cookies = reply.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
	return { cookie: cookies, csrf: text(record(reply.body).csrf) };
}

export async function invite(
	daemon: OrgDaemon,
	admin: Credential,
	username: string,
	role: "member" | "admin",
): Promise<Credential> {
	const invited = success(
		await request(daemon.origin, "/api/org/invites", admin, "POST", { role, groupIds: [] }),
		"invite",
	);
	const url = new URL(text(invited.inviteUrl), daemon.origin);
	const token = url.searchParams.get("token") ?? url.pathname.split("/").filter(Boolean).at(-1);
	assert(token);
	const secret = `${username}-${crypto.randomUUID()}`;
	success(
		await request(daemon.origin, "/api/auth/invites/accept", {}, "POST", {
			token,
			username,
			displayName: username,
			password: secret,
		}),
		"accept invite",
	);
	return login(daemon, username, secret);
}

export async function connectorKey(daemon: OrgDaemon, harness: string): Promise<string> {
	const config = join(daemon.env.HOME ?? daemon.home, ".config", "signet");
	const registry = record(JSON.parse(await readFile(join(config, "connectors.json"), "utf8")));
	const entry = record(registry[harness]);
	return (await readFile(text(entry.keyFile), "utf8")).trim();
}

export function bodyText(reply: Reply | { body: unknown }): string {
	return JSON.stringify(reply.body);
}
