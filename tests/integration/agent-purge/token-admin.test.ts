import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createToken } from "../../../platform/daemon/src/auth/tokens";
import type { TokenRole, TokenScope } from "../../../platform/daemon/src/auth/types";
import { convertOverSocket, login, personalDaemon } from "../org-mode/conversion-support";
import { OrgDaemon } from "../org-mode/daemon";
import { type Credential, record, request, success, text, until } from "../org-mode/http";

async function scene(
	mode: "team" | "hybrid",
	run: (scene: {
		readonly daemon: OrgDaemon;
		readonly token: (role: TokenRole, scope?: TokenScope) => Credential;
		readonly key: (shape: object) => Promise<Credential>;
		readonly create: (name: string) => Promise<void>;
		readonly counts: (name: string) => unknown;
	}) => Promise<void>,
): Promise<void> {
	const daemon = await OrgDaemon.create(async (starting) => {
		const config = join(starting.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("mode: team", `mode: ${mode}`));
	});
	const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
	const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
	const token = (role: TokenRole, scope: TokenScope = {}) => ({
		bearer: createToken(secret, { sub: role, role, scope }, 600),
	});
	const post = async (path: string, body: object) =>
		success(await request(daemon.origin, path, token("admin"), "POST", body), path);
	try {
		await run({
			daemon,
			token,
			key: async (shape) => ({
				bearer: text(record((await post("/api/auth/api-keys", { name: "key", role: "admin", ...shape })).apiKey).key),
			}),
			create: async (name) => {
				await post("/api/agents", { name });
				await post("/api/memory/remember", { agentId: name, content: `The fact of ${name}` });
			},
			counts: (name) =>
				db
					.query(
						"SELECT (SELECT COUNT(*) FROM agents WHERE id=?1) AS agents,(SELECT COUNT(*) FROM memories WHERE agent_id=?1 AND visibility<>'archived') AS live,(SELECT COUNT(*) FROM memories WHERE agent_id=?1 AND visibility='archived') AS archived",
					)
					.get(name),
		});
	} finally {
		db.close();
		await daemon.dispose();
	}
}

const present = { agents: 1, live: 1, archived: 0 };
const archived = { agents: 0, live: 0, archived: 1 };
const purged = { agents: 0, live: 0, archived: 0 };

test.each(["team", "hybrid"] as const)(
	"an unscoped %s administrator removes and purges agents",
	async (mode) => {
		await scene(mode, async ({ daemon, token, key, create, counts }) => {
			await create("peer");
			for (const [name, credential] of [
				["token", token("admin")],
				["key", await key({})],
			] as const) {
				const remove = (agent: string, query = "", prefer?: string) =>
					request(
						daemon.origin,
						`/api/agents/${agent}${query}`,
						credential,
						"DELETE",
						undefined,
						prefer ? { Prefer: prefer } : {},
					);
				const status = (path: string) => request(daemon.origin, path, credential);

				await create(`${name}-archive`);
				expect(await remove(`${name}-archive`)).toMatchObject({
					status: 200,
					body: { mode: "archive", purged: false },
				});
				expect(counts(`${name}-archive`)).toEqual(archived);
				expect(await status(`/api/agents/${name}-archive?archiveStatus=true`)).toMatchObject({
					status: 200,
					body: { phase: "complete" },
				});
				expect((await remove(`${name}-archive`, "", "respond-async")).status).toBe(200);

				await create(`${name}-purge`);
				expect(await remove(`${name}-purge`, "?purge=true")).toMatchObject({
					status: 200,
					body: { mode: "purge", purged: true },
				});
				expect(counts(`${name}-purge`)).toEqual(purged);

				await create(`${name}-job`);
				const admitted = await remove(`${name}-job`, "?purge=true", "respond-async");
				expect(admitted.status).toBe(202);
				const job = `/api/agents/${name}-job?purgeJob=${text(record(admitted.body).jobId)}`;
				await until(async () => success(await status(job), "purge job").phase === "complete", "purge complete");
				expect(counts(`${name}-job`)).toEqual(purged);
			}
			expect(counts("peer")).toEqual(present);
		});
	},
	90_000,
);

test("a scoped or lesser credential removes no agent", async () => {
	await scene("team", async ({ daemon, token, key, create, counts }) => {
		await create("kept");
		for (const [name, credential] of [
			["another agent", token("admin", { agent: "other" })],
			["the agent itself", token("admin", { agent: "kept" })],
			["a project", token("admin", { project: "/p" })],
			["a project list", await key({ allowedProjects: ["/p"] })],
			["no admin permission", await key({ permissions: ["recall", "remember"] })],
			["operator", token("operator", { agent: "kept" })],
		] as const)
			for (const query of ["", "?purge=true"]) {
				const { status } = await request(daemon.origin, `/api/agents/kept${query}`, credential, "DELETE");
				expect({ name, query, status }).toEqual({ name, query, status: 403 });
			}
		expect(counts("kept")).toEqual(present);
	});
}, 60_000);

test("an organization administrator archives before an audited purge", async () => {
	const daemon = await personalDaemon();
	try {
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: "team-agent" }), "create");
		await convertOverSocket(daemon);
		const admin = await login(daemon, "alice");
		for (const query of ["", "?purge=true"])
			expect(await request(daemon.origin, `/api/agents/team-agent${query}`, admin, "DELETE")).toMatchObject({
				status: 409,
				body: { reason: "org_policy" },
			});
		const purge = () => request(daemon.origin, "/api/org/agents/team-agent/purge", admin, "POST", {});
		expect(await purge()).toMatchObject({ status: 409, body: { reason: "purge_requires_archive" } });
		success(await request(daemon.origin, "/api/agents/team-agent", admin, "PATCH", { archived: true }), "archive");
		const admitted = await purge();
		expect(admitted.status).toBe(202);
		const job = `/api/org/jobs/${text(record(admitted.body).jobId)}`;
		await until(
			async () => success(await request(daemon.origin, job, admin), "purge job").status === "complete",
			"purge complete",
		);
	} finally {
		await daemon.dispose();
	}
}, 90_000);
