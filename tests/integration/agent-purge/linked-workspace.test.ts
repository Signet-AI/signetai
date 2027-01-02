import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, personalDaemon } from "../org-mode/conversion-support";
import type { OrgDaemon } from "../org-mode/daemon";
import { record, request, success, until } from "../org-mode/http";

async function link(path: string, target: string): Promise<void> {
	await rename(path, target);
	await symlink(target, path);
}

const removed = ["purged", "archived", "job", "cli-archived", "cli-purged"];
const alreadyArchived = { status: 409, body: { reason: "already_archived" } };

test.skipIf(process.platform === "win32").each([
	["the workspace", ({ workspace, root }: OrgDaemon) => ({ path: workspace, target: join(root, "real") })],
	["its parent directory", ({ root }: OrgDaemon) => ({ path: root, target: `${root}-real` })],
	[
		"agent.yaml",
		({ workspace, root }: OrgDaemon) => ({
			path: join(workspace, "agent.yaml"),
			target: join(root, "dotfiles", "signet.yaml"),
		}),
	],
] as const)(
	"agents are removed for good when %s is a symlink",
	async (_, place) => {
		const daemon = await personalDaemon();
		const { path, target } = place(daemon);
		const config = join(daemon.workspace, "agent.yaml");
		try {
			for (const name of removed) {
				success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
				success(
					await request(daemon.origin, "/api/memory/remember", {}, "POST", {
						agentId: name,
						content: `Note of ${name}`,
					}),
					"remember",
				);
			}
			await daemon.stop();
			const roster = [...removed, "keeper"].map((name) => `    - name: ${name}\n`).join("");
			await writeFile(config, `${await readFile(config, "utf8")}agents:\n  roster:\n${roster}`);
			await mkdir(join(daemon.root, "dotfiles"), { recursive: true });
			await link(path, target);
			if (path === daemon.root)
				for (const [name, value] of Object.entries(daemon.env))
					if (!["SIGNET_PATH", "SIGNET_WORKSPACE"].includes(name)) daemon.env[name] = value?.replaceAll(path, target);
			await daemon.start();

			const remove = (name: string, query = "", prefer = {}) =>
				request(daemon.origin, `/api/agents/${name}${query}`, {}, "DELETE", undefined, prefer);
			expect(await remove("purged", "?purge=true")).toMatchObject({ status: 200, body: { purged: true } });
			expect(await remove("archived")).toMatchObject({ status: 200, body: { mode: "archive" } });
			expect(await remove("archived")).toMatchObject(alreadyArchived);
			expect((await remove("job", "?purge=true", { Prefer: "respond-async" })).status).toBe(202);
			for (const args of [
				["remove", "cli-archived"],
				["purge", "cli-purged", "--force"],
			]) {
				const result = await cli(daemon, ["agent", ...args]);
				expect(result.code, result.stdout + result.stderr).toBe(0);
			}

			const names = async () =>
				[...(await readFile(config, "utf8")).matchAll(/- name: (\S+)/g)].map((match) => match[1]);
			expect(await names()).toEqual(["keeper"]);
			expect(lstatSync(path).isSymbolicLink()).toBe(true);
			await daemon.restart();
			expect(await names()).toEqual(["keeper"]);
			expect(daemon.stdout + daemon.stderr).not.toContain("roster reconciliation will retry");
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				const ids = JSON.stringify(removed);
				expect(db.query("SELECT id FROM agents WHERE id IN (SELECT value FROM json_each(?))").all(ids)).toEqual([]);
				expect(
					db
						.query(
							"SELECT agent_id,visibility FROM memories WHERE agent_id IN (SELECT value FROM json_each(?)) ORDER BY 1",
						)
						.all(ids),
				).toEqual([
					{ agent_id: "archived", visibility: "archived" },
					{ agent_id: "cli-archived", visibility: "archived" },
				]);
			} finally {
				db.close();
			}
		} finally {
			await daemon.dispose();
			await rm(target, { recursive: true, force: true });
		}
	},
	90_000,
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a finished removal succeeds and names a linked agent.yaml it cannot change",
	async () => {
		const daemon = await personalDaemon();
		const config = join(daemon.workspace, "agent.yaml");
		const directory = join(daemon.root, "managed");
		const target = join(directory, "signet.yaml");
		const database = join(daemon.workspace, "data/signet.db");
		const large = 30_000;
		const names = [...removed, "cli-large"];
		try {
			await mkdir(directory);
			for (const name of names) success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
			await daemon.stop();
			const seed = new Database(database);
			try {
				seed
					.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?)
					 INSERT INTO memories(id,agent_id,content,created_at,updated_at)
					 SELECT 'large-'||i,'cli-large','Fixture '||i,datetime('now'),datetime('now') FROM batch`)
					.run(large);
			} finally {
				seed.close();
			}
			const roster = [...names, "keeper"].map((name) => `    - name: ${name}\n`).join("");
			const text = `${await readFile(config, "utf8")}agents:\n  roster:\n${roster}`;
			await writeFile(config, text);
			await link(config, target);
			await chmod(target, 0o444);
			await chmod(directory, 0o555);
			await daemon.start();

			const remove = (name: string, query = "", prefer = {}) =>
				request(daemon.origin, `/api/agents/${name}${query}`, {}, "DELETE", undefined, prefer);
			const inBackground = { Prefer: "respond-async" };
			const warning = expect.stringContaining(target);
			expect(await remove("archived")).toMatchObject({ status: 200, body: { mode: "archive", warning } });
			expect(await remove("archived")).toMatchObject(alreadyArchived);
			expect(await remove("archived", "", inBackground)).toMatchObject({
				status: 200,
				body: { success: true, warning },
			});
			expect(await remove("purged", "?purge=true")).toMatchObject({ status: 200, body: { purged: true, warning } });
			expect((await remove("purged", "?purge=true")).status).toBe(404);
			const job = await remove("job", "?purge=true", inBackground);
			expect(job.status).toBe(202);
			const status = `/api/agents/job?purgeJob=${record(job.body).jobId}`;
			await until(async () => record((await request(daemon.origin, status)).body).phase === "complete", "purge job");
			expect((await request(daemon.origin, status)).body).toMatchObject({ warning });
			for (const args of [
				["remove", "cli-archived"],
				["remove", "cli-large"],
				["remove", "cli-large", "--status"],
				["purge", "cli-purged", "--force"],
			]) {
				const result = await cli(daemon, ["agent", ...args]);
				expect(result.code, result.stdout + result.stderr).toBe(0);
				expect(result.stderr).toContain(target);
			}

			const survivors = () => {
				const db = new Database(database, { readonly: true });
				try {
					return {
						agents: db.query("SELECT id FROM agents ORDER BY id").values().flat(),
						archived: db
							.query("SELECT count(*) FROM memories WHERE agent_id='cli-large' AND visibility='archived'")
							.values()
							.flat(),
					};
				} finally {
					db.close();
				}
			};
			const expected = { agents: ["default", "keeper"], archived: [large] };
			expect(survivors()).toEqual(expected);
			await daemon.restart();
			expect(survivors()).toEqual(expected);
			expect(await readFile(target, "utf8")).toBe(text);

			await chmod(directory, 0o755);
			await daemon.restart();
			expect([...(await readFile(target, "utf8")).matchAll(/- name: (\S+)/g)].map((match) => match[1])).toEqual([
				"keeper",
			]);
			expect((await request(daemon.origin, "/api/agents/archived?archiveStatus=true")).body).toEqual({
				agentId: "archived",
				phase: "complete",
			});
		} finally {
			await chmod(directory, 0o755);
			await daemon.dispose();
		}
	},
	120_000,
);
