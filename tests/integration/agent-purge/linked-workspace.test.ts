import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, personalDaemon } from "../org-mode/conversion-support";
import type { OrgDaemon } from "../org-mode/daemon";
import { request, success } from "../org-mode/http";

async function link(path: string, target: string): Promise<void> {
	await rename(path, target);
	await symlink(target, path);
}

const removed = ["purged", "archived", "job", "cli-archived", "cli-purged"];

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
