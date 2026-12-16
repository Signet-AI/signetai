import { z } from "zod";

export const workloadStep = z.discriminatedUnion("op", [
	z.object({ op: z.literal("exec"), sql: z.string() }),
	z.object({
		op: z.literal("compartments.ensureShards"),
		compartment: z.number().int().positive(),
		dimensions: z.number().int().nonnegative(),
	}),
	z.object({
		op: z.literal("compartments.prepareVectorAdmissionWriter"),
		projection: z.enum(["vec_embeddings", "vec_embeddings_staging"]),
		store: z.enum(["embeddings", "embeddings_staging"]),
	}),
	z.object({ op: z.literal("compartments.prepareFtsAdmissionWriter") }),
	z.object({
		op: z.literal("compartments.repairFtsAdmission"),
		base: z.enum([
			"memories_fts",
			"memory_hints_fts",
			"session_transcripts_fts",
			"memory_artifacts_fts",
			"entities_fts",
		]),
	}),
	z.object({
		op: z.literal("compartments.repairVectorAdmission"),
		projection: z.enum(["vec_embeddings", "vec_embeddings_staging"]),
		store: z.enum(["embeddings", "embeddings_staging"]),
	}),
]);

export type WorkloadStep = z.infer<typeof workloadStep>;

const TIME = "2026-01-02T03:04:05.000Z";
const steps: WorkloadStep[] = [
	{
		op: "exec",
		sql: `INSERT INTO agents(id,name,created_at,updated_at) VALUES('agent_alpha','Alpha','${TIME}','${TIME}'),('agent_beta','Beta','${TIME}','${TIME}'); INSERT INTO classifications(id,name,created_at,updated_at) VALUES('cls_alpha','Alpha','${TIME}','${TIME}'),('cls_beta','Beta','${TIME}','${TIME}'); INSERT INTO compartments(id,key,created_at) VALUES(1,'cls_alpha','${TIME}'),(2,'cls_beta','${TIME}'); INSERT INTO compartment_members VALUES(1,'cls_alpha'),(2,'cls_beta');`,
	},
	{ op: "compartments.ensureShards", compartment: 1, dimensions: 3 },
	{ op: "compartments.ensureShards", compartment: 2, dimensions: 5 },
	{
		op: "exec",
		sql: "DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine); CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[5] distance_metric=cosine);",
	},
	{ op: "compartments.ensureShards", compartment: 1, dimensions: 0 },
	{ op: "compartments.ensureShards", compartment: 2, dimensions: 0 },
	{ op: "compartments.prepareVectorAdmissionWriter", projection: "vec_embeddings", store: "embeddings" },
	{
		op: "compartments.prepareVectorAdmissionWriter",
		projection: "vec_embeddings_staging",
		store: "embeddings_staging",
	},
	{ op: "compartments.prepareFtsAdmissionWriter" },
];

for (const [index, agent] of ["default", "agent_alpha", "agent_beta"].entries()) {
	const compartment = index === 0 ? "NULL" : String(index);
	steps.push({
		op: "exec",
		sql: `INSERT INTO memories(id,content,agent_id,visibility,compartment_id,created_at,updated_at) VALUES('workload_memory_${index}','Workload evidence ${index}','${agent}','${index === 1 ? "private" : "global"}',${compartment},'${TIME}','${TIME}'); INSERT INTO memory_hints(id,memory_id,hint,agent_id,compartment_id,created_at) VALUES('workload_hint_${index}','workload_memory_${index}','Hint ${index}','${agent}',${compartment},'${TIME}'); INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,compartment_id,created_at,updated_at) VALUES('workload_entity_${index}','Workload Entity ${index}','workload entity ${index}','concept','${agent}',${compartment},'${TIME}','${TIME}'); INSERT INTO session_transcripts(session_key,content,agent_id,compartment_id,created_at) VALUES('workload_session_${index}','User: source ${index}','${agent}',${compartment},'${TIME}'); INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at,compartment_id) VALUES('${agent}','/workload/${index}.md','hash_${index}','source','workload_session_${index}','session_token_${index}','${TIME}','Artifact ${index}','${TIME}',${compartment});`,
	});
}
steps.push({
	op: "exec",
	sql: `INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES('workload_embedding_0','vector_0',X'0000803f0000000000000000',3,'memory','workload_memory_0','Evidence','${TIME}','default',NULL),('workload_embedding_1','vector_1',X'000000000000803f00000000',3,'memory','workload_memory_1','Evidence','${TIME}','agent_alpha',1); INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES('workload_embedding_2','vector_2',X'0000803f00000000000000000000000000000000',5,'memory','workload_memory_2','Evidence','${TIME}','agent_beta',2);`,
});
for (const base of [
	"memories_fts",
	"memory_hints_fts",
	"session_transcripts_fts",
	"memory_artifacts_fts",
	"entities_fts",
] as const)
	steps.push({ op: "compartments.repairFtsAdmission", base });
steps.push(
	{ op: "compartments.repairVectorAdmission", projection: "vec_embeddings", store: "embeddings" },
	{ op: "compartments.repairVectorAdmission", projection: "vec_embeddings_staging", store: "embeddings_staging" },
);

export const WORKLOAD: readonly WorkloadStep[] = steps;
