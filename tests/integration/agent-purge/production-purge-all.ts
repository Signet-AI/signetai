import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { domainCall, open, openConnection } from "../../../platform/core/binding/index";
import { CURRENT_CONFIG_VERSION, resolveWorkspaceLayout } from "../../../platform/core/src/index";
import { writeTranscriptAudit } from "../../../platform/daemon/src/transcripts/store/audit";
import {
	canonicalTranscriptPath,
	withTranscriptFileLock,
	writeCanonicalTranscriptSnapshot,
} from "../../../platform/daemon/src/transcripts/store/jsonl";
import { seedExtra, selection, verifyAll } from "./purge-full-fixture";
const repo = resolve(import.meta.dir, "../../..");
const root = mkdtempSync(join(tmpdir(), "agent-purge-kill-"));
const now = new Date().toISOString();
const options = { now, networkFilesystem: false };
const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = holder.port;
holder.stop(true);
assert(port && port !== 3850);
const origin = `http://127.0.0.1:${port}`;
const home = join(root, "home");
mkdirSync(home);
for (const key of [
	"SIGNET_WORKSPACE",
	"HERMES_HOME",
	"CODEX_HOME",
	"DBUS_SESSION_BUS_ADDRESS",
	"SIGNET_AGENT_ID",
	"SIGNET_AGENT_WORKSPACE",
])
	delete process.env[key];
const env = {
	...process.env,
	HOME: home,
	SIGNET_PATH: root,
	SIGNET_PORT: String(port),
	SIGNET_HOST: "127.0.0.1",
	SIGNET_BIND: "127.0.0.1",
	SIGNET_DAEMON_URL: origin,
	SIGNET_DAEMON_ENTRYPOINT: "1",
	SIGNET_TELEMETRY_OPTOUT: "1",
};
let daemon: ReturnType<typeof Bun.spawn> | undefined;
async function until<T>(label: string, get: () => T | undefined | Promise<T | undefined>): Promise<T> {
	const limit = Date.now() + 15_000;
	while (Date.now() < limit) {
		const result = await get();
		if (result !== undefined) return result;
		await Bun.sleep(50);
	}
	throw new Error(`Timed out: ${label}`);
}
async function start(step: number) {
	const child = Bun.spawn(["setsid", process.execPath, "src/daemon.ts"], {
		cwd: join(repo, "platform/daemon"),
		env,
		stdout: Bun.file(join(root, `restart-crash-${step}.out`)),
		stderr: Bun.file(join(root, `restart-crash-${step}.err`)),
	});
	daemon = child;
	return await until("daemon ready", async () => {
		if (child.exitCode !== null) throw new Error(`daemon exited with ${child.exitCode}`);
		const health = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(200) })
			.then((r) => r.json())
			.catch(() => null);
		const ready = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(200) }).catch(() => null);
		return health?.pid === child.pid && health?.agentsDir === root && ready?.ok ? child.pid : undefined;
	});
}
async function stop(signal: "SIGTERM" | "SIGKILL") {
	const child = daemon;
	if (!child) return;
	if (child.exitCode === null) process.kill(-child.pid, signal);
	const force = setTimeout(() => {
		if (child.exitCode === null) process.kill(-child.pid, "SIGKILL");
	}, 5_000);
	try {
		await child.exited;
	} finally {
		clearTimeout(force);
		daemon = undefined;
	}
	await until("process group gone", () => {
		const ps = Bun.spawnSync(["ps", "-eo", "pgid=,stat="]).stdout.toString();
		return ps.split("\n").some((line) => {
			const [group, state] = line.trim().split(/\s+/);
			return group === String(child.pid) && !state?.startsWith("Z");
		})
			? undefined
			: true;
	});
}
const entered = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
let fileHold: Promise<void> | undefined;
const audits = new Map<string, { path: string; bytes: string }>();
const orphanAudits = new Map<string, { path: string; bytes: string }>();
const importOriginals = new Map<string, { path: string; bytes: string }>();
const heads = new Map<string, { path: string; bytes: string }>();
const controls = new Map<string, unknown>();
try {
	await Bun.write(join(root, "workspace-layout.json"), '{"version":2}');
	await Bun.write(
		join(root, "agent.yaml"),
		`configVersion: ${CURRENT_CONFIG_VERSION}\nname: Fixture\nembedding:\n  provider: none\n`,
	);
	const path = resolveWorkspaceLayout(root).database;
	mkdirSync(dirname(path), { recursive: true });
	const setup = open(path, options);
	const captures = new Map<
		string,
		{ read: ReturnType<typeof selection>; before: ReturnType<ReturnType<typeof selection>> }
	>();
	const jobId = "daemon-kill-mid-purge";
	const header = {
		now,
		deadlineMs: 5000,
		requestId: "resume-begin",
		actor: { kind: "principal" as const, principal: { kind: "local" as const } },
		target: {
			kind: "agent" as const,
			scope: { agentId: "victim", project: null, compartmentId: null, sessionKey: null },
		},
	};
	try {
		const db = setup.connection();
		db.exec(
			"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[768] distance_metric=cosine)",
		);
		db.prepare(
			"INSERT INTO agents(id,name,created_at,updated_at) VALUES ('victim','victim',?1,?1),('peer','peer',?1,?1)",
		).run(now);
		for (const id of ["victim", "peer"]) {
			for (const [sessionKey, harness] of [
				["a-first", "codex"],
				["b-second", "claude-code"],
			]) {
				const transcript = `User: ${id} original in ${sessionKey}`;
				db.prepare(
					"INSERT INTO session_transcripts (session_key,agent_id,harness,content,created_at) VALUES (?1,?2,?3,?4,?5)",
				).run(sessionKey, id, harness, transcript, now);
				if (sessionKey === "a-first")
					db.prepare(
						"INSERT INTO session_checkpoints(id,agent_id,session_key,harness,trigger,digest,prompt_count,created_at) VALUES (?1||'-checkpoint',?1,?2,?3,'manual',?4,1,?5)",
					).run(id, sessionKey, harness, `${id} checkpoint`, now);
				await writeCanonicalTranscriptSnapshot({
					basePath: root,
					agentId: id,
					harness,
					sessionKey,
					sessionId: sessionKey,
					transcript,
					capturedAt: now,
					sourceFormat: "jsonl",
				});
				if (sessionKey === "b-second") {
					const audit = await writeTranscriptAudit({
						basePath: root,
						agentId: id,
						sourceIdentity: sessionKey,
						sourcePath: null,
						sourceSha256: null,
						sourceSizeBytes: null,
						sourceFormat: null,
						sessionId: sessionKey,
						sessionKey,
						preview: transcript,
						capturedAt: now,
					});
					audits.set(id, { path: audit.latestPath, bytes: await Bun.file(audit.latestPath).text() });
					db.prepare(
						"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,transcript,captured_at,summary_status,status,attempts,max_attempts,created_at,updated_at,audit_path) VALUES (?1||'-audit',?1,?2,?3,?3,?4,?5,'not_requested','done',1,5,?5,?5,?6)",
					).run(id, harness, sessionKey, transcript, now, audit.latestPath);
				}
			}
			db.prepare(
				"INSERT INTO memories(id,agent_id,project,visibility,content,pinned,created_at,updated_at) VALUES (?1||'-mem',?1,'shared','project',?1||' memory',1,?2,?2)",
			).run(id, now);
			const orphan = await writeTranscriptAudit({
				basePath: root,
				agentId: id,
				sourceIdentity: "z-capture-only",
				sourcePath: null,
				sourceSha256: null,
				sourceSizeBytes: null,
				sourceFormat: null,
				sessionId: "z-capture-only",
				sessionKey: null,
				preview: `${id} capture only`,
				capturedAt: now,
			});
			orphanAudits.set(id, { path: orphan.latestPath, bytes: await Bun.file(orphan.latestPath).text() });
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,transcript,captured_at,summary_status,status,attempts,max_attempts,created_at,updated_at,audit_path) VALUES (?1||'-orphan',?1,'codex',NULL,'z-capture-only',?1||' capture only',?2,'not_requested','done',1,5,?2,?2,?3)",
			).run(id, now, orphan.latestPath);
			db.prepare(
				"INSERT INTO documents(id,agent_id,project,source_type,created_at,updated_at) VALUES (?1||'-doc',?1,'shared','text',?2,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO memory_jobs(id,document_id,job_type,lease_generation,created_at,updated_at) VALUES (?1||'-job',?1||'-doc','extract',7,?2,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,agent_id,event,new_content,changed_by,created_at) VALUES (?1||'-history',?1||'-mem',?1,'created',?1||' history','fixture',?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES (?1||'-hint',?1||'-mem',?1,?1||' private hint')",
			).run(id);
			db.prepare(
				"INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?1||'-stage',?1||'-hash',zeroblob(4),1,'source_chunk','shared-source:0',?1||' vector text',?2,?1)",
			).run(id, now);
			db.prepare(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,source_id,session_id,session_token,captured_at,updated_at) VALUES (?1,'shared-note','hash','source_obsidian_markdown','shared-source','shared-session','shared-session',?2,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO source_lifecycle_state(agent_id,source_key,source_class,mode) VALUES (?,'shared-source','document','one_shot')",
			).run(id);
			db.prepare(
				"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES (?1||'-thread','shared-topic',?1||' title',?1,?2,?2,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at,projected_at) VALUES (?1||'-post',?3,?1||'-thread',?1,?1||' post',?2,?2)",
			).run(id, now, id === "victim" ? 1 : 2);
			db.prepare("INSERT INTO board_reads(agent_id,thread_id,last_read_at) VALUES (?1,?1||'-thread',?2)").run(id, now);
			db.prepare("INSERT INTO board_notices(agent_id,thread_id,session_key) VALUES (?1,?1||'-thread','a-first')").run(
				id,
			);
			db.prepare(
				"INSERT INTO cross_agent_messages(id,from_agent_id,broadcast,message_type,content,delivery_path,delivery_status,created_at,expires_at) VALUES (?1||'-message','peer',1,'info',?1||' fixture','local','delivered',?2,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO cross_agent_message_receipts(message_id,agent_id,acknowledged_at) VALUES (?1||'-message',?1,?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO cross_agent_message_wakes(message_id,agent_id,session_key,harness,woken_at) VALUES (?1||'-message',?1,'a-first','codex',?2)",
			).run(id, now);
			db.prepare(
				"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,agent_id,parent_key_id) VALUES (?1||'-parent',?1||'-p','fixture','not-a-usable-credential',?2,?1,NULL),(?1||'-child',?1||'-c','fixture','not-a-usable-credential',?2,?1,?1||'-parent')",
			).run(id, now);
			db.prepare(
				"INSERT INTO scheduled_tasks(id,name,prompt,cron_expression,harness,enabled,created_at,updated_at) VALUES (?1||'-task',?1,'fixture','0 0 * * *','codex',0,?2,?2)",
			).run(id, now);
			db.prepare("INSERT INTO task_scope_hints(task_id,agent_id) VALUES (?1||'-task',?1)").run(id);
			const importKey = `${id}-fixture`;
			const originalPath = join(resolveWorkspaceLayout(root).imports, importKey, "original");
			const originalBytes = `${id} retained import original`;
			mkdirSync(dirname(originalPath), { recursive: true });
			await Bun.write(originalPath, originalBytes);
			importOriginals.set(id, { path: originalPath, bytes: originalBytes });
			db.prepare(
				"INSERT INTO import_admission_ledger(key,agent_id,file_name,status,original_path,sha256,size_bytes,created_at,updated_at) VALUES (?1,?2,'fixture','imported',?3,'digest',?4,?5,?5)",
			).run(importKey, id, originalPath, originalBytes.length, now);
			db.prepare(
				"INSERT INTO import_admission_events(admission_key,agent_id,event,created_at) VALUES (?1,?2,'imported',?3)",
			).run(importKey, id, now);
			db.prepare(
				"INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state) VALUES (?1||'-upload','import',?1,'fixture',1,'completed')",
			).run(id);
			db.prepare(
				"INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,state,storage_state) VALUES (?1||'-file',?1||'-upload','shared-import',?1,0,'fixture','', 'completed','sealed')",
			).run(id);
			db.prepare("UPDATE source_import_files SET reserved_bytes=7 WHERE id=?1||'-file'").run(id);
			db.prepare(
				"INSERT INTO source_import_chunks(file_id,agent_id,generation,byte_offset,checksum,content) VALUES (?1||'-file',?1,0,0,'digest',CAST(?1 AS BLOB))",
			).run(id);
			db.prepare(
				"INSERT INTO source_import_records(id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES (?1||'-record',?1||'-upload',?1||'-file','shared-import',?1,0,1,0,1,'digest','imported')",
			).run(id);
			db.prepare(
				"INSERT INTO source_import_record_attempts(agent_id,job_id,file_id,record_id,generation,outcome) VALUES (?1,?1||'-upload',?1||'-file',?1||'-record',0,'imported')",
			).run(id);
			db.prepare("INSERT INTO source_import_migrations(agent_id,state) VALUES (?,'complete')").run(id);
			db.prepare("INSERT INTO source_import_migration_counts(agent_id,job_id) VALUES (?1,?1||'-upload')").run(id);
			db.prepare("INSERT INTO source_import_migration_streams(agent_id,stem) VALUES (?,'fixture')").run(id);
			db.prepare(
				"INSERT INTO transcript_import_conversations(agent_id,external_identity,canonical_key,conversation_fingerprint,canonical_id,owner_source_id,owner_record_id,state,content_hash,harness,timestamp) VALUES (?1,'fixture','imported-session','digest',?1||'-canonical','shared-import',?1||'-record','committed','digest','codex',?2)",
			).run(id, now);
			const body = `${id} generated evidence`;
			const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex");
			const bytes = `<!-- signet-generated-memory agent=${id} revision=1; inspect only, use Signet for current context -->\n\n${body}\n`;
			const head = join(root, "agents", id, "MEMORY.md");
			mkdirSync(dirname(head), { recursive: true });
			await Bun.write(head, bytes);
			heads.set(id, { path: head, bytes });
			db.prepare(
				"INSERT INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at) VALUES (?,?,?,1,?)",
			).run(id, body, hash, now);
			db.prepare(
				"INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at) VALUES (?1||'-rev',?1,1,?2,?3,1,'fixture',0,'',?4)",
			).run(id, body, hash, now);
			seedExtra(db, id, now);
		}
		for (const table of [
			"session_checkpoints",
			"board_reads",
			"board_notices",
			"cross_agent_message_receipts",
			"cross_agent_message_wakes",
			"import_admission_ledger",
			"import_admission_events",
			"source_import_jobs",
			"source_import_files",
			"source_import_chunks",
			"source_import_records",
			"source_import_record_attempts",
			"source_import_migrations",
			"source_import_migration_counts",
			"source_import_migration_streams",
			"transcript_import_conversations",
		]) {
			const peer = db.prepare(`SELECT * FROM ${table} WHERE agent_id='peer'`).all();
			assert.equal(peer.length, 1);
			assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id='victim'`).get()?.n, 1);
			controls.set(table, peer);
		}
		assert.equal(
			domainCall(setup, "agent.purgeBegin", { ...header, input: { jobId, removeRoster: true } }).phase,
			"fenced",
		);
		db.prepare(
			"DELETE FROM fts_shard_dirty WHERE base='memories_fts' AND rowid IN (SELECT rowid FROM memories WHERE agent_id='peer')",
		).run();
		db.prepare(
			"INSERT INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,in_flight_jobs) SELECT 'memories_fts',rowid,'peer','peer','global','[]' FROM memories WHERE id='peer-source-mem'",
		).run();
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json) VALUES ('peer-purge-fixture','agent_purge','incomplete','{\"agentId\":\"peer-control\",\"removeRoster\":true}')",
		).run();
		db.prepare(
			"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES ('peer-control','peer-purge-fixture',3,'failed',?)",
		).run(now);
		for (const id of ["victim", "peer"]) {
			const read = selection(db, id);
			const before = read(db);
			const missing = [...before.entries()].filter(([, rows]) => !rows.length).map(([table]) => table);
			assert.deepEqual(missing, [], `missing ${id} fixtures`);
			captures.set(id, { read, before });
		}
	} finally {
		setup.close();
	}
	if (!process.argv.includes("--restart")) {
		process.env.SIGNET_PATH = root;
		process.env.HOME = home;
		const { initDbAccessorLite, closeDbAccessor } = await import("../../../platform/daemon/src/db/owner/accessor");
		const { resumeAgentPurge } = await import("../../../platform/daemon/src/agents/identity/purge-recovery");
		const { createDbOwnerClient } = await import("../../../platform/daemon/src/db/owner/client");
		const { registerDbOwnerClient } = await import("../../../platform/daemon/src/db/owner/runtime");
		const owner = createDbOwnerClient({ dbPath: path });
		await owner.initialize(root);
		await registerDbOwnerClient(path, owner);
		initDbAccessorLite(
			path,
			"builtin:sqlite-vec",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		try {
			await resumeAgentPurge({ agentId: "victim", jobId, generation: 1, cursor: null }, () => false);
			const read = openConnection(path, { ...options, readonly: true });
			try {
				const target = captures.get("victim"),
					peer = captures.get("peer");
				assert(target && peer);
				verifyAll(target.before, peer.before, target.read(read), peer.read(read));
				for (const artifacts of [audits, orphanAudits, importOriginals, heads]) {
					const erased = artifacts.get("victim"),
						untouched = artifacts.get("peer");
					assert(erased && untouched);
					const file = Bun.file(erased.path);
					assert.equal((await file.exists()) ? await file.text() : "", "");
					assert.equal(await Bun.file(untouched.path).text(), untouched.bytes);
				}
			} finally {
				read.close();
			}
		} finally {
			await closeDbAccessor();
		}
	} else {
		const secondPath = canonicalTranscriptPath(root, "claude-code");
		const peerLine = (await Bun.file(secondPath).text())
			.trimEnd()
			.split("\n")
			.find((line) => line.includes('"agent_id":"peer"'));
		assert(peerLine);
		fileHold = withTranscriptFileLock(secondPath, async () => {
			entered.resolve();
			await release.promise;
		});
		await entered.promise;
		const before = await start(1);
		const read = openConnection(path, { ...options, readonly: true });
		const status = () =>
			read
				.prepare("SELECT job_id, generation, phase, cursor FROM agent_purge_progress WHERE agent_id='victim'")
				.get<{ job_id: string; generation: number; phase: string; cursor: string | null }>();
		const progress = await until("file page committed before transcript rows are erased", () => {
			const p = status();
			const remaining = read
				.prepare("SELECT session_key FROM session_transcripts WHERE agent_id='victim' ORDER BY session_key")
				.all();
			return p?.phase === "transcripts" &&
				p.cursor?.startsWith("purge-transcripts/v2:") &&
				remaining.some((row) => row.session_key === "a-first") &&
				remaining.some((row) => row.session_key === "b-second")
				? p
				: undefined;
		});
		assert.equal(progress.job_id, jobId);
		assert.equal(progress.generation, 1);
		assert((await Bun.file(secondPath).text()).includes('"agent_id":"victim"'));
		await stop("SIGKILL");
		release.resolve();
		await fileHold;
		const after = await start(2);
		assert.notEqual(before, after);
		try {
			const settled = await until("resumed cleanup reaches a terminal phase", () => {
				const p = status();
				return p && (p.phase === "complete" || p.phase === "failed") ? p : undefined;
			}).catch((error) => {
				console.error(
					JSON.stringify({
						lastCheckpoint: status(),
						job: read.prepare("SELECT status, progress_json FROM org_jobs WHERE id=?").get(jobId),
					}),
				);
				throw error;
			});
			assert.equal(settled.job_id, jobId);
			assert.equal(settled.generation, 1);
			assert.notEqual(settled.cursor, progress.cursor);
			assert.equal(await Bun.file(secondPath).text(), `${peerLine}\n`);
			const targetAudit = audits.get("victim"),
				peerAudit = audits.get("peer");
			assert(targetAudit && peerAudit);
			const targetFile = Bun.file(targetAudit.path);
			assert.equal(
				(await targetFile.exists()) ? await targetFile.text() : "",
				"",
				"Target capture audit bytes remained",
			);
			assert.equal(await Bun.file(peerAudit.path).text(), peerAudit.bytes);
			console.log(JSON.stringify({ captureOnlyPhase: settled.phase }));
			const targetOrphan = orphanAudits.get("victim"),
				peerOrphan = orphanAudits.get("peer");
			assert(targetOrphan && peerOrphan);
			const targetOrphanFile = Bun.file(targetOrphan.path);
			assert.equal(
				(await targetOrphanFile.exists()) ? await targetOrphanFile.text() : "",
				"",
				"Capture-only audit bytes remained",
			);
			assert.equal(await Bun.file(peerOrphan.path).text(), peerOrphan.bytes);
			assert.deepEqual(read.prepare("SELECT id FROM transcript_capture_jobs ORDER BY id").all(), [
				{ id: "peer-audit" },
				{ id: "peer-orphan" },
			]);
			assert.deepEqual(
				read.prepare("SELECT agent_id, session_key FROM session_transcripts ORDER BY agent_id,session_key").all(),
				[
					{ agent_id: "peer", session_key: "a-first" },
					{ agent_id: "peer", session_key: "b-second" },
				],
			);
			assert.deepEqual(read.prepare("SELECT id FROM memories WHERE id IN ('peer-mem','victim-mem')").all(), [
				{ id: "peer-mem" },
			]);
			assert.deepEqual(read.prepare("SELECT id FROM documents WHERE id IN ('peer-doc','victim-doc')").all(), [
				{ id: "peer-doc" },
			]);
			assert.deepEqual(read.prepare("SELECT id FROM memory_jobs WHERE id IN ('peer-job','victim-job')").all(), [
				{ id: "peer-job" },
			]);
			const job = read
				.prepare("SELECT status, json_extract(progress_json,'$.resumePhase') AS resumePhase FROM org_jobs WHERE id=?")
				.get(jobId);
			console.log(JSON.stringify({ before, after, progress, settled, job }));
			const targetOriginal = importOriginals.get("victim"),
				peerOriginal = importOriginals.get("peer");
			assert(targetOriginal && peerOriginal);
			assert.equal(await Bun.file(targetOriginal.path).exists(), false, "Target managed original remains");
			assert.equal(await Bun.file(peerOriginal.path).text(), peerOriginal.bytes);
			assert.equal(
				read.prepare("SELECT reserved_bytes FROM source_import_capacity WHERE id=1").get()?.reserved_bytes,
				7,
			);
			const retained: string[] = [];
			for (const [table, peer] of controls) {
				assert.deepEqual(read.prepare(`SELECT * FROM ${table} WHERE agent_id='peer'`).all(), peer);
				if (read.prepare(`SELECT 1 FROM ${table} WHERE agent_id='victim' LIMIT 1`).get()) retained.push(table);
			}
			assert.deepEqual(retained, []);
			for (const table of [
				"memory_history",
				"memory_hints",
				"embeddings_staging",
				"memory_artifacts",
				"source_lifecycle_state",
			]) {
				assert.equal(
					read.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id='victim'`).get()?.n,
					0,
					`${table} retained target data`,
				);
				assert.equal(
					read.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id='peer'`).get()?.n,
					1,
					`${table} lost peer data`,
				);
			}
			for (const table of ["board_threads", "board_posts"]) {
				assert.deepEqual(
					read.prepare(`SELECT author_agent_id FROM ${table} ORDER BY author_agent_id`).all(),
					[{ author_agent_id: "peer" }],
					`${table} target/peer separation`,
				);
			}
			assert.equal(read.prepare("SELECT COUNT(*) AS n FROM fts_shard_keys WHERE agent_id='victim'").get()?.n, 0);
			assert(
				(read.prepare("SELECT COUNT(*) AS n FROM fts_shard_keys WHERE agent_id='peer'").get<{ n: number }>()?.n ?? 0) >
					0,
			);
			const targetHead = heads.get("victim"),
				peerHead = heads.get("peer");
			assert(targetHead && peerHead);
			assert.equal(await Bun.file(peerHead.path).text(), peerHead.bytes);
			{
				assert.equal(settled.phase, "complete", "Startup resumed real cleanup, but whole-agent purge did not complete");
				assert.equal(await Bun.file(targetHead.path).exists(), false);
				for (const table of ["memory_md_heads", "memory_head_revisions"])
					assert.deepEqual(read.prepare(`SELECT agent_id FROM ${table} ORDER BY agent_id`).all(), [
						{ agent_id: "peer" },
					]);
				const scoped = read
					.prepare(
						"SELECT t.name FROM pragma_table_list t WHERE t.schema='main' AND t.type='table' AND EXISTS(SELECT 1 FROM pragma_table_info(t.name) c WHERE c.name='agent_id') ORDER BY t.name",
					)
					.all<{ name: string }>();
				const residue = scoped.flatMap(({ name }) => {
					assert(/^[a-z0-9_]+$/.test(name));
					const n = read.prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE agent_id='victim'`).get<{ n: number }>()?.n;
					return n ? [{ name, n }] : [];
				});
				console.log(JSON.stringify({ victimScopedResidue: residue }));
				assert.deepEqual(
					residue,
					[
						{ name: "agent_purge_progress", n: 1 },
						{ name: "audit_events", n: 1 },
					],
					"Only the fence and content-free audit may remain",
				);
			}
		} finally {
			read.close();
		}
	}
} finally {
	release.resolve();
	if (fileHold) await fileHold;
	try {
		await stop("SIGTERM");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
