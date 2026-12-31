import {
	applyRecallScoreThreshold,
	buildRecallRequestBody,
	buildRememberRequestBody,
	formatRecallText,
	parseRecallPayload,
	parseRememberResponse,
} from "@signet/core";
import { attributed } from "./result-attribution.js";
import { printResultAttribution } from "../lib/result-attribution.js";
import { cliTarget } from "../lib/organization-target.js";
import { runOrganizationOperatorJob } from "./organization-jobs.js";
import chalk from "chalk";
import { SignetError } from "../../../../libs/sdk/src/errors.js";
import type { Command } from "commander";
import ora from "ora";

const MEMORY_RECALL_TIMEOUT_MS = 30_000;
const AGGREGATE_MEMORY_RECALL_TIMEOUT_MS = 120_000;

function collectHint(value: string, previous: string[] = []): string[] {
	const hint = value.trim();
	return hint.length > 0 ? [...previous, hint] : previous;
}

interface MemoryDeps {
	readonly secretApiCall: (
		method: string,
		path: string,
		body?: unknown,
		timeoutMs?: number,
	) => Promise<{
		ok: boolean;
		data: unknown;
	}>;
}

type ApiCall = MemoryDeps["secretApiCall"];

function checkedCall(call: ApiCall, accepts: (data: object) => unknown, spinner?: { stop(): unknown }): ApiCall {
	return async (...request) => {
		try {
			const result = await call(...request);
			const { data } = result;
			const answer = typeof data === "object" && data !== null ? data : {};
			const failure: unknown = Reflect.get(answer, "error");
			if (result.ok && failure)
				throw new SignetError(typeof failure === "string" ? failure : JSON.stringify(failure), "api_error");
			if (result.ok && !accepts(answer))
				throw new SignetError("The daemon returned an incomplete response", "invalid_response");
			return result;
		} catch (error) {
			spinner?.stop();
			throw error;
		}
	};
}
const isMemory = (row: unknown): boolean =>
	typeof row === "object" && row !== null && typeof Reflect.get(row, "content") === "string";
const isListOf = (field: string) => (data: object) => {
	const rows: unknown = Reflect.get(data, field);
	return Array.isArray(rows) && rows.every(isMemory);
};

export function registerMemoryCommands(program: Command, deps: MemoryDeps): void {
	const memory = program.command("memory").description("Read visible memories");
	const readMemory = async (path: string, accepts: (data: object) => boolean, json = false) => {
		const result = await checkedCall(deps.secretApiCall, accepts)("GET", path);
		if (json) {
			console.log(JSON.stringify(result.data, null, 2));
			return;
		}
		const raw: unknown = result.data;
		const values =
			typeof raw === "object" && raw !== null && Array.isArray(Reflect.get(raw, "memories"))
				? Reflect.get(raw, "memories")
				: Array.isArray(raw)
					? raw
					: [raw];
		const objects: object[] = Array.isArray(values)
			? values.filter((row: unknown): row is object => typeof row === "object" && row !== null)
			: [];
		const rows = await attributed(objects, deps.secretApiCall, true);
		for (const row of rows) {
			const content: unknown = Reflect.get(row, "content");
			if (typeof content !== "string") throw new Error("Invalid memory content");
			console.log(content);
			printResultAttribution(row);
		}
	};
	memory
		.command("list")
		.option("--json")
		.option("--agent <id>")
		.action(async (options) => readMemory("/api/memories?limit=100", isListOf("memories"), options.json));
	memory
		.command("show <id>")
		.option("--json")
		.option("--agent <id>")
		.action(async (id: string, options) => readMemory(`/api/memory/${encodeURIComponent(id)}`, isMemory, options.json));
	program
		.command("search <query>")
		.option("--json")
		.option("--agent <id>")
		.action(async (query: string, options) => {
			const search = checkedCall(deps.secretApiCall, isListOf("results"));
			const result = await search("POST", "/api/memory/recall", { query });
			if (options.json) {
				console.log(JSON.stringify(result.data, null, 2));
				return;
			}
			const parsed = parseRecallPayload(result.data);
			const rows = await attributed(parsed.rows, deps.secretApiCall, true);
			console.log(formatRecallText(Object.assign({}, result.data, { results: rows })));
		});

	program
		.command("remember <content>")
		.description("Save a memory (auto-embedded for vector search)")
		.option("-w, --who <who>", "Who is remembering", "user")
		.option("-t, --tags <tags>", "Comma-separated tags")
		.option("-i, --importance <n>", "Importance (0-1)", Number.parseFloat, 0.7)
		.option("--critical", "Mark as critical (pinned)", false)
		.option("--agent <name>", "Agent ID to associate with this memory")
		.option("--project <project>", "Project to associate with this memory")
		.option("--hint <hint>", "Prospective recall hint (repeatable)", collectHint)
		.option("--occurred-at <iso>", "Event time this memory is about")
		.option("--observed-at <iso>", "Observation time this memory records")
		.option("--source-created-at <iso>", "Source-system creation time for this memory")
		.option("--valid-from <iso>", "Start of validity window for this memory")
		.option("--valid-until <iso>", "End of validity window for this memory")
		.option("--review-after <iso>", "ISO timestamp when this temporal claim becomes due for review (issue #945)")
		.option("--supersedes <id>", "Id of the memory this write supersedes (wires vN -> vN+1 lineage)")
		.option("--private", "Set visibility to private", false)
		.action(async (content: string, options) => {
			const spinner = ora("Saving memory...").start();
			const { data } = await checkedCall(deps.secretApiCall, parseRememberResponse, spinner)(
				"POST",
				"/api/memory/remember",
				buildRememberRequestBody(content, {
					who: options.who,
					tags: options.tags,
					importance: options.importance,
					pinned: options.critical,
					agentId: options.agent,
					project: options.project,
					hints: options.hint,
					occurredAt: options.occurredAt,
					observedAt: options.observedAt,
					sourceCreatedAt: options.sourceCreatedAt,
					validFrom: options.validFrom,
					validUntil: options.validUntil,
					reviewAfter: options.reviewAfter,
					supersedes: options.supersedes,
					visibility: options.private ? "private" : undefined,
				}),
			);

			const result = parseRememberResponse(data);
			const label = !result.deduped
				? "Saved"
				: !result.chunked && result.replayMismatch
					? "Already saved; the stored memory differs from this request"
					: "Already saved";
			if (result.chunked) {
				spinner.succeed(`${label} ${result.chunk_count} chunks: ${chalk.cyan(result.group_id)}`);
				for (const id of result.ids) console.log(`  ${chalk.cyan(id)}`);
				return;
			}
			const pinned = result.pinned === true;
			const tags = result.tags;
			const embedStatus =
				result.embedded === undefined
					? ""
					: result.embedded
						? chalk.dim(" (embedded)")
						: chalk.yellow(" (no embedding)");
			spinner.succeed(`${label} memory: ${chalk.cyan(result.id)}${embedStatus}`);

			if (pinned) {
				console.log(chalk.dim("  Marked as critical"));
			}
			if (tags) {
				console.log(chalk.dim(`  Tags: ${tags}`));
			}
		});

	program
		.command("recall <query>")
		.description("Search memories using hybrid (vector + keyword) search")
		.option("-l, --limit <n>", "Max results", Number.parseInt)
		.option("--project <project>", "Filter by project")
		.option("-t, --type <type>", "Filter by type")
		.option("--tags <tags>", "Filter by tags (comma-separated)")
		.option("--who <who>", "Filter by who")
		.option("--since <date>", "Only memories created after this date (ISO or YYYY-MM-DD)")
		.option("--until <date>", "Only memories created before this date (ISO or YYYY-MM-DD)")
		.option("--time-start <iso>", "Temporal recall lower bound")
		.option("--time-end <iso>", "Temporal recall upper bound")
		.option("--time-facets <facets>", "Temporal facets to search (comma-separated)")
		.option("--time-mode <mode>", "Temporal mode: auto, timeline, or filter", "auto")
		.option("--keyword-query <query>", "Override the keyword/FTS query used for recall")
		.option("--pinned", "Only return pinned memories", false)
		.option("--importance-min <n>", "Only return memories at or above this importance", Number.parseFloat)
		.option("--min-score <n>", "Minimum recall score threshold", Number.parseFloat)
		.option("--agent <name>", "Filter by agent ID")
		.option("--aggregate", "Synthesize an aggregate answer from bounded recall evidence", false)
		.option("--aggregate-budget <budget>", "Aggregate recall budget: small, medium, or large", "small")
		.option("--no-save-aggregate", "Return the aggregate answer without saving it as a memory")
		.option("--session-key <key>", "Session key for per-context recall dedupe")
		.option("--include-recalled", "Include memories already recalled in this session context", false)
		.option("--json", "Output as JSON")
		.action(async (query: string, options) => {
			const aggregateRequested = options.aggregate === true || options.aggregateBudget !== "small";
			const timeoutMs = aggregateRequested ? AGGREGATE_MEMORY_RECALL_TIMEOUT_MS : MEMORY_RECALL_TIMEOUT_MS;
			const spinner = ora("Searching memories...").start();
			const { data } = await checkedCall(deps.secretApiCall, isListOf("results"), spinner)(
				"POST",
				"/api/memory/recall",
				buildRecallRequestBody(query, {
					keywordQuery: options.keywordQuery,
					limit: options.limit,
					project: options.project,
					type: options.type,
					tags: options.tags,
					who: options.who,
					pinned: options.pinned,
					importance_min: options.importanceMin,
					since: options.since,
					until: options.until,
					time: options.timeStart
						? {
								start: options.timeStart,
								end: options.timeEnd,
								facets:
									typeof options.timeFacets === "string"
										? options.timeFacets.split(",").map((s: string) => s.trim())
										: undefined,
								mode: options.timeMode,
							}
						: undefined,
					agentId: options.agent,
					aggregate: aggregateRequested,
					aggregateBudget: aggregateRequested ? options.aggregateBudget : undefined,
					saveAggregate: aggregateRequested ? options.saveAggregate : undefined,
					sessionKey: options.sessionKey,
					includeRecalled: options.includeRecalled,
					minScore: options.minScore,
				}),
				timeoutMs,
			);

			spinner.stop();
			const filtered = applyRecallScoreThreshold(data, options.minScore);
			const parsed = parseRecallPayload(filtered);

			if (options.json) {
				console.log(JSON.stringify(filtered, null, 2));
				return;
			}

			if (parsed.meta.noHits || parsed.rows.length === 0) {
				console.log(chalk.dim("  No memories found"));
				console.log(chalk.dim("  Try a different query or add memories with `signet remember`"));
				return;
			}

			const rows = await attributed(parsed.rows, deps.secretApiCall, true);
			console.log(`\n${formatRecallText(Object.assign({}, filtered, { results: rows }))}\n`);
		});

	const embedCmd = program.command("embed").description("Embedding management (audit, backfill)");

	embedCmd
		.command("audit")
		.description("Check embedding coverage for memories")
		.option("--wait", "Wait for the organization audit job")
		.option("--json", "Output as JSON")
		.action(async (options) => {
			if (await runOrganizationOperatorJob({ action: "embed.audit" }, options)) return;
			const spinner = ora("Checking embedding coverage...").start();
			const audit = checkedCall(deps.secretApiCall, (gaps) => typeof Reflect.get(gaps, "total") === "number", spinner);
			const { ok, data } = await audit("GET", "/api/repair/embedding-gaps");
			const err = typeof data === "object" && data !== null && "error" in data ? data.error : undefined;
			if (!ok || typeof err === "string") {
				spinner.fail(typeof err === "string" ? err : "Audit failed");
				process.exit(1);
			}

			spinner.stop();
			const stats = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
			const total = typeof stats.total === "number" ? stats.total : 0;
			const unembedded = typeof stats.unembedded === "number" ? stats.unembedded : 0;
			const embedded = typeof stats.embedded === "number" ? stats.embedded : Math.max(0, total - unembedded);
			const complete = stats.complete === true;
			const coverage = typeof stats.coverage === "string" ? stats.coverage : "0%";
			const staging =
				typeof stats.staging === "object" && stats.staging !== null ? (stats.staging as Record<string, unknown>) : null;

			if (options.json) {
				console.log(JSON.stringify({ total, embedded, unembedded, complete, coverage, staging }, null, 2));
				return;
			}

			const coverageColor = unembedded === 0 ? chalk.green : unembedded > total * 0.3 ? chalk.red : chalk.yellow;
			console.log(chalk.bold("\n  Embedding Coverage Audit\n"));
			console.log(`  Total memories:    ${chalk.cyan(total)}`);
			console.log(`  Embedded:          ${chalk.green(embedded)}`);
			console.log(`  Missing:           ${unembedded > 0 ? chalk.red(unembedded) : chalk.green(0)}`);
			console.log(`  Coverage:          ${coverageColor(coverage)}`);
			if (staging) {
				const staged = typeof staging.staged === "number" ? staging.staged : 0;
				const stagingTotal = typeof staging.active === "number" ? staging.active : 0;
				const missing = typeof staging.missing === "number" ? staging.missing : 0;
				const quarantined = typeof staging.quarantined === "number" ? staging.quarantined : 0;
				console.log(`  Staging:           ${staged}/${stagingTotal} represented`);
				if (missing > 0 || quarantined > 0) {
					console.log(`  Staging missing:   ${missing} (${quarantined} quarantined)`);
				}
			}
			console.log();

			if (unembedded > 0) {
				console.log(chalk.dim("  Run `signet embed backfill` to generate missing embeddings"));
				console.log(chalk.dim("  Run `signet embed backfill --dry-run` to preview without changes"));
				console.log();
			}
		});

	embedCmd
		.command("backfill")
		.description("Generate missing embeddings or migrate existing vectors to the configured model")
		.option("--wait", "Wait for the organization backfill job")
		.option("--dry-run", "Preview what would be embedded without making changes")
		.option("--model-mismatch", "Select vectors stored under a different model or dimensions")
		.option("--all", "Select all active memories (requires --dry-run or an explicit migration run)")
		.option("--batch-size <n>", "Number of memories to embed per batch", Number.parseInt, 50)
		.option("--json", "Output as JSON")
		.action(async (options, command: Command) => {
			if (cliTarget()?.remote) {
				if (options.all || options.modelMismatch)
					throw new Error(
						"Organization backfill does not migrate embedding profiles; run the migration on the instance host with --local.",
					);
				await runOrganizationOperatorJob(
					{
						action: "embed.backfill",
						options: {
							dryRun: options.dryRun === true,
							maxBatch: command.getOptionValueSource("batchSize") === "default" ? 20 : options.batchSize,
						},
					},
					options,
				);
				return;
			}
			if (options.all === true && options.dryRun !== true && options.modelMismatch !== true) {
				console.error(
					"--all re-embeds every active memory; pass --dry-run to preview or --model-mismatch to confirm a migration.",
				);
				process.exitCode = 1;
				return;
			}

			const migration = options.modelMismatch === true || options.all === true;
			const spinner = ora(
				options.dryRun
					? migration
						? "Previewing embedding migration..."
						: "Checking missing embeddings..."
					: migration
						? "Migrating embeddings..."
						: "Backfilling embeddings...",
			).start();
			const { ok, data } = await checkedCall(deps.secretApiCall, () => true, spinner)(
				"POST",
				migration ? "/api/repair/re-embed-migration" : "/api/repair/re-embed",
				{
					batchSize: options.batchSize,
					dryRun: options.dryRun === true,
					...(migration ? { all: options.all === true } : {}),
				},
			);
			const dataObj = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
			const err = typeof dataObj.error === "string" ? dataObj.error : undefined;
			const failureMessage = typeof dataObj.message === "string" ? dataObj.message : undefined;
			if (!ok || err !== undefined) {
				spinner.fail(err ?? failureMessage ?? "Backfill failed");
				process.exit(1);
			}

			spinner.stop();
			const result = typeof data === "object" && data !== null ? data : {};
			const success = result.success === true;
			const affected = typeof result.affected === "number" ? result.affected : 0;
			const message = typeof result.message === "string" ? result.message : "Backfill complete";

			if (options.json) {
				console.log(
					JSON.stringify(
						{ success, affected, message, totalMatching: result.totalMatching, details: result.details },
						null,
						2,
					),
				);
				return;
			}

			if (success) {
				console.log(chalk.bold(options.dryRun ? "\n  Dry Run Results\n" : "\n  Backfill Results\n"));
				console.log(`  ${message}`);
				if (migration && typeof result.details === "object" && result.details !== null) {
					const details = result.details as Record<string, unknown>;
					const target = details.target as Record<string, unknown> | undefined;
					const sources = Array.isArray(details.sources) ? details.sources : [];
					for (const source of sources) {
						if (typeof source !== "object" || source === null) continue;
						const label = source as Record<string, unknown>;
						console.log(
							`  Source: ${label.provider}/${label.model ?? "unknown"} (${label.dimensions ?? "unknown"} dimensions) × ${label.count ?? 0}`,
						);
					}
					if (target) console.log(`  Target: ${target.provider}/${target.model} (${target.dimensions} dimensions)`);
					if (
						typeof details.vecDimensions === "number" &&
						details.vecDimensions !== (target?.dimensions as number | undefined)
					) {
						console.log(
							chalk.yellow(
								`  Live vec index is FLOAT[${details.vecDimensions}] — restart the daemon before a live run to resize it.`,
							),
						);
					}
					if (typeof details.estimatedBatches === "number") {
						console.log(`  Estimated batches: ${details.estimatedBatches}`);
					}
					if (typeof details.vectorIndexRebuildRequired === "boolean") {
						console.log(`  Vector index rebuild required: ${details.vectorIndexRebuildRequired ? "yes" : "no"}`);
					}
				}
				if (!options.dryRun && affected > 0) {
					console.log(chalk.dim("\n  Run `signet embed audit` to check updated coverage"));
				}
			} else {
				console.log(chalk.yellow(`\n  ${message}`));
			}
			console.log();
		});
}
