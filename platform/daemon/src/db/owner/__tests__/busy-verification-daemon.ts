import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { prepareOwnerDaemonFixture } from "./isolated-owner-daemon-fixture";

const { root, endpoint } = await prepareOwnerDaemonFixture();
const data = join(root, "data");
const db = new Database(join(data, "signet.db"));
db.exec("DELETE FROM schema_migrations WHERE version=203");
db.close();
const backups = (): number => readdirSync(data).filter((name) => /\.bak-v\d+-\d+$/.test(name)).length;
let ready = false;
let busy: Promise<unknown> | undefined;
const client = await import("../client");
const createClient = client.createDbOwnerClient;
mock.module("../client", () => ({
	...client,
	createDbOwnerClient: (options: Parameters<typeof createClient>[0]): ReturnType<typeof createClient> => {
		const owner = createClient(options);
		return {
			...owner,
			submit: (request, submitOptions) => {
				if (ready && busy === undefined && submitOptions.operation === "integrity.checkpointGet")
					busy = owner.submit(
						{ kind: "sleep", durationMs: 7_000 },
						{ operation: "test.busy-owner", lane: "read", deadlineMs: 30_000 },
					).result;
				return owner.submit(request, submitOptions);
			},
		};
	},
}));
await import("../../../daemon");

const until = async (label: string, budgetMs: number, predicate: () => boolean | Promise<boolean>): Promise<void> => {
	const deadline = Date.now() + budgetMs;
	while (!(await predicate())) {
		if (Date.now() >= deadline) {
			console.error(`SUPERVISION_FAILURE ${label}`);
			throw new Error(label);
		}
		await Bun.sleep(50);
	}
};
await until("Daemon did not become ready", 30_000, async () => {
	try {
		return (await fetch(`${endpoint}/health/ready`)).ok;
	} catch {
		return false;
	}
});
if (backups() !== 1) throw new Error("Migration backup required");
ready = true;
await until("Migration verification never read its checkpoint", 60_000, () => busy !== undefined);
await busy;
const response = await fetch(`${endpoint}/api/memory/remember`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ content: "Written after a busy owner delayed migration verification" }),
});
const write = { status: response.status, body: await response.text() };
if (response.ok) await until("Migration verification did not finish", 30_000, () => backups() === 0);
console.log(`BUSY_VERIFICATION_RESULT ${JSON.stringify({ write, backups: backups() })}`);
process.kill(process.pid, "SIGTERM");
