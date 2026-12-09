const EVERYONE_GROUP_ID = "everyone";
const NAME = "Everyone";
import type { MigrationDb } from "./contract";
export function installPersonIdentityOwner(db: MigrationDb): void {
	db.exec(`CREATE VIEW IF NOT EXISTS person_identity_grants AS
		SELECT a.id AS agent_id,u.id AS user_id,u.display_name || ' (' || u.username || ')' AS name
		FROM agents a JOIN users u ON u.status='active'
		WHERE a.archived_at IS NULL AND (
			a.kind='organization' OR (a.kind='personal' AND a.owner_user_id=u.id)
			OR (a.kind='team' AND EXISTS(SELECT 1 FROM group_members m JOIN groups g ON g.id=m.group_id
				WHERE m.user_id=u.id AND m.group_id=a.owner_group_id))
			OR (a.kind='legacy' AND (u.role='admin' OR EXISTS(SELECT 1 FROM api_keys k
				WHERE k.user_id=u.id AND k.agent_id=a.id AND k.revoked_at IS NULL
				AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))))
		)`);
	const project = (scope: string): string => `
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE ${scope}
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE ${scope})
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	`;
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='identity_person_users_insert'").get()) {
		db.exec(`DELETE FROM evidence_citations WHERE derived_kind='entity' AND derived_id IN (SELECT id FROM entities WHERE person_user_id IS NOT NULL);
			UPDATE entities SET compartment_id=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
			name=COALESCE((SELECT display_name || ' (' || username || ')' FROM users WHERE id=person_user_id),'Unknown user (' || person_user_id || ')'),
			canonical_name='person:' || person_user_id,entity_type='person',description=NULL,embedding=NULL,mentions=0,
			pinned=0,pinned_at=NULL,last_synthesized_at=NULL,community_id=NULL,source_id=NULL,source_kind=NULL,source_path=NULL,source_root=NULL
			WHERE person_user_id IS NOT NULL;`);
	}
	db.exec(project("1"));
	for (const [table, key, predicate, columns] of [
		["users", "id", "user_id", "id,username,display_name,role,status"],
		["agents", "id", "agent_id", "id,kind,owner_user_id,owner_group_id,archived_at"],
		["group_members", "user_id", "user_id", "group_id,user_id"],
		["api_keys", "user_id", "user_id", "user_id,agent_id,revoked_at,expires_at"],
		["groups", "id", "agent_id IN (SELECT id FROM agents WHERE owner_group_id", "id"],
	] as const) {
		for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
			const refs =
				operation === "INSERT"
					? [`NEW.${key}`]
					: operation === "DELETE"
						? [`OLD.${key}`]
						: [`NEW.${key}`, `OLD.${key}`];
			const scope = table === "groups" ? `${predicate} IN (${refs.join(",")}))` : `${predicate} IN (${refs.join(",")})`;
			if (operation === "UPDATE") db.exec(`DROP TRIGGER IF EXISTS identity_person_${table}_update`);
			db.exec(
				`CREATE TRIGGER IF NOT EXISTS identity_person_${table}_${operation.toLowerCase()} AFTER ${operation}${operation === "UPDATE" ? ` OF ${columns}` : ""} ON ${table} BEGIN ${project(scope)} END;`,
			);
		}
	}
}

export function installOrganizationHeadFences(db: MigrationDb): void {
	db.exec(`
		DROP TRIGGER IF EXISTS dreaming_passes_head_fence_ai;
		CREATE TRIGGER dreaming_passes_head_fence_ai AFTER INSERT ON dreaming_passes WHEN NEW.mode = 'incremental-content' BEGIN
			INSERT OR IGNORE INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at,is_current)
				SELECT NEW.agent_id,'','',0,datetime('now'),0 WHERE NEW.compartment_id IS NULL;
			UPDATE dreaming_passes SET head_base_revision = CASE WHEN NEW.compartment_id IS NULL
				THEN (SELECT revision FROM memory_md_heads WHERE agent_id=NEW.agent_id)
				ELSE COALESCE((SELECT MAX(revision) FROM memory_head_revisions WHERE agent_id=NEW.agent_id AND compartment_id IS NEW.compartment_id),0) END WHERE id=NEW.id;
		END;
	`);
	for (const table of ["memories", "memory_artifacts", "session_transcripts", "session_summaries"]) {
		const subset = (
			row: string,
			label: string,
		) => `(${row}.compartment_id IS NULL OR (${label} IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=${row}.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=${label} AND audience.classification_id=evidence.classification_id))))`;
		for (const operation of ["UPDATE", "DELETE"]) {
			const suffix = operation === "UPDATE" ? "au" : "ad";
			const agents = operation === "UPDATE" ? "(OLD.agent_id,NEW.agent_id)" : "(OLD.agent_id)";
			const globalMemory =
				operation === "UPDATE"
					? "(COALESCE(OLD.visibility,'global')='global' OR COALESCE(NEW.visibility,'global')='global')"
					: "COALESCE(OLD.visibility,'global')='global'";
			const publicAgents =
				table === "memories"
					? `(agent_id IN ${agents} OR (${globalMemory} AND (agent_id IN (SELECT id FROM agents WHERE read_policy='shared') OR agent_id IN (SELECT id FROM agents WHERE read_policy='group' AND policy_group IN (SELECT policy_group FROM agents WHERE id IN ${agents})))) )`
					: `agent_id IN ${agents}`;
			const visible =
				operation === "UPDATE"
					? "(OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL)"
					: "OLD.compartment_id IS NULL";
			const revisionVisible =
				operation === "UPDATE"
					? `(${subset("OLD", "memory_head_revisions.compartment_id")} OR ${subset("NEW", "memory_head_revisions.compartment_id")})`
					: subset("OLD", "memory_head_revisions.compartment_id");
			const passVisible =
				operation === "UPDATE"
					? `(${subset("OLD", "dreaming_passes.compartment_id")} OR ${subset("NEW", "dreaming_passes.compartment_id")})`
					: subset("OLD", "dreaming_passes.compartment_id");
			const contentChanged =
				table === "memories"
					? "OLD.content IS NOT NEW.content OR OLD.superseded_by IS NOT NEW.superseded_by OR OLD.stale_at IS NOT NEW.stale_at OR OLD.is_deleted IS NOT NEW.is_deleted OR OLD.visibility IS NOT NEW.visibility OR OLD.scope IS NOT NEW.scope OR OLD.memory_kind IS NOT NEW.memory_kind"
					: table === "memory_artifacts"
						? "OLD.content IS NOT NEW.content OR OLD.is_deleted IS NOT NEW.is_deleted"
						: table === "session_transcripts"
							? "(OLD.completed_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.completed_at IS NULL))"
							: "(OLD.content IS NOT NEW.content OR OLD.source_ref IS NOT NEW.source_ref OR OLD.source_type IS NOT NEW.source_type OR OLD.depth IS NOT NEW.depth)";
			const changed =
				operation === "UPDATE"
					? ` WHEN ${table === "session_summaries" ? "(OLD.depth=0 OR NEW.depth=0) AND" : ""} (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR ${contentChanged})`
					: table === "session_summaries"
						? " WHEN OLD.depth=0"
						: "";
			db.exec(`DROP TRIGGER IF EXISTS ${table}_head_freshness_${suffix};
				CREATE TRIGGER ${table}_head_freshness_${suffix} AFTER ${operation} ON ${table}${changed} BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE ${publicAgents} AND ${visible};
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN ${agents} AND ${revisionVisible};
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN ${agents} AND ${passVisible};
				END;`);
		}
	}
}

export function seedEveryoneTeam(db: MigrationDb): void {
	const now = new Date().toISOString();
	const taken = db.prepare("SELECT id FROM groups WHERE name=? AND id<>?").get(NAME, EVERYONE_GROUP_ID);
	if (taken) {
		let suffix = 2;
		while (db.prepare("SELECT 1 FROM groups WHERE name=?").get(`${NAME} (${suffix})`)) suffix += 1;
		db.prepare("UPDATE groups SET name=?,updated_at=? WHERE id=?").run(`${NAME} (${suffix})`, now, String(taken.id));
	}
	db.prepare(
		"INSERT INTO groups (id,name,description,managed_by,idp_group,created_at,updated_at) VALUES (?,?,NULL,'signet',NULL,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,managed_by='signet',idp_group=NULL,updated_at=excluded.updated_at WHERE groups.name IS NOT excluded.name OR groups.managed_by<>'signet' OR groups.idp_group IS NOT NULL",
	).run(EVERYONE_GROUP_ID, NAME, now, now);
	db.prepare(
		"DELETE FROM group_members WHERE group_id=? AND user_id NOT IN (SELECT id FROM users WHERE status='active')",
	).run(EVERYONE_GROUP_ID);
	db.prepare(
		"UPDATE group_members SET role='member',managed_by='signet' WHERE group_id=? AND (role<>'member' OR managed_by<>'signet')",
	).run(EVERYONE_GROUP_ID);
	db.prepare(
		"INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT ?,id,'member','signet',COALESCE(created_at,?) FROM users WHERE status='active'",
	).run(EVERYONE_GROUP_ID, now);
}
