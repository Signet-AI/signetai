import {
	identifier,
	missingClassificationAudienceSql,
	inFlightClassificationLabelsSql,
	classificationLabelsForJobsSql,
	type ScopeSource,
} from "@signet/core-binding";
export {
	classificationJobTargetIndexSql,
	inFlightClassificationSql,
	inFlightClassificationLabelsSql,
	inFlightClassificationJobsSql,
	classificationLabelsForJobsSql,
	readAdmissionKeySql,
} from "@signet/core-binding";
export type AgentReach =
	| { readonly kind: "all" }
	| { readonly kind: "own"; readonly agentId: string }
	| { readonly kind: "shared"; readonly agentId: string }
	| { readonly kind: "group"; readonly agentId: string; readonly group: string };
export interface ReadScope {
	readonly organizationMode?: boolean;
	readonly reach: AgentReach;
	readonly inFlightUserId?: string;
	readonly compartments: "all" | readonly number[];
	readonly projects: readonly string[] | null;
	readonly source?: ScopeSource;
}
const REACH_KINDS: ReadonlySet<string> = new Set(["all", "own", "shared", "group"]);
function field(value: object, key: string): unknown {
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}
function validReach(value: unknown): value is AgentReach {
	if (typeof value !== "object" || value === null) return false;
	const kind = field(value, "kind");
	if (typeof kind !== "string" || !REACH_KINDS.has(kind)) return false;
	if (kind === "all") return true;
	const agentId = field(value, "agentId");
	if (typeof agentId !== "string" || agentId.length === 0) return false;
	return kind !== "group" || typeof field(value, "group") === "string";
}
function validCompartments(value: unknown): value is ReadScope["compartments"] {
	return (
		value === "all" ||
		(Array.isArray(value) &&
			value.every((entry) => typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0))
	);
}
function validProjects(value: unknown): value is ReadScope["projects"] {
	return value === null || (Array.isArray(value) && value.every((entry) => typeof entry === "string"));
}
export function isReadScope(value: unknown): value is ReadScope {
	if (typeof value !== "object" || value === null) return false;
	const inFlightUserId = field(value, "inFlightUserId");
	return (
		validReach(field(value, "reach")) &&
		validCompartments(field(value, "compartments")) &&
		validProjects(field(value, "projects")) &&
		(inFlightUserId === undefined || typeof inFlightUserId === "string")
	);
}
export function requireReadScope<T>(value: T): T & ReadScope {
	if (!isReadScope(value)) throw new Error("read scope required");
	return value;
}
export function usesAdmissionShards(scope: ReadScope): boolean {
	return scope.organizationMode === true || scope.inFlightUserId !== undefined;
}
export function localAllReadScope(reach: AgentReach): ReadScope {
	if (!validReach(reach)) throw new Error("read scope required");
	return {
		reach,
		compartments: "all",
		projects: null,
		source: {
			reader: { principal: { kind: "local" }, requestedReach: reach, projects: null, now: new Date().toISOString() },
		},
	};
}

export const CLASSIFICATION_JOB_TARGET_INDEX = "idx_org_jobs_classification_target";

function readLabelsSql(alias: string): string {
	const row = identifier(alias);
	return `SELECT classification_id AS label FROM compartment_members WHERE compartment_id=${row}.compartment_id UNION SELECT value FROM json_each(${inFlightClassificationLabelsSql(row)})`;
}
function visibilityReachSql(alias: string): string {
	const visibility = `COALESCE(${identifier(alias)}.visibility,'global')`;
	return `(CASE WHEN ${visibility}='archived' THEN 0 WHEN ${visibility}='global' THEN 2 ELSE 1 END)`;
}
export function readAudienceCoversSql(covered: string, covering: string): string {
	const a = identifier(covered);
	const h = identifier(covering);
	return `(${visibilityReachSql(a)}=0 OR (${a}.agent_id IS ${h}.agent_id AND ${visibilityReachSql(h)}>=${visibilityReachSql(a)} AND (${a}.project IS NULL OR ${a}.project=${h}.project) AND NOT EXISTS(SELECT 1 FROM (${readLabelsSql(h)}) _covering_label WHERE _covering_label.label NOT IN (${readLabelsSql(a)}))))`;
}
export function readScopeSql(
	alias: string,
	scope: ReadScope,
	cols?: {
		agent?: string;
		compartment?: string;
		project?: string;
		visibility?: string | null;
		checkpoint?: boolean;
		current?: boolean;
		memory?: string | null;
		session?: string | null;
		source?: string | null;
		inFlightJobs?: string;
	},
): { sql: string; args: (string | number)[] } {
	requireReadScope(scope);
	const prefix = alias ? `${identifier(alias)}.` : "";
	const col = (name: string) => `${prefix}${identifier(name)}`;
	const agent = col(cols?.agent ?? "agent_id");
	const compartment = col(cols?.compartment ?? "compartment_id");
	const project = col(cols?.project ?? "project");
	const visibility = cols?.visibility === null ? null : col(cols?.visibility ?? "visibility");
	const args: (string | number)[] = [];
	const clauses: string[] = [];
	const reach = scope.reach;
	if (reach.kind === "all") {
		const active = `${agent} IN (SELECT id FROM agents WHERE archived_at IS NULL)`;
		clauses.push(
			cols?.checkpoint
				? `(${active} OR (${agent} IS NULL AND EXISTS(SELECT 1 FROM session_transcripts t WHERE t.session_key=${col("session_key")}) AND NOT EXISTS(SELECT 1 FROM (SELECT agent_id FROM session_transcripts WHERE session_key=${col("session_key")} UNION SELECT agent_id FROM session_claims WHERE session_key=${col("session_key")}) owners LEFT JOIN agents a ON a.id=owners.agent_id WHERE a.id IS NULL OR a.archived_at IS NOT NULL)))`
				: active,
		);
	} else if (!visibility && (reach.kind === "shared" || reach.kind === "group")) {
		clauses.push(`${agent} = ?`);
		args.push(reach.agentId);
	} else if (reach.kind === "shared") {
		if (!visibility) throw new Error("shared reach requires visibility");
		clauses.push(`(${visibility} = 'global' OR ${agent} = ?)`);
		args.push(reach.agentId);
	} else if (reach.kind === "group") {
		clauses.push(
			visibility
				? `((${visibility} = 'global' AND ${agent} IN (SELECT id FROM agents WHERE policy_group = ?)) OR ${agent} = ?)`
				: `(${agent} IN (SELECT id FROM agents WHERE policy_group = ?) OR ${agent} = ?)`,
		);
		args.push(reach.group, reach.agentId);
	} else {
		clauses.push(`${agent} = ?`);
		args.push(reach.agentId);
	}
	if (visibility) clauses.push(`COALESCE(${visibility},'global') != 'archived'`);
	if (scope.compartments !== "all") {
		for (const c of scope.compartments) if (!Number.isSafeInteger(c) || c < 1) throw new Error("Invalid compartment");
		clauses.push(
			scope.compartments.length
				? `(${compartment} IS NULL OR ${compartment} IN (${scope.compartments.map(() => "?").join(",")}))`
				: `${compartment} IS NULL`,
		);
		args.push(...scope.compartments);
	}
	if (scope.projects !== null) {
		clauses.push(scope.projects.length ? `${project} IN (${scope.projects.map(() => "?").join(",")})` : "0");
		args.push(...scope.projects);
	}
	if (scope.inFlightUserId) {
		const labels = cols?.inFlightJobs
			? classificationLabelsForJobsSql(alias, cols.inFlightJobs)
			: inFlightClassificationLabelsSql(alias, cols);
		clauses.push(
			`NOT EXISTS(SELECT 1 FROM json_each(${labels}) _read_classification WHERE ${missingClassificationAudienceSql("_read_classification.value")})`,
		);
		args.push(scope.inFlightUserId, scope.inFlightUserId);
	}
	if (cols?.current) {
		const target = readScopeSql("_readable_superseder", { ...scope, compartments: "all" });
		const held = scope.compartments === "all" ? [] : scope.compartments;
		const labelClosure =
			scope.compartments === "all"
				? ""
				: ` AND (_readable_superseder.compartment_id IS NULL OR NOT EXISTS(SELECT 1 FROM compartment_members _superseder_label WHERE _superseder_label.compartment_id=_readable_superseder.compartment_id AND _superseder_label.classification_id NOT IN (SELECT _held_label.classification_id FROM compartment_members _held_label WHERE _held_label.compartment_id IN (${held.map(() => "?").join(",") || "NULL"}))))`;
		clauses.push(
			`(${col("superseded_by")} IS NULL OR NOT EXISTS(SELECT 1 FROM memories _readable_superseder WHERE _readable_superseder.id=${col("superseded_by")}${target.sql}${labelClosure}))`,
		);
		args.push(...target.args, ...held);
	}
	return { sql: clauses.map((c) => ` AND ${c}`).join(""), args };
}
