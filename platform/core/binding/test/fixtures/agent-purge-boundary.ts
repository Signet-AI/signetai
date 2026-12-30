import { domainCall, open, type DomainWriteHeader } from "@signet/core-binding";

const [path, step, artifact] = process.argv.slice(2);
if (!path || !step) throw new Error("Missing purge crash fixture arguments");
const now = "2026-12-28T00:00:00.000Z";
const agentId = "crash-victim";
const jobId = "crash-boundaries";
const core = open(path, { now, networkFilesystem: false });
const scope = { agentId, project: null, compartmentId: null, sessionKey: null };
const header: DomainWriteHeader = {
	now,
	requestId: `crash-${step}`,
	deadlineMs: 5_000,
	actor: { kind: "scheduler" },
	target: { kind: "agent", scope },
};
const checkpoint = () => {
	const status = domainCall(core, "agent.purgeStatus", {
		reader: { now, principal: { kind: "local" }, requestedReach: { kind: "all" }, projects: null },
		target: scope,
		input: { jobId },
	});
	if (!status || status.generation !== 1) throw new Error("Missing original purge checkpoint");
	return status;
};
const result = step === "begin"
	? domainCall(core, "agent.purgeBegin", { ...header, actor: { kind: "principal", principal: { kind: "local" } }, input: { jobId, removeRoster: true } })
	: artifact
		? domainCall(core, "agent.purgeFinish", { ...header, input: { jobId, generation: checkpoint().generation, removedArtifacts: JSON.parse(artifact) } })
		: domainCall(core, "agent.purgeNext", { ...header, input: { jobId, generation: 1, page: { limit: 2, cursor: checkpoint().cursor } } });
console.log(JSON.stringify(result));
await Bun.sleep(90_000);
