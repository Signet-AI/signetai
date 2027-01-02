import { runOrganizationOperatorJob } from "./organization-jobs.js";
import chalk from "chalk";
import { QUEUE_BATCH, queueBatchHelp } from "../../../../platform/daemon/src/runtime/operator/queue-batch.js";
import type { Command } from "commander";
import {
	type DispatchRepairArgs,
	parseCsvFlag,
	parseDurationFlag,
	parseTablesFlag,
	runRepairQueue,
} from "../features/repair-queue.js";

export interface RepairQueueDeps {
	readonly apiCall: (
		method: string,
		path: string,
		body?: unknown,
	) => Promise<{ readonly ok: boolean; readonly data: unknown }>;
	readonly baseUrl: string;
}
function parseTablesOption(value: unknown, program: Command): ("memory" | "summary" | "capture")[] | undefined {
	try {
		return parseTablesFlag(typeof value === "string" ? value : undefined);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		program.error(`error: ${message}`);
		return undefined;
	}
}

export function registerRepairQueueCommands(program: Command, deps: RepairQueueDeps): Command {
	const repair = program.command("repair").description("Operator repair commands");
	const queue = repair
		.command("queue")
		.description("Repair the memory job queue; the historical summary target is retired (issue #901)");

	queue
		.command("requeue")
		.description("Reset dead jobs and quarantined transcript captures to pending (default: dry-run)")
		.option("--ids <list>", "comma-separated ids to requeue")
		.option(
			"--tables <list>",
			"memory|capture|summary (capture retries quarantined transcript captures; summary is retired; default: memory)",
		)
		.option("--older-than <duration>", "e.g. 7d, 12h, 30m, 60000ms")
		.option("--error-pattern <pattern>", "LIKE %pattern% over error column")
		.option("--max-batch <n>", queueBatchHelp(QUEUE_BATCH.requeueDefault))
		.option("--wait", "Wait for the organization job to settle")
		.option("--json", "Machine-readable organization job output")
		.option("--apply", "mutate; without this the command only previews")
		.action(async (opts: Record<string, unknown>) => {
			const dryRun = opts.apply !== true;
			const tables = parseTablesOption(opts.tables, program);
			const request: DispatchRepairArgs = {
				action: "requeue",
				dryRun,
				ids: parseCsvFlag(typeof opts.ids === "string" ? opts.ids : undefined),
				tables,
				olderThanMs: parseDurationFlag(typeof opts.olderThan === "string" ? opts.olderThan : undefined),
				errorPattern: typeof opts.errorPattern === "string" ? opts.errorPattern : undefined,
				maxBatch: typeof opts.maxBatch === "string" ? Number(opts.maxBatch) : undefined,
			};
			const { action, ...options } = request;
			if (await runOrganizationOperatorJob({ action: `queue.${action}`, options }, opts)) return;
			const result = await runRepairQueue(request, {
				baseUrl: deps.baseUrl,
				apiCall: deps.apiCall,
				stdout: (line) => console.log(line),
				chalk,
			});
			if (!result.success) {
				process.exitCode = 1;
			}
		});

	queue
		.command("retry-dead-capture <jobId>")
		.description("Retry one dead transcript capture after fixing the cause")
		.requiredOption("--agent <id>", "capture agent ID")
		.requiredOption("--expected-reason <text>", "exact stored capture failure reason")
		.option("--project <project>", "capture project; omit only if none")
		.option("--session <key>", "capture session key; omit only if none")
		.option("--compartment <id>", "capture compartment ID; omit only if none", Number)
		.action(
			async (
				jobId: string,
				options: {
					readonly agent: string;
					readonly expectedReason: string;
					readonly project?: string;
					readonly session?: string;
					readonly compartment?: number;
				},
			) => {
				if (
					options.compartment !== undefined &&
					(!Number.isSafeInteger(options.compartment) || options.compartment <= 0)
				) {
					program.error("error: --compartment requires a positive integer");
				}
				const result = await deps.apiCall(
					"POST",
					`/api/hooks/transcript-capture/${encodeURIComponent(jobId)}/retry-dead`,
					{
						agentId: options.agent,
						expectedReason: options.expectedReason,
						...(options.project === undefined ? {} : { project: options.project }),
						...(options.session === undefined ? {} : { sessionKey: options.session }),
						...(options.compartment === undefined ? {} : { compartmentId: options.compartment }),
					},
				);
				if (!result.ok) {
					console.error(JSON.stringify(result.data));
					process.exitCode = 1;
					return;
				}
				console.log(JSON.stringify(result.data));
			},
		);

	queue
		.command("cancel")
		.description("Cancel obsolete dead/completed jobs (audit-preserving). Default: dry-run.")
		.option("--ids <list>", "comma-separated ids")
		.option("--tables <list>", "memory|summary (summary is retired; default: memory)")
		.option("--older-than <duration>", "default: 30d")
		.option("--error-pattern <pattern>", "LIKE %pattern% over error column")
		.option("--wait", "Wait for the organization job to settle")
		.option("--json", "Machine-readable organization job output")
		.option("--apply", "mutate; without this the command only previews")
		.action(async (opts: Record<string, unknown>) => {
			const dryRun = opts.apply !== true;
			const tables = parseTablesOption(opts.tables, program);
			const request: DispatchRepairArgs = {
				action: "cancel",
				dryRun,
				ids: parseCsvFlag(typeof opts.ids === "string" ? opts.ids : undefined),
				tables,
				olderThanMs: parseDurationFlag(typeof opts.olderThan === "string" ? opts.olderThan : undefined),
				errorPattern: typeof opts.errorPattern === "string" ? opts.errorPattern : undefined,
			};
			const { action, ...options } = request;
			if (await runOrganizationOperatorJob({ action: `queue.${action}`, options }, opts)) return;
			const result = await runRepairQueue(request, {
				baseUrl: deps.baseUrl,
				apiCall: deps.apiCall,
				stdout: (line) => console.log(line),
				chalk,
			});
			if (!result.success) {
				process.exitCode = 1;
			}
		});

	queue
		.command("prune")
		.description("Prune cancelled/dead/completed jobs (archive-preserving). Default: dry-run.")
		.option("--ids <list>", "comma-separated ids")
		.option("--tables <list>", "memory|summary (summary is retired; default: memory)")
		.option("--older-than <duration>", "retention window (default: 90d). All matched rows must be older than this.")
		.option("--max-batch <n>", queueBatchHelp(QUEUE_BATCH.pruneDefault))
		.option("--wait", "Wait for the organization job to settle")
		.option("--json", "Machine-readable organization job output")
		.option("--apply", "mutate; without this the command only previews")
		.action(async (opts: Record<string, unknown>) => {
			const dryRun = opts.apply !== true;
			const tables = parseTablesOption(opts.tables, program);
			const request: DispatchRepairArgs = {
				action: "prune",
				dryRun,
				ids: parseCsvFlag(typeof opts.ids === "string" ? opts.ids : undefined),
				tables,
				retentionMs: parseDurationFlag(typeof opts.olderThan === "string" ? opts.olderThan : undefined),
				maxBatch: typeof opts.maxBatch === "string" ? Number(opts.maxBatch) : undefined,
			};
			const { action, ...options } = request;
			if (await runOrganizationOperatorJob({ action: `queue.${action}`, options }, opts)) return;
			const result = await runRepairQueue(request, {
				baseUrl: deps.baseUrl,
				apiCall: deps.apiCall,
				stdout: (line) => console.log(line),
				chalk,
			});
			if (!result.success) {
				process.exitCode = 1;
			}
		});
	return repair;
}
