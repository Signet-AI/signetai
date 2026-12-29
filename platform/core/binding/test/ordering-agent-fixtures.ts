import { domainCall, type PurgeProgress } from "@signet/core-binding";
import { type Context, type Fixtures, local, page, payload, scheduler, scope } from "./ordering-domain-fixtures";

export function agentFixtures({ handle, now }: Context): Fixtures {
	const db = handle.connection();
	const targetFor = (agentId: string) => ({ kind: "agent" as const, scope: { ...scope, agentId } });
	const seed = (id: string) => {
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?,?,?,?)").run(id, id, now, now);
		return targetFor(id);
	};
	const begin = (id: string) => {
		const target = seed(id);
		const input = { jobId: `job-${id}`, removeRoster: true };
		const request = { ...payload({ op: "agent.purgeBegin", input }, local, target), now, requestId: `begin-${id}` };
		const { generation } = domainCall(handle, "agent.purgeBegin", { ...request, input });
		return { target, jobId: input.jobId, generation };
	};
	let advancing: ReturnType<typeof begin> | undefined;
	return {
		"agent.ensureLegacyRegistration": () =>
			payload({ op: "agent.ensureLegacyRegistration", input: {} }, scheduler, targetFor("register-fixture")),
		"agent.setArchived": () =>
			payload({ op: "agent.setArchived", input: { archived: true } }, local, seed("archive-fixture")),
		"agent.archiveAndRemove": () =>
			payload({ op: "agent.archiveAndRemove", input: { changedBy: "fixture" } }, local, seed("remove-fixture")),
		"agent.purgeBegin": () =>
			payload(
				{ op: "agent.purgeBegin", input: { jobId: "job-begin-fixture", removeRoster: true } },
				local,
				seed("begin-fixture"),
			),
		"agent.purgeNext": () => {
			advancing = begin("next-fixture");
			const { target, jobId, generation } = advancing;
			return payload({ op: "agent.purgeNext", input: { jobId, generation, page } }, local, target);
		},
		"agent.purgeFinish": () => {
			const { target, jobId, generation } = (advancing ??= begin("finish-fixture"));
			db.prepare("UPDATE agent_purge_progress SET phase='artifacts',cursor=NULL WHERE job_id=?").run(jobId);
			const progress: PurgeProgress = domainCall(handle, "agent.purgeNext", {
				actor: scheduler,
				target,
				deadlineMs: 5000,
				requestId: "plan-head-for-replay",
				now,
				input: { jobId, generation, page },
			});
			const head = progress.artifacts.find((artifact) => artifact.kind === "generatedHead");
			if (!head) throw new Error("Head acknowledgement fixture did not reach a durable plan");
			return payload(
				{ op: "agent.purgeFinish", input: { jobId, generation, removedArtifacts: [head.key] } },
				scheduler,
				target,
			);
		},
		"agent.purgeFail": () => {
			const { target, jobId, generation } = advancing ?? begin("fail-fixture");
			return payload(
				{ op: "agent.purgeFail", input: { jobId, generation, reason: "fixture_incomplete" } },
				local,
				target,
			);
		},
	};
}
