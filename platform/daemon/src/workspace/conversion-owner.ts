import { z } from "zod";
import type { DbOwnerStatement } from "../db/owner/protocol";
import { dbOwnerQuery } from "../db/owner/runtime";
import {
	abandonPreparedConversionStatements,
	auditStatement,
	IdentityError,
	organizationQuery,
	organizationWrite,
	statement,
	voidPasswordResetStatements,
} from "../auth/organization-store";
import { rearmClassificationJob } from "../memory/classifications/classifications";

export const CONVERSION_KIND = "workspace_conversion";
export const CONVERSION_PHASES = [
	"prepared",
	"committed",
	"credentials_stored",
	"files_relocated",
	"cutover",
	"labeling",
	"complete",
	"reverting",
	"reverted",
] as const;
export type ConversionPhase = (typeof CONVERSION_PHASES)[number];
export const LOCAL_DEFAULT_AGENT = "default";
const EVIDENCE_TABLES = ["memories", "session_transcripts", "memory_artifacts"] as const;
const LABELING_KINDS = "('classify','classify-preparing','classify-cancelling')";
const UNLABELING_SQL = "kind='unclassify' AND json_extract(params_json,'$.actor.credential')='conversion-revert:'||?";
function conversionJobs(conversionJobId: string, remove: boolean): { readonly sql: string; readonly args: string[] } {
	return remove ? { sql: UNLABELING_SQL, args: [conversionJobId] } : { sql: `kind IN ${LABELING_KINDS}`, args: [] };
}

export const conversionFileSchema = z.object({
	name: z.string(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const conversionProgressSchema = z.object({
	phase: z.enum(CONVERSION_PHASES),
	snapshot: z.string().nullable(),
	claimantId: z.string().nullable(),
	organizationAgentId: z.string().nullable(),
	classificationId: z.string().nullable(),
	sessionId: z.string().nullable(),
	deviceId: z.string().nullable(),
	keyIds: z.array(z.string()),
	assignedLegacyKeyIds: z.array(z.string()),
	revokedLegacyKeyIds: z.array(z.string()),
	convertedAgentIds: z.array(z.string()),
	files: z.array(conversionFileSchema),
	stubSha256: z.string().nullable(),
	hostFeatures: z.array(z.string()),
	previousHostFeatures: z.string().nullable(),
	controlTokenHash: z.string().nullable(),
	changedFiles: z.array(z.string()),
});
export type ConversionProgress = z.infer<typeof conversionProgressSchema>;

export interface ConversionInventory {
	readonly agents: readonly { id: string; name: string; kind: string }[];
	readonly nullAgentRows: number;
	readonly legacyKeys: number;
	readonly users: number;
}
export interface ConversionJob {
	readonly id: string;
	readonly status: string;
	readonly progress: ConversionProgress;
	readonly error: string | null;
}

function jobRow(row: { id: string; status: string; progress_json: string | null; error: string | null }) {
	return {
		id: row.id,
		status: row.status,
		error: row.error,
		progress: conversionProgressSchema.parse(JSON.parse(row.progress_json ?? "{}")),
	};
}

export async function readConversionJob(jobId: string): Promise<ConversionJob | null> {
	const row = await organizationQuery<{
		id: string;
		status: string;
		progress_json: string | null;
		error: string | null;
	} | null>(
		statement(
			"SELECT id,status,progress_json,error FROM org_jobs WHERE id=? AND kind=?",
			[jobId, CONVERSION_KIND],
			"get",
		),
	);
	return row ? jobRow(row) : null;
}

export async function readLatestConversionJob(): Promise<ConversionJob | null> {
	const row = await organizationQuery<{
		id: string;
		status: string;
		progress_json: string | null;
		error: string | null;
	} | null>(
		statement(
			"SELECT id,status,progress_json,error FROM org_jobs WHERE kind=? AND status<>'cancelled' ORDER BY created_at DESC,id DESC LIMIT 1",
			[CONVERSION_KIND],
			"get",
		),
	);
	return row ? jobRow(row) : null;
}
export async function readOpenConversionJob(): Promise<ConversionJob | null> {
	const row = await organizationQuery<{
		id: string;
		status: string;
		progress_json: string | null;
		error: string | null;
	} | null>(
		statement(
			"SELECT id,status,progress_json,error FROM org_jobs WHERE kind=? AND status IN ('pending','running') ORDER BY created_at DESC LIMIT 1",
			[CONVERSION_KIND],
			"get",
		),
	);
	return row ? jobRow(row) : null;
}

export async function conversionInventory(): Promise<ConversionInventory> {
	const agents = await organizationQuery<{ id: string; name: string; kind: string }[]>(
		statement("SELECT id,name,kind FROM agents WHERE archived_at IS NULL ORDER BY id LIMIT 1001", [], "all"),
	);
	if (agents.length > 1000) throw new Error("conversion_inventory_limit");
	const nullRows = await organizationQuery<{ count: number }>(
		statement(
			`SELECT ${EVIDENCE_TABLES.map((table) => `(SELECT count(*) FROM ${table} WHERE agent_id IS NULL OR agent_id='')`).join("+")} AS count`,
			[],
			"get",
		),
	);
	const legacy = await organizationQuery<{ count: number }>(
		statement(
			"SELECT count(*) AS count FROM api_keys WHERE legacy=1 AND user_id IS NULL AND revoked_at IS NULL",
			[],
			"get",
		),
	);
	const users = await organizationQuery<{ count: number }>(statement("SELECT count(*) AS count FROM users", [], "get"));
	return { agents, nullAgentRows: nullRows.count, legacyKeys: legacy.count, users: users.count };
}

export const CONVERSION_SETTLED_SQL =
	"NOT EXISTS(SELECT 1 FROM organization o JOIN org_jobs j ON j.id=o.conversion_job_id WHERE o.id=1 AND j.kind='workspace_conversion' AND j.status='running')";

export async function requireConversionSettled(): Promise<void> {
	const row = await organizationQuery<{ phase: string } | null>(
		statement(
			"SELECT json_extract(j.progress_json,'$.phase') AS phase FROM organization o JOIN org_jobs j ON j.id=o.conversion_job_id WHERE o.id=1 AND j.kind=? AND j.status='running'",
			[CONVERSION_KIND],
			"get",
		),
	);
	if (row)
		throw new IdentityError(
			409,
			"conversion_labeling",
			"This Signet is still making its existing memory private; invite people once conversion completes",
		);
}
export async function agentIdTaken(id: string): Promise<boolean> {
	return Boolean(
		await organizationQuery(
			statement(
				"SELECT 1 FROM agents WHERE id=?1 UNION ALL SELECT 1 FROM agent_purge_progress WHERE agent_id=?1 LIMIT 1",
				[id],
				"get",
			),
		),
	);
}
export async function classificationNameTaken(name: string): Promise<boolean> {
	return Boolean(await organizationQuery(statement("SELECT 1 FROM classifications WHERE name=?", [name], "get")));
}

export async function createConversionJob(jobId: string, progress: ConversionProgress, inventory: ConversionInventory) {
	const now = new Date().toISOString();
	await organizationWrite(
		[
			{
				...statement(
					`INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_by,created_at,started_at) SELECT ?,?,'running',?,?,NULL,?,? WHERE NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind=? AND status IN ('pending','running')) AND (SELECT claimed_at FROM organization WHERE id=1) IS NULL`,
					[jobId, CONVERSION_KIND, JSON.stringify({ inventory }), JSON.stringify(progress), now, now, CONVERSION_KIND],
				),
				requireChanges: true,
			},
			auditStatement(null, "conversion.prepared", "job", jobId, { agents: inventory.agents.length }),
		],
		409,
	);
}

export function advanceStatement(jobId: string, from: readonly ConversionPhase[], progress: ConversionProgress) {
	return {
		...statement(
			`UPDATE org_jobs SET progress_json=?,error=NULL WHERE id=? AND kind=? AND status='running' AND json_extract(progress_json,'$.phase') IN (${from.map(() => "?").join(",")})`,
			[JSON.stringify(progress), jobId, CONVERSION_KIND, ...from],
		),
		requireChanges: true,
	};
}

export async function advanceConversion(
	jobId: string,
	from: readonly ConversionPhase[],
	progress: ConversionProgress,
	extra: readonly DbOwnerStatement[] = [],
): Promise<void> {
	await organizationWrite(
		[
			advanceStatement(jobId, from, progress),
			...extra,
			auditStatement(null, `conversion.${progress.phase}`, "job", jobId),
		],
		409,
	);
}

export async function finishConversion(jobId: string, progress: ConversionProgress): Promise<void> {
	await organizationWrite(
		[
			{
				...statement(
					"UPDATE org_jobs SET status='complete',progress_json=?,finished_at=?,error=NULL WHERE id=? AND kind=? AND status='running'",
					[JSON.stringify(progress), new Date().toISOString(), jobId, CONVERSION_KIND],
				),
				requireChanges: true,
			},
			auditStatement(null, `conversion.${progress.phase}`, "job", jobId),
		],
		409,
	);
}

export async function recordConversionError(jobId: string, error: string): Promise<void> {
	await organizationWrite([
		statement("UPDATE org_jobs SET error=? WHERE id=? AND kind=?", [error.slice(0, 1000), jobId, CONVERSION_KIND]),
	]);
}

export async function clearConversionError(jobId: string, error: string): Promise<void> {
	await organizationWrite([
		statement("UPDATE org_jobs SET error=NULL WHERE id=? AND kind=? AND error=?", [jobId, CONVERSION_KIND, error]),
	]);
}

export async function abandonPreparedConversion(jobId: string): Promise<void> {
	await organizationWrite(abandonPreparedConversionStatements(jobId, "prepared_again"), 409);
}

export interface CommitPlan {
	readonly jobId: string;
	readonly setupTokenHash: string;
	readonly organizationName: string;
	readonly claimant: {
		readonly id: string;
		readonly username: string;
		readonly displayName: string;
		readonly email: string | null;
		readonly passwordHash: string;
	};
	readonly organizationAgentId: string;
	readonly classification: { readonly id: string; readonly name: string };
	readonly deviceId: string | null;
	readonly deviceName: string;
	readonly sessionStatements: readonly DbOwnerStatement[];
	readonly keyStatements: readonly DbOwnerStatement[];
	readonly legacyKeys: "assign" | "revoke";
	readonly vectorStaged: boolean;
	readonly progress: ConversionProgress;
}

export async function vectorClassificationStaged(): Promise<boolean> {
	const row = await organizationQuery<{ staged: number }>(
		statement(
			"SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='vector_shard_repairs' AND type='table') AND EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('vec_embeddings','vec_embeddings_staging') AND type='table' AND lower(sql) LIKE '%using vec0%') AS staged",
			[],
			"get",
		),
	);
	return row.staged === 1;
}

export async function commitConversion(plan: CommitPlan): Promise<void> {
	const now = new Date().toISOString();
	const claimant = plan.claimant;
	const actor = JSON.stringify({
		userId: claimant.id,
		groupIds: [],
		local: false,
		compliance: false,
		boundAgentId: null,
		allowedProjects: null,
		credential: `conversion:${plan.jobId}`,
	});
	const nullAgentGuard = EVIDENCE_TABLES.map(
		(table) => `NOT EXISTS(SELECT 1 FROM ${table} WHERE agent_id IS NULL OR agent_id='')`,
	).join(" AND ");
	const keyOwnedByClaimant = "(json_extract(scope_json,'$.user') IS NULL OR json_extract(scope_json,'$.user')=?)";
	await organizationWrite(
		[
			{
				...statement(
					`UPDATE org_jobs SET progress_json=? WHERE id=? AND kind=? AND status='running' AND json_extract(progress_json,'$.phase')='prepared' AND ${nullAgentGuard}`,
					[JSON.stringify(plan.progress), plan.jobId, CONVERSION_KIND],
				),
				requireChanges: true,
			},
			{
				...statement(
					"UPDATE organization SET name=?,claimed_at=?,claimed_by=?,setup_token_hash=NULL,password_login=1,require_sso=0,legacy_key_deadline=NULL,organization_agent_id=?,conversion_job_id=?,agent_model='personal',updated_at=? WHERE id=1 AND claimed_at IS NULL AND setup_token_hash=?",
					[plan.organizationName, now, claimant.id, plan.organizationAgentId, plan.jobId, now, plan.setupTokenHash],
				),
				requireChanges: true,
			},
			statement(
				"INSERT INTO users (id,username,email,display_name,role,password_hash,created_at,updated_at) VALUES (?,?,?,?,'admin',?,?,?)",
				[claimant.id, claimant.username, claimant.email, claimant.displayName, claimant.passwordHash, now, now],
			),
			statement(
				`INSERT OR IGNORE INTO agents (id,name,read_policy,created_at,updated_at) SELECT evidence.agent_id,evidence.agent_id,'isolated',?,? FROM (${EVIDENCE_TABLES.map((table) => `SELECT DISTINCT agent_id FROM ${table}`).join(" UNION ")}) evidence WHERE evidence.agent_id IS NOT NULL AND evidence.agent_id<>'' AND NOT EXISTS (SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=evidence.agent_id)`,
				[now, now],
			),
			statement(
				"UPDATE agents SET kind='personal',owner_user_id=?,owner_group_id=NULL,updated_at=? WHERE archived_at IS NULL",
				[claimant.id, now],
			),
			statement(
				"INSERT INTO agents (id,name,read_policy,kind,created_at,updated_at) VALUES (?,?,'isolated','organization',?,?)",
				[plan.organizationAgentId, plan.organizationName, now, now],
			),
			statement(
				"UPDATE users SET personal_agent_id=(SELECT id FROM agents WHERE id=? AND archived_at IS NULL),default_read_agent_id=? WHERE id=?",
				[LOCAL_DEFAULT_AGENT, plan.organizationAgentId, claimant.id],
			),
			statement(
				"INSERT INTO classifications(id,name,color,description,created_by,created_at,updated_at,owner_user_id) VALUES (?,?,NULL,?,?,?,?,?)",
				[
					plan.classification.id,
					plan.classification.name,
					"Private to its owner. Created when this Signet became an organization.",
					claimant.id,
					now,
					now,
					claimant.id,
				],
			),
			statement("INSERT INTO classification_audience VALUES (?,'user',?)", [plan.classification.id, claimant.id]),
			statement("INSERT INTO classification_appliers VALUES (?,'user',?)", [plan.classification.id, claimant.id]),
			statement(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_by,applied_at) SELECT 'agent',id,id,?,?,? FROM agents WHERE kind='personal' AND owner_user_id=? AND archived_at IS NULL",
				[plan.classification.id, claimant.id, now, claimant.id],
			),
			statement(
				`INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) SELECT 'job_'||lower(hex(randomblob(16))),?,'pending',json_object('op','enqueue','id',?,'remove',json('false'),'target',json_object('kind','agent','id',id,'agentId',id),'actor',json(?)),?,? FROM agents WHERE kind='personal' AND owner_user_id=? AND archived_at IS NULL`,
				[
					plan.vectorStaged ? "classify-preparing" : "classify",
					plan.classification.id,
					actor,
					claimant.id,
					now,
					claimant.id,
				],
			),
			...(plan.legacyKeys === "assign"
				? [
						statement(
							`UPDATE api_keys SET user_id=?,legacy=0 WHERE legacy=1 AND user_id IS NULL AND revoked_at IS NULL AND ${keyOwnedByClaimant} AND id IN (SELECT value FROM json_each(?))`,
							[claimant.id, claimant.id, JSON.stringify(plan.progress.assignedLegacyKeyIds)],
						),
					]
				: []),
			statement(
				"UPDATE api_keys SET revoked_at=? WHERE id IN (SELECT value FROM json_each(?)) AND revoked_at IS NULL",
				[now, JSON.stringify(plan.progress.revokedLegacyKeyIds)],
			),
			...(plan.deviceId
				? [
						statement("INSERT INTO devices (id,user_id,name,platform,created_at,last_seen_at) VALUES (?,?,?,?,?,?)", [
							plan.deviceId,
							claimant.id,
							plan.deviceName,
							process.platform,
							now,
							now,
						]),
					]
				: []),
			statement(
				"UPDATE transcript_capture_jobs SET raw_transcript=json_set(raw_transcript,'$.author',json_object('userId',?,'credential',?)) WHERE source_identity >= 'live-turns:' AND source_identity < 'live-turns;' AND json_valid(raw_transcript) AND json_type(raw_transcript,'$.author.userId')='null'",
				[claimant.id, `conversion:${plan.jobId}`],
			),
			...plan.sessionStatements,
			...plan.keyStatements,
			auditStatement(null, "organization.claimed", "organization", "1", {
				userId: claimant.id,
				conversionJobId: plan.jobId,
			}),
			auditStatement(null, "conversion.committed", "job", plan.jobId, {
				organizationAgentId: plan.organizationAgentId,
				classificationId: plan.classification.id,
			}),
		],
		409,
	);
}

export async function legacyKeyPlan(): Promise<{ id: string; user: string | null }[]> {
	return organizationQuery(
		statement(
			"SELECT id,json_extract(scope_json,'$.user') AS user FROM api_keys WHERE legacy=1 AND user_id IS NULL AND revoked_at IS NULL ORDER BY id LIMIT 1001",
			[],
			"all",
		),
	);
}

export async function revokeUnacknowledgedKeys(
	jobId: string,
	from: readonly ConversionPhase[],
	progress: ConversionProgress,
	unacknowledged: readonly string[],
): Promise<void> {
	await advanceConversion(jobId, from, progress, [
		statement("UPDATE api_keys SET revoked_at=? WHERE id IN (SELECT value FROM json_each(?)) AND revoked_at IS NULL", [
			new Date().toISOString(),
			JSON.stringify(unacknowledged),
		]),
	]);
}

export interface LabelingAgent {
	readonly agentId: string;
	readonly status: string;
	readonly labeled: number;
	readonly error: string | null;
}
export interface LabelingState {
	readonly pending: number;
	readonly failed: number;
	readonly complete: number;
	readonly errors: readonly string[];
	readonly agents: readonly LabelingAgent[];
}

export async function snapshotDatabase(target: string): Promise<void> {
	await dbOwnerQuery(
		{ ...statement("VACUUM INTO ?", [target], "all"), readonly: true },
		{ operation: "maintenance.conversion_snapshot", lane: "maintenance", deadlineMs: 600_000 },
	);
}
export async function labelingState(classificationId: string): Promise<LabelingState> {
	const [counts, errors, agents] = await Promise.all([
		organizationQuery<{ pending: number; failed: number; complete: number }>(
			statement(
				`SELECT coalesce(sum(status IN ('pending','running')),0) AS pending,coalesce(sum(status='failed'),0) AS failed,coalesce(sum(status='complete'),0) AS complete FROM org_jobs WHERE kind IN ${LABELING_KINDS} AND json_extract(params_json,'$.id')=?`,
				[classificationId],
				"get",
			),
		),
		organizationQuery<{ error: string }[]>(
			statement(
				`SELECT DISTINCT coalesce(error,'unknown') AS error FROM org_jobs WHERE kind IN ${LABELING_KINDS} AND status='failed' AND json_extract(params_json,'$.id')=? ORDER BY 1 LIMIT 5`,
				[classificationId],
				"all",
			),
		),
		organizationQuery<{ agentId: string; status: string; labeled: number; error: string | null }[]>(
			statement(
				`SELECT json_extract(params_json,'$.target.agentId') AS agentId,status,coalesce(json_extract(progress_json,'$.updated'),0) AS labeled,error FROM org_jobs WHERE kind IN ${LABELING_KINDS} AND json_extract(params_json,'$.id')=? ORDER BY 1 LIMIT 200`,
				[classificationId],
				"all",
			),
		),
	]);
	return {
		...counts,
		errors: errors.map((row) => row.error),
		agents: agents.map((row) => ({ ...row, agentId: String(row.agentId), labeled: Number(row.labeled) })),
	};
}

export async function rearmLabeling(
	classificationId: string,
	conversionJobId: string,
	remove: boolean,
): Promise<number> {
	const owned = conversionJobs(conversionJobId, remove);
	const failed = await organizationQuery<{ id: string }[]>(
		statement(
			`SELECT id FROM org_jobs WHERE ${owned.sql} AND status='failed' AND json_extract(params_json,'$.id')=? ORDER BY id`,
			[...owned.args, classificationId],
			"all",
		),
	);
	for (const job of failed) await rearmClassificationJob(job.id);
	await organizationWrite([
		statement("UPDATE org_jobs SET error=NULL WHERE id=? AND kind=? AND status='running' AND error='labeling_failed'", [
			conversionJobId,
			CONVERSION_KIND,
		]),
	]);
	const count = failed.length;
	if (count > 0)
		await organizationWrite([
			auditStatement(
				null,
				remove ? "conversion.unlabeling_retried" : "conversion.labeling_retried",
				"job",
				conversionJobId,
				{ jobs: count },
			),
		]);
	return count;
}
export async function labelingJobIds(
	classificationId: string,
	conversionJobId: string,
	remove: boolean,
): Promise<string[]> {
	const owned = conversionJobs(conversionJobId, remove);
	const rows = await organizationQuery<{ id: string }[]>(
		statement(
			`SELECT id FROM org_jobs WHERE ${owned.sql} AND status IN ('pending','running') AND json_extract(params_json,'$.id')=? ORDER BY id`,
			[...owned.args, classificationId],
			"all",
		),
	);
	return rows.map((row) => row.id);
}

export async function unlabelingState(
	classificationId: string,
	conversionJobId: string,
): Promise<{ pending: number; failed: number }> {
	return organizationQuery(
		statement(
			`SELECT coalesce(sum(status IN ('pending','running')),0) AS pending,coalesce(sum(status='failed'),0) AS failed FROM org_jobs WHERE ${UNLABELING_SQL} AND json_extract(params_json,'$.id')=?`,
			[conversionJobId, classificationId],
			"get",
		),
	);
}

export async function revertWindowOpen(claimantId: string): Promise<boolean> {
	const row = await organizationQuery<{ open: number }>(
		statement(
			"SELECT (SELECT count(*) FROM users WHERE id<>?)=0 AND NOT EXISTS(SELECT 1 FROM user_invites WHERE used_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM group_members WHERE user_id<>?) AS open",
			[claimantId, claimantId],
			"get",
		),
	);
	return row.open === 1;
}

const REVERT_WINDOW_SQL =
	"(SELECT count(*) FROM users WHERE id<>?)=0 AND NOT EXISTS(SELECT 1 FROM user_invites WHERE used_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM group_members WHERE user_id<>?)";

export async function beginRevert(
	jobId: string,
	progress: ConversionProgress,
	revertProgress: ConversionProgress,
): Promise<void> {
	const claimant = progress.claimantId;
	const classification = progress.classificationId;
	if (!claimant || !classification) throw new Error("conversion_incomplete");
	const now = new Date().toISOString();
	const actor = JSON.stringify({
		userId: null,
		groupIds: [],
		local: true,
		compliance: false,
		boundAgentId: null,
		allowedProjects: null,
		credential: `conversion-revert:${jobId}`,
	});
	await organizationWrite(
		[
			{
				...statement(
					`UPDATE org_jobs SET progress_json=?,status='running',finished_at=NULL WHERE id=? AND kind=? AND json_extract(progress_json,'$.phase') IN ('committed','credentials_stored','files_relocated','cutover','labeling','complete') AND ${REVERT_WINDOW_SQL}`,
					[JSON.stringify(revertProgress), jobId, CONVERSION_KIND, claimant, claimant],
				),
				requireChanges: true,
			},
			statement("UPDATE user_invites SET expires_at=? WHERE used_at IS NULL AND expires_at>?", [now, now]),
			statement(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) SELECT 'job_'||lower(hex(randomblob(16))),'unclassify','pending',json_object('op','enqueue','id',?,'remove',json('true'),'target',json_object('kind','agent','id',target_id,'agentId',agent_id),'actor',json(?)),NULL,? FROM classification_assignments WHERE target_kind='agent' AND classification_id=?",
				[classification, actor, now, classification],
			),
			statement("UPDATE classifications SET archived_at=?,updated_at=? WHERE id=?", [now, now, classification]),
			auditStatement(null, "conversion.reverting", "job", jobId, { claimantId: claimant }),
		],
		409,
	);
}

export async function revertAuthoritySwitched(jobId: string): Promise<boolean> {
	const row = await organizationQuery<{ held: number }>(
		statement("SELECT EXISTS(SELECT 1 FROM organization WHERE id=1 AND conversion_job_id=?) AS held", [jobId], "get"),
	);
	return row.held === 0;
}

export async function switchRevertAuthority(jobId: string, progress: ConversionProgress): Promise<void> {
	const claimant = progress.claimantId;
	const organizationAgent = progress.organizationAgentId;
	const classification = progress.classificationId;
	if (!claimant || !organizationAgent || !classification) throw new Error("conversion_incomplete");
	const now = new Date().toISOString();
	await organizationWrite(
		[
			{
				...statement(
					`UPDATE organization SET claimed_at=NULL,claimed_by=NULL,name=NULL,setup_token_hash=NULL,organization_agent_id=?,conversion_job_id=NULL,updated_at=? WHERE id=1 AND conversion_job_id=? AND ${REVERT_WINDOW_SQL}`,
					[LOCAL_DEFAULT_AGENT, now, jobId, claimant, claimant],
				),
				requireChanges: true,
			},
			statement(
				"UPDATE auth_sessions SET revoked_at=?,revoked_reason='conversion_reverted' WHERE user_id=? AND revoked_at IS NULL",
				[now, claimant],
			),
			statement("UPDATE devices SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", [now, claimant]),
			statement(
				"UPDATE api_keys SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))",
				[now, claimant, JSON.stringify(progress.assignedLegacyKeyIds)],
			),
			statement("UPDATE api_keys SET user_id=NULL,legacy=1 WHERE id IN (SELECT value FROM json_each(?))", [
				JSON.stringify(progress.assignedLegacyKeyIds),
			]),
			statement("UPDATE api_keys SET revoked_at=NULL WHERE id IN (SELECT value FROM json_each(?))", [
				JSON.stringify(progress.revokedLegacyKeyIds),
			]),
			statement(
				"UPDATE agents SET kind='legacy',owner_user_id=NULL,owner_group_id=NULL,updated_at=? WHERE kind='personal' AND owner_user_id=?",
				[now, claimant],
			),
			statement(
				`UPDATE agents SET kind='legacy',archived_at=CASE WHEN ${EVIDENCE_TABLES.map((table) => `NOT EXISTS(SELECT 1 FROM ${table} WHERE agent_id=agents.id)`).join(" AND ")} THEN ? ELSE archived_at END,updated_at=? WHERE id=?`,
				[now, now, organizationAgent],
			),
			statement("UPDATE users SET status='deactivated',deactivated_at=?,updated_at=? WHERE id=?", [now, now, claimant]),
			...voidPasswordResetStatements(null, "The organization was reverted before this email was sent", now),
			statement("UPDATE session_transcripts SET speaker_user_id=NULL WHERE speaker_user_id=?", [claimant]),
			statement(
				`WITH owned AS MATERIALIZED (
				   SELECT j.id, j.compartment_id=(SELECT id FROM compartments WHERE key=?1)
				     AND NOT EXISTS(SELECT 1 FROM session_transcripts s WHERE s.agent_id=j.agent_id
				       AND s.session_key=j.session_key AND s.compartment_id IS NOT NULL) AS relabel
				   FROM transcript_capture_jobs j WHERE j.source_identity >= 'live-turns:' AND j.source_identity < 'live-turns;'
				     AND json_valid(j.raw_transcript) AND json_extract(j.raw_transcript,'$.author.userId')=?2
				 ) UPDATE transcript_capture_jobs AS j SET
				 raw_transcript=json_set(j.raw_transcript,'$.author',json_object('userId',json('null'),'credential','local')),
				 compartment_id=CASE WHEN owned.relabel THEN NULL ELSE j.compartment_id END,
				 status=CASE WHEN owned.relabel AND j.status='processing' THEN 'pending' ELSE j.status END,
				 attempts=CASE WHEN owned.relabel AND j.status='processing' THEN MAX(0,j.attempts-1) ELSE j.attempts END,
				 lease_token=CASE WHEN owned.relabel THEN NULL ELSE j.lease_token END,
				 lease_expires_at=CASE WHEN owned.relabel THEN NULL ELSE j.lease_expires_at END,
				 settled_request_id=CASE WHEN owned.relabel THEN NULL ELSE j.settled_request_id END
				 FROM owned WHERE j.id=owned.id`,
				[classification, claimant],
			),
			auditStatement(null, "conversion.authority_switched", "job", jobId, { claimantId: claimant }),
		],
		409,
	);
}
