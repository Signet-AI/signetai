import { open } from "@signet/core-binding";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishMemoryHead, retireMemoryHead } from "./owner";

const now = "2026-12-28T00:00:00.000Z";
const checkpoint = { agentId: "victim", jobId: "purge-victim", generation: 3 };
const artifactKey = "generated_head:MEMORY.md";
const owned =
	"<!-- signet-generated-memory agent=victim revision=1; inspect only, use Signet for current context -->\n\n- original\n";
const peer = owned.replace("agent=victim", "agent=peer");
const temporary = "MEMORY.md.head-01234567-0123-4123-8123-0123456789ab.tmp";
let workspace: string;
let handle: ReturnType<typeof open>;
let db: ReturnType<ReturnType<typeof open>["connection"]>;
let canonical: string;
let temp: string;
let peerFile: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "head-retirement-"));
	for (const agent of ["victim", "peer"]) mkdirSync(join(workspace, "agents", agent), { recursive: true });
	canonical = join(workspace, "agents", "victim", "MEMORY.md");
	temp = join(workspace, "agents", "victim", temporary);
	peerFile = join(workspace, "agents", "peer", "MEMORY.md");
	writeFileSync(canonical, owned);
	writeFileSync(temp, owned);
	writeFileSync(peerFile, peer);
	writeFileSync(join(workspace, "MEMORY.md"), "Handwritten notes\n");
	handle = open(join(workspace, "signet.db"), { now, networkFilesystem: false });
	db = handle.connection();
	db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES('victim','Victim',?,?)").run(now, now);
	const hash = createHash("sha256").update("- original").digest("hex");
	db.prepare(
		"INSERT INTO memory_md_heads(agent_id,content,content_hash,revision,revision_id,updated_at) VALUES('victim','- original',?,1,'head-revision',?)",
	).run(hash, now);
	db.prepare(
		"INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at) VALUES('head-revision','victim',1,'- original',?,2,'pass',0,'',?)",
	).run(hash, now);
	db.prepare(
		"INSERT INTO memory_head_publications(agent_id,revision,revision_id,status,created_at) VALUES('victim',1,'head-revision','pending',?)",
	).run(now);
	db.prepare(
		"INSERT INTO org_jobs(id,kind,status,params_json) VALUES(?,'agent_purge','running',json_object('agentId','victim'))",
	).run(checkpoint.jobId);
	db.prepare("INSERT INTO agent_purge_progress VALUES('victim',?,3,'artifacts',NULL,NULL,?)").run(
		checkpoint.jobId,
		now,
	);
	db.prepare(
		"INSERT INTO agent_purge_artifacts(job_id,generation,artifact_key,kind,path) VALUES(?,3,?,'generated_head','agents/victim/MEMORY.md')",
	).run(checkpoint.jobId, artifactKey);
});

afterEach(() => {
	handle.close();
	rmSync(workspace, { recursive: true, force: true });
});

it("retires the exact agent's projection and temp, and replays absent after restart before ack", async () => {
	await expect(retireMemoryHead(db, workspace, { ...checkpoint, jobId: "stale-job" }, () => {})).rejects.toThrow();
	await expect(retireMemoryHead(db, workspace, { ...checkpoint, generation: 2 }, () => {})).rejects.toThrow();
	await expect(retireMemoryHead(db, workspace, { ...checkpoint, agentId: "peer" }, () => {})).rejects.toThrow();
	expect(readFileSync(canonical, "utf8")).toBe(owned);
	const legacyTemp = join(workspace, "agents", "victim", "MEMORY.md.head-1.tmp");
	writeFileSync(legacyTemp, owned);
	const alias = `${workspace}-alias`;
	symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");
	try {
		expect(await retireMemoryHead(db, alias, checkpoint, () => {})).toEqual({ artifactKey, outcome: "removed" });
	} finally {
		rmSync(alias);
	}
	expect(existsSync(canonical)).toBe(false);
	expect(existsSync(temp)).toBe(false);
	expect(existsSync(legacyTemp)).toBe(false);
	expect(readFileSync(peerFile, "utf8")).toBe(peer);
	expect(readFileSync(join(workspace, "MEMORY.md"), "utf8")).toBe("Handwritten notes\n");
	handle.close();
	handle = open(join(workspace, "signet.db"), { now, networkFilesystem: false });
	db = handle.connection();
	publishMemoryHead(db, handle, workspace, checkpoint.agentId, 1);
	expect(await retireMemoryHead(db, workspace, checkpoint, () => {})).toEqual({
		artifactKey,
		outcome: "already-absent",
	});
	expect(
		db
			.prepare("SELECT removed_at FROM agent_purge_artifacts WHERE job_id=? AND artifact_key=?")
			.get(checkpoint.jobId, artifactKey),
	).toEqual({ removed_at: null });
	expect(
		db
			.prepare(
				"UPDATE agent_purge_artifacts SET removed_at=? WHERE job_id=? AND generation=? AND artifact_key=? AND removed_at IS NULL",
			)
			.run(now, checkpoint.jobId, checkpoint.generation, artifactKey).changes,
	).toBe(1);
	await expect(retireMemoryHead(db, workspace, checkpoint, () => {})).rejects.toThrow();
	expect(existsSync(canonical)).toBe(false);
});

it("preserves hand-authored canonical bytes and peer bytes even inside the target directory", async () => {
	writeFileSync(canonical, "Handwritten replacement\n");
	writeFileSync(temp, peer);
	expect(await retireMemoryHead(db, workspace, checkpoint, () => {})).toEqual({
		artifactKey,
		outcome: "already-absent",
	});
	expect(readFileSync(canonical, "utf8")).toBe("Handwritten replacement\n");
	expect(readFileSync(temp, "utf8")).toBe(peer);
});

it("retires an empty publication temp but preserves edits to the generated head", async () => {
	const edited = owned.replace("- original", "- changed");
	writeFileSync(canonical, edited);
	writeFileSync(temp, "");
	expect(await retireMemoryHead(db, workspace, checkpoint, () => {})).toEqual({ artifactKey, outcome: "removed" });
	expect(readFileSync(canonical, "utf8")).toBe(edited);
	expect(existsSync(temp)).toBe(false);
});

it("refuses uncertain ownership or a symlink without touching any bytes", async () => {
	writeFileSync(temp, owned.replace("- original", "- changed"));
	await expect(retireMemoryHead(db, workspace, checkpoint, () => {})).rejects.toThrow("Cannot establish ownership");
	expect(readFileSync(canonical, "utf8")).toBe(owned);
	rmSync(temp);
	symlinkSync(peerFile, temp);
	await expect(retireMemoryHead(db, workspace, checkpoint, () => {})).rejects.toThrow();
	expect(readFileSync(temp, "utf8")).toBe(peer);
	expect(readFileSync(canonical, "utf8")).toBe(owned);
});

it("checks the owner lease before unlink and never follows a replaced parent", async () => {
	await expect(
		retireMemoryHead(db, workspace, checkpoint, () => {
			throw new Error("owner retired");
		}),
	).rejects.toThrow("owner retired");
	expect(readFileSync(canonical, "utf8")).toBe(owned);
	const victim = join(workspace, "agents", "victim");
	rmSync(victim, { recursive: true });
	symlinkSync(join(workspace, "agents", "peer"), victim);
	await expect(retireMemoryHead(db, workspace, checkpoint, () => {})).rejects.toThrow();
	expect(readFileSync(peerFile, "utf8")).toBe(peer);
});

it("refuses retirement inside a transaction and accepts a missing agent directory after commit", async () => {
	db.exec("BEGIN IMMEDIATE");
	try {
		await expect(retireMemoryHead(db, workspace, checkpoint, () => {})).rejects.toThrow("committed artifact plan");
		expect(readFileSync(canonical, "utf8")).toBe(owned);
	} finally {
		db.exec("ROLLBACK");
	}
	rmSync(join(workspace, "agents", "victim"), { recursive: true });
	expect(await retireMemoryHead(db, workspace, checkpoint, () => {})).toEqual({
		artifactKey,
		outcome: "already-absent",
	});
});
