import type { ReadScope } from "../../recall/scope/read-scope";
import { knowledgeReadOwner } from "./hygiene";
import { SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES } from "@signet/core";
import type { DbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { ownerReadAll, ownerReadOne } from "../../db/owner/sql";
import { classifyEntityQuality, normalizeEntityName } from "./entity-quality";
import { getOntologyClaimEvidence } from "../claims/evidence";

const GENERIC_ASPECT_NAMES = ["profile", "details", "general", "information"] as const;

interface ClaimPathRow {
	readonly entity: string;
	readonly agentId: string;
	readonly aspect: string;
	readonly groupKey: string;
	readonly claimKey: string;
}

interface EntityRow {
	readonly id: string;
	readonly name: string;
	readonly canonicalName: string;
	readonly entityType: string;
}

export interface DreamingQualityIssue {
	readonly id: string;
	readonly name: string;
	readonly reason: string;
}

export interface DreamingQualityReport {
	readonly agentId: string;
	readonly citationCoverage: {
		readonly totalClaimValues: number;
		readonly valuesWithResolvedEpisodicQuote: number;
		readonly unaddressableClaimValues: number;
		readonly unresolvedClaimPaths: number;
		readonly rate: number | null;
	};
	readonly graphGarbageRate: {
		readonly totalEntities: number;
		readonly garbageEntities: number;
		readonly rate: number | null;
		readonly examples: readonly DreamingQualityIssue[];
	};
	readonly structureQuality: {
		readonly totalEntities: number;
		readonly unknownEntityTypes: number;
		readonly unknownEntityTypeRate: number | null;
		readonly totalAspects: number;
		readonly profileAspects: number;
		readonly profileAspectRate: number | null;
		readonly genericAspects: number;
		readonly genericAspectRate: number | null;
	};
}

function isResolvedEpisodicQuote(item: {
	readonly found: boolean;
	readonly kind: string;
	readonly reference: unknown;
}): boolean {
	if (!item.found || !["memory", "memory_artifact", "session_transcript"].includes(item.kind)) return false;
	if (!item.reference || typeof item.reference !== "object" || Array.isArray(item.reference)) return false;
	const quote = (item.reference as Record<string, unknown>).quote;
	return typeof quote === "string" && quote.trim().length > 0;
}

function qualityIssues(rows: readonly EntityRow[]): readonly DreamingQualityIssue[] {
	const canonicalNames = new Set(rows.map((row) => row.canonicalName));
	return rows.flatMap((row) => {
		const quality = classifyEntityQuality(row.name, row.entityType);
		if (!quality.ok) return [{ id: row.id, name: row.name, reason: quality.reason ?? "invalid_entity" }];
		const normalized = normalizeEntityName(row.name);
		const possessiveBase = normalized.endsWith("'s") ? normalized.slice(0, -2).trim() : null;
		return possessiveBase && canonicalNames.has(possessiveBase)
			? [{ id: row.id, name: row.name, reason: "possessive_duplicate" }]
			: [];
	});
}
export async function getDreamingQualityReport(
	accessor: DbAccessor,
	agentId: string,
	readScope?: ReadScope,
): Promise<DreamingQualityReport> {
	const rawOwner = await getDbOwnerForAccessor(accessor);
	const owner = readScope ? await knowledgeReadOwner(rawOwner, readScope) : rawOwner;
	const agentFilter = (alias: string) => (readScope?.reach.kind === "all" ? "? IS NOT NULL" : `${alias}.agent_id = ?`);
	const topologyPlaceholders = SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES.map(() => "?").join(", ");
	const semanticFilter = `NOT (e.entity_type IN (${topologyPlaceholders}) OR (e.entity_type = 'source' AND e.source_root IS NOT NULL))`;
	const claimPaths = await ownerReadAll<ClaimPathRow>(
		owner,
		`SELECT DISTINCT ea.agent_id AS agentId, e.name AS entity, asp.canonical_name AS aspect,
		        COALESCE(ea.group_key, 'general') AS groupKey, ea.claim_key AS claimKey
		 FROM entity_attributes ea
		 JOIN entity_aspects asp ON asp.id = ea.aspect_id AND asp.agent_id = ea.agent_id
		 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = ea.agent_id
		 WHERE ${agentFilter("ea")} AND ea.status = 'active'
		   AND TRIM(COALESCE(ea.claim_key, '')) <> ''
		   AND ${semanticFilter}`,
		[agentId, ...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES],
		{ operation: "dreaming.quality-claim-paths", workloadClass: "foreground" },
	);
	const claimCounts = await ownerReadOne<{
		readonly totalClaimValues: number;
		readonly unaddressableClaimValues: number | null;
	}>(
		owner,
		`SELECT COUNT(*) AS totalClaimValues,
		        SUM(CASE WHEN TRIM(COALESCE(ea.claim_key, '')) = '' THEN 1 ELSE 0 END) AS unaddressableClaimValues
		 FROM entity_attributes ea
		 JOIN entity_aspects asp ON asp.id = ea.aspect_id AND asp.agent_id = ea.agent_id
		 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = ea.agent_id
		 WHERE ${agentFilter("ea")} AND ea.status = 'active' AND ${semanticFilter}`,
		[agentId, ...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES],
		{ operation: "dreaming.quality-claim-counts", workloadClass: "foreground" },
	);
	const entities = await ownerReadAll<EntityRow>(
		owner,
		`SELECT id, name, canonical_name AS canonicalName, entity_type AS entityType
		 FROM entities e
		 WHERE ${agentFilter("e")} AND COALESCE(e.status, 'active') = 'active' AND ${semanticFilter}`,
		[agentId, ...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES],
		{ operation: "dreaming.quality-entities", workloadClass: "foreground" },
	);
	const structure = await ownerReadOne<{
		readonly totalEntities: number;
		readonly unknownEntityTypes: number | null;
		readonly totalAspects: number;
		readonly profileAspects: number | null;
		readonly genericAspects: number | null;
	}>(
		owner,
		`SELECT COUNT(DISTINCT e.id) AS totalEntities,
		        COUNT(DISTINCT CASE WHEN LOWER(TRIM(e.entity_type)) IN ('', 'unknown') THEN e.id END) AS unknownEntityTypes,
		        COUNT(asp.id) AS totalAspects,
		        SUM(CASE WHEN LOWER(TRIM(asp.canonical_name)) = 'profile' THEN 1 ELSE 0 END) AS profileAspects,
		        SUM(CASE WHEN LOWER(TRIM(asp.canonical_name)) IN (${GENERIC_ASPECT_NAMES.map(() => "?").join(", ")}) THEN 1 ELSE 0 END) AS genericAspects
		 FROM entities e
		 LEFT JOIN entity_aspects asp
		   ON asp.entity_id = e.id
		  AND asp.agent_id = e.agent_id
		  AND COALESCE(asp.status, 'active') = 'active'
		 WHERE ${agentFilter("e")} AND COALESCE(e.status, 'active') = 'active' AND ${semanticFilter}`,
		[...GENERIC_ASPECT_NAMES, agentId, ...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES],
		{ operation: "dreaming.quality-structure", workloadClass: "foreground" },
	);
	if (claimCounts === null || structure === null) throw new Error("Dreaming quality query returned no aggregate row");
	const totalClaimValues = Number(claimCounts.totalClaimValues);
	const unaddressableClaimValues = Number(claimCounts.unaddressableClaimValues ?? 0);
	const structureQuality = {
		totalEntities: Number(structure.totalEntities),
		unknownEntityTypes: Number(structure.unknownEntityTypes ?? 0),
		unknownEntityTypeRate:
			Number(structure.totalEntities) === 0
				? null
				: Number(structure.unknownEntityTypes ?? 0) / Number(structure.totalEntities),
		totalAspects: Number(structure.totalAspects),
		profileAspects: Number(structure.profileAspects ?? 0),
		profileAspectRate:
			Number(structure.totalAspects) === 0
				? null
				: Number(structure.profileAspects ?? 0) / Number(structure.totalAspects),
		genericAspects: Number(structure.genericAspects ?? 0),
		genericAspectRate:
			Number(structure.totalAspects) === 0
				? null
				: Number(structure.genericAspects ?? 0) / Number(structure.totalAspects),
	};

	let valuesWithResolvedEpisodicQuote = 0;
	let unresolvedClaimPaths = 0;
	for (const path of claimPaths) {
		for (let offset = 0; ; offset += 200) {
			try {
				const claimEvidence = await getOntologyClaimEvidence(
					accessor,
					{
						agentId: path.agentId,
						entity: path.entity,
						aspect: path.aspect,
						group: path.groupKey,
						claim: path.claimKey,
						status: "active",
						limit: 200,
						offset,
					},
					readScope,
				);
				for (const item of claimEvidence.items) {
					if (item.evidence.some(isResolvedEpisodicQuote)) valuesWithResolvedEpisodicQuote++;
				}
				if (claimEvidence.items.length < 200) break;
			} catch {
				unresolvedClaimPaths++;
				break;
			}
		}
	}

	const garbage = qualityIssues(entities);
	return {
		agentId,
		citationCoverage: {
			totalClaimValues,
			valuesWithResolvedEpisodicQuote,
			unaddressableClaimValues,
			unresolvedClaimPaths,
			rate: totalClaimValues === 0 ? null : valuesWithResolvedEpisodicQuote / totalClaimValues,
		},
		graphGarbageRate: {
			totalEntities: entities.length,
			garbageEntities: garbage.length,
			rate: entities.length === 0 ? null : garbage.length / entities.length,
			examples: garbage.slice(0, 50),
		},
		structureQuality,
	};
}
