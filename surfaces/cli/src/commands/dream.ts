import { attributeResults, printResultAttribution } from "../lib/result-attribution.js";
import chalk from "chalk";
import type { Command } from "commander";
import type { DaemonFetch, DaemonFetchFailure, DaemonFetchResult, DaemonStreamResult } from "../lib/daemon.js";
import {
	createDreamingAttachTui,
	DreamingAttachError,
	DreamingAttachView,
	followDreamingPass,
} from "../lib/dream-attach.js";

const DREAM_ATTACH_REQUEST_TIMEOUT_MS = 35_000;

interface DreamDeps {
	readonly fetchFromDaemon: DaemonFetch;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	) => Promise<DaemonFetchResult<T>>;
	readonly fetchDaemonStream?: (path: string, opts?: RequestInit & { timeout?: number }) => Promise<DaemonStreamResult>;
	readonly pollIntervalMs?: number;
	readonly minWaitMs?: number;
}

export type { DreamDeps };

interface DreamState {
	readonly consecutiveFailures: number;
	readonly lastPassAt: string | null;
	readonly evidenceCursor: { readonly capturedAt: string; readonly kind: string | null; readonly id: string } | null;
	readonly lastPassId: string | null;
	readonly lastPassMode: string | null;
}

interface DreamInferenceTarget {
	readonly targetRef: string;
	readonly account: string | null;
	readonly kind: string | null;
	readonly ok: boolean;
	readonly running?: true;
	readonly tokens: number | null;
	readonly cost: number | null;
}

interface DreamPass {
	readonly id: string;
	readonly mode: string;
	readonly status: string;
	readonly startedAt: string;
	readonly completedAt: string | null;
	readonly tokensConsumed: number | null;
	readonly tokensInput: number | null;
	readonly tokensOutput: number | null;
	readonly tokensCacheRead: number | null;
	readonly tokensCacheWrite: number | null;
	readonly tokensCost: number | null;
	readonly inferenceTargets?: readonly DreamInferenceTarget[] | null;
	readonly mutationsApplied: number | null;
	readonly mutationsSkipped: number | null;
	readonly mutationsFailed: number | null;
	readonly summary: string | null;
	readonly error: string | null;
}

interface DreamStatus {
	readonly worker: { readonly running: boolean; readonly active: boolean };
	readonly state: DreamState;
	readonly episodicTokensPending: number | null;
	readonly config: {
		readonly tokenThreshold: number;
		readonly backfillOnFirstRun: boolean;
	};
	readonly passes: readonly DreamPass[];
}

interface ActiveDreamPass extends DreamPass {
	readonly agentId: string;
}

interface ActiveDreamingResponse {
	readonly agentId: string;
	readonly items: readonly ActiveDreamPass[];
}

interface TriggerAccepted {
	readonly accepted: boolean;
	readonly passId: string;
	readonly status: string;
	readonly mode: string;
	readonly error?: string;
}
function reportDaemonUnavailable(reason: DaemonFetchFailure, status: number | undefined, action: string): void {
	if (reason === "timeout") {
		console.error(chalk.red(`${action} — the daemon is not responding (its event loop may be blocked).`));
		console.error(chalk.dim("  Check `signet daemon logs`; a restart may not clear a wedged worker."));
		return;
	}
	if (reason === "http") {
		console.error(chalk.red(`${action} — daemon returned HTTP ${status ?? "error"}.`));
		return;
	}
	console.error(chalk.red(`${action} (is the daemon running?)`));
}

function formatCost(cost: number): string {
	if (cost >= 1) return `$${cost.toFixed(2)}`;
	if (cost >= 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(6)}`;
}
function formatTokenUsage(pass: DreamPass): string | null {
	if (pass.tokensInput != null) {
		const cost = pass.tokensCost != null ? `  cost ${formatCost(pass.tokensCost)}` : "";
		return (
			[
				`in ${pass.tokensInput}`,
				`out ${pass.tokensOutput ?? 0}`,
				`cacheRead ${pass.tokensCacheRead ?? 0}`,
				`cacheWrite ${pass.tokensCacheWrite ?? 0}`,
				`total ${pass.tokensConsumed ?? pass.tokensInput}`,
			].join("  ") + cost
		);
	}
	if (pass.tokensConsumed != null && pass.tokensConsumed > 0) {
		return `total ${pass.tokensConsumed} (prompt estimate)`;
	}
	return null;
}

function targetState(target: DreamInferenceTarget, passStatus: string): string | null {
	if (target.running) return passStatus === "running" ? "running" : "interrupted";
	return target.ok ? null : "failed";
}

function formatServedBy(pass: DreamPass): string | null {
	if (!pass.inferenceTargets?.length) return null;
	return pass.inferenceTargets
		.map((target) => {
			const account = [target.account, target.kind].filter((part) => part !== null).join(" ");
			const detail = [account, targetState(target, pass.status)].filter((part) => part).join(", ");
			return detail ? `${target.targetRef} (${detail})` : target.targetRef;
		})
		.join(" -> ");
}

export function registerDreamCommands(program: Command, deps: DreamDeps): void {
	const dream = program.command("dream").description("Manage dreaming memory consolidation");
	const decorate = <T extends object>(rows: readonly T[]) =>
		attributeResults(
			rows.map((row) =>
				typeof Reflect.get(row, "agentId") === "string"
					? { ...row, author: { kind: "system", name: "Dreaming" } }
					: row,
			),
			async (body) => {
				const result = await deps.fetchDaemonResult("/api/result-attribution", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				if (!result.ok) throw new Error("Canonical attribution is unavailable");
				return result.data;
			},
		);

	dream
		.command("capabilities")
		.description("List the daemon-owned Dreaming capability registry")
		.option("--json", "Output as JSON")
		.action(async (options: { json?: boolean }) => {
			const data = await deps.fetchFromDaemon<{
				readonly items?: readonly { readonly id: string; readonly description: string }[];
			}>("/api/dream/tools");
			if (!data) {
				console.error(chalk.red("Failed to get Dreaming capabilities (is the daemon running?)"));
				process.exit(1);
			}
			if (options.json) {
				console.log(JSON.stringify(data, null, 2));
				return;
			}
			for (const capability of data.items ?? []) console.log(`${capability.id}\t${capability.description}`);
		});

	dream
		.command("tool <capability>")
		.description("Invoke one daemon-owned Dreaming capability with a JSON input object")
		.requiredOption("--input <json>", "Capability input JSON object")
		.option("--agent <id>", "Agent scope")
		.option("--pass-id <id>", "Current Dreaming pass (required by runbook_write)")
		.action(async (capability: string, options: { input: string; agent?: string; passId?: string }) => {
			let input: unknown;
			try {
				input = JSON.parse(options.input);
			} catch {
				console.error(chalk.red("--input must be a JSON object"));
				process.exit(1);
				return;
			}
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				console.error(chalk.red("--input must be a JSON object"));
				process.exit(1);
				return;
			}
			const result = await deps.fetchDaemonResult<unknown>(`/api/dream/tools/${encodeURIComponent(capability)}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					input,
					...(options.agent ? { agentId: options.agent } : {}),
					...(options.passId ? { passId: options.passId } : {}),
				}),
			});
			if (!result.ok) {
				if (result.reason === "http" && result.error) {
					console.error(chalk.red(`Dreaming capability failed: ${result.error}`));
					if (
						result.status === 503 &&
						typeof result.body === "object" &&
						result.body !== null &&
						(result.body as { retryable?: unknown }).retryable === true &&
						typeof (result.body as { retryFrom?: unknown }).retryFrom === "number"
					) {
						console.error(
							chalk.yellow(
								`Retry only operations.slice(${(result.body as { retryFrom: number }).retryFrom}); the returned prefix already committed.`,
							),
						);
						console.error(JSON.stringify(result.body, null, 2));
					}
					if (
						typeof result.body === "object" &&
						result.body !== null &&
						"outcomeUnknown" in result.body &&
						Array.isArray(result.body.outcomeUnknown)
					) {
						console.error(
							chalk.yellow(
								"The daemon could not confirm whether the operations listed in outcomeUnknown committed; inspect the graph before sending them again.",
							),
						);
						console.error(JSON.stringify(result.body, null, 2));
					}
				} else {
					reportDaemonUnavailable(result.reason, result.status, "Dreaming capability failed");
				}
				process.exit(1);
			}
			console.log(JSON.stringify(result.data, null, 2));
		});

	dream
		.command("status")
		.description("Show dreaming worker status and recent passes")
		.option("--json", "Output as JSON")
		.action(async (options: { json?: boolean }) => {
			const result = await deps.fetchDaemonResult<DreamStatus>("/api/dream/status");
			if (!result.ok) {
				if (result.reason === "http" && result.error) {
					console.error(chalk.red(`Failed to get dreaming status: ${result.error}`));
				} else {
					reportDaemonUnavailable(result.reason, result.status, "Failed to get dreaming status");
				}
				process.exit(1);
			}
			const data = result.data;
			if (options.json) {
				console.log(JSON.stringify(data, null, 2));
				return;
			}

			console.log(chalk.bold("\n  Dreaming Status\n"));

			const worker = data.worker.running
				? data.worker.active
					? chalk.yellow("running pass")
					: chalk.green("idle")
				: chalk.dim("stopped");

			console.log(`  ${chalk.dim("Worker:")}     ${worker}`);
			const threshold =
				data.episodicTokensPending === null
					? `${chalk.dim("unmeasured")} / ${data.config.tokenThreshold}`
					: `${data.episodicTokensPending} / ${data.config.tokenThreshold}`;
			console.log(`  ${chalk.dim("Threshold:")}  ${threshold} episodic tokens`);

			if (data.state.lastPassAt) {
				console.log(`  ${chalk.dim("Last pass:")}  ${data.state.lastPassAt} (${data.state.lastPassMode})`);
			} else {
				console.log(`  ${chalk.dim("Last pass:")}  ${chalk.dim("never")}`);
			}

			if (data.passes.length > 0) {
				console.log(chalk.bold("\n  Recent Passes\n"));
				console.log(
					`  ${chalk.dim("STATUS".padEnd(12))}${chalk.dim("MODE".padEnd(14))}${chalk.dim("MUTATIONS".padEnd(24))}${chalk.dim("STARTED")}`,
				);
				for (const pass of await decorate(data.passes)) {
					printResultAttribution(pass);
					const status =
						pass.status === "completed"
							? chalk.green(pass.status)
							: pass.status === "failed"
								? chalk.red(pass.status)
								: chalk.yellow(pass.status);
					const mutations =
						pass.mutationsApplied !== null
							? `${pass.mutationsApplied}ok/${pass.mutationsSkipped ?? 0}skip/${pass.mutationsFailed ?? 0}err`
							: "-";
					console.log(
						`  ${status.padEnd(12 + (status.length - pass.status.length))}${pass.mode.padEnd(14)}${mutations.padEnd(24)}${pass.startedAt}`,
					);

					const usage = formatTokenUsage(pass);
					if (usage) console.log(`  ${chalk.dim("Tokens:")}    ${usage}`);
					const servedBy = formatServedBy(pass);
					if (servedBy) console.log(`  ${chalk.dim("Served by:")} ${servedBy}`);
					if (pass.summary) {
						console.log(`  ${chalk.dim(pass.summary.slice(0, 100))}`);
					}
					if (pass.error) {
						console.log(`  ${chalk.red(pass.error.slice(0, 100))}`);
					}
				}
			}
			console.log();
		});

	dream
		.command("attach")
		.description("Attach to a running Dreaming pass (Ctrl+V inspects event data; Ctrl+C detaches)")
		.option("--pass-id <id>", "Explicit Dreaming pass id when more than one pass is active")
		.action(async (options: { passId?: string }) => {
			let passId = options.passId?.trim() || undefined;
			if (!passId) {
				const activeResult = await deps.fetchDaemonResult<ActiveDreamingResponse>("/api/dream/passes/active", {
					timeout: DREAM_ATTACH_REQUEST_TIMEOUT_MS,
				});
				if (!activeResult.ok) {
					switch (activeResult.reason) {
						case "timeout":
							console.error(chalk.red("Active Dreaming pass lookup timed out (GET /api/dream/passes/active)."));
							console.error(chalk.dim("  This does not establish that the daemon is offline or blocked."));
							console.error(
								chalk.dim(
									"  Retry once, run `signet dream status`, or use `signet dream attach --pass-id <id>` if known.",
								),
							);
							break;
						case "http":
							console.error(
								chalk.red(
									`Active Dreaming pass lookup failed: daemon returned HTTP ${activeResult.status ?? "error"}${activeResult.error ? `: ${activeResult.error}` : ""}.`,
								),
							);
							break;
						case "offline":
							console.error(chalk.red("Could not reach the Signet daemon while looking up an active Dreaming pass."));
							console.error(chalk.dim("  Check `signet daemon status`, then retry `signet dream attach`."));
							break;
						case "invalid-json":
							console.error(
								chalk.red(
									`Active Dreaming pass lookup returned invalid JSON${activeResult.status ? ` (HTTP ${activeResult.status})` : ""}.`,
								),
							);
							break;
					}
					process.exit(1);
					return;
				}
				if (activeResult.data.items.length === 0) {
					console.error(chalk.yellow("No Dreaming pass is currently active."));
					console.error(chalk.dim("  Run `signet dream status` to inspect recent passes."));
					process.exit(1);
					return;
				}
				if (activeResult.data.items.length > 1) {
					console.error(chalk.yellow("Multiple Dreaming passes are active; choose one with --pass-id:"));
					for (const pass of activeResult.data.items) {
						console.error(`  ${pass.id}  agent=${pass.agentId}  mode=${pass.mode}  started=${pass.startedAt}`);
					}
					process.exit(1);
					return;
				}
				passId = activeResult.data.items[0]?.id;
			}
			if (!passId) {
				console.error(chalk.red("No Dreaming pass id was selected."));
				process.exit(1);
				return;
			}
			if (!deps.fetchDaemonStream) {
				console.error(chalk.red("Live Dreaming attach is unavailable in this CLI build."));
				process.exit(1);
				return;
			}
			if (!process.stdin.isTTY || !process.stdout.isTTY) {
				console.error(chalk.red("`signet dream attach` requires an interactive terminal."));
				console.error(chalk.dim("  Use `signet dream status` for a non-interactive snapshot."));
				process.exit(1);
				return;
			}

			const abortController = new AbortController();
			const detach = () => abortController.abort();
			let requestRender = () => {};
			const liveView = new DreamingAttachView(detach, () => requestRender());
			const ui = createDreamingAttachTui(liveView);
			requestRender = () => ui.tui.requestRender();
			const onSignal = () => abortController.abort();
			process.once("SIGINT", onSignal);
			process.once("SIGTERM", onSignal);
			try {
				ui.tui.start();
				await followDreamingPass({
					passId,
					fetchStream: deps.fetchDaemonStream,
					view: liveView,
					signal: abortController.signal,
					streamTimeoutMs: DREAM_ATTACH_REQUEST_TIMEOUT_MS,
				});
			} catch (error) {
				if (!abortController.signal.aborted) {
					const message =
						error instanceof DreamingAttachError
							? error.message
							: error instanceof Error
								? error.message
								: String(error);
					console.error(chalk.red(`Dreaming attach failed: ${message}`));
					process.exitCode = 1;
				}
			} finally {
				abortController.abort();
				process.removeListener("SIGINT", onSignal);
				process.removeListener("SIGTERM", onSignal);
				ui.tui.stop();
				await ui.terminal.drainInput(1_000, 50).catch(() => undefined);
			}
		});

	dream
		.command("trigger")
		.description("Manually trigger a dreaming pass")
		.option("--compact", "Run in compaction mode (full graph cleanup)")
		.option("--wait-secs <seconds>", "Max seconds to wait for pass completion (default: 720)", "720")
		.action(async (opts: { compact?: boolean; waitSecs?: string }) => {
			const mode = opts.compact ? "compact" : "incremental";
			const rawWait = (opts.waitSecs ?? "720").trim();
			const parsedWait = Number.parseInt(rawWait, 10);
			if (!/^\d+$/.test(rawWait) || Number.isNaN(parsedWait) || parsedWait <= 0) {
				console.error(
					chalk.red(`  Invalid --wait-secs value: "${opts.waitSecs}" (must be a positive integer, e.g. 720)`),
				);
				process.exit(1);
			}
			const pollInterval = deps.pollIntervalMs ?? 5_000;
			const maxWait = Math.max(deps.minWaitMs ?? 30_000, parsedWait * 1000);
			const maxPolls = Math.ceil(maxWait / pollInterval);
			console.log(chalk.dim(`\n  Triggering ${mode} dreaming pass...\n`));

			const acceptedResult = await deps.fetchDaemonResult<TriggerAccepted>("/api/dream/trigger", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode }),
			});

			if (!acceptedResult.ok) {
				if (acceptedResult.reason === "http" && acceptedResult.error) {
					console.error(chalk.red(`Failed to trigger dreaming pass: ${acceptedResult.error}`));
				} else {
					reportDaemonUnavailable(acceptedResult.reason, acceptedResult.status, "Failed to trigger dreaming pass");
				}
				process.exit(1);
			}
			const accepted = acceptedResult.data;

			if (accepted.error) {
				console.error(chalk.red(`  Error: ${accepted.error}`));
				process.exit(1);
			}

			console.log(chalk.dim(`  Pass ${accepted.passId} accepted, polling for result...\n`));
			let pass: DreamPass | undefined;
			let statusUnavailable: DaemonFetchFailure | null = null;
			for (let i = 0; i < maxPolls; i++) {
				if (i > 0) await new Promise((r) => setTimeout(r, pollInterval));
				const statusResult = await deps.fetchDaemonResult<DreamStatus>("/api/dream/status");
				if (!statusResult.ok) {
					statusUnavailable = statusResult.reason;
					break;
				}
				pass = statusResult.data.passes.find((p) => p.id === accepted.passId);
				if (pass && pass.status !== "running") break;
			}

			if (!pass) {
				if (statusUnavailable === "timeout") {
					console.log(
						chalk.yellow("  Daemon is not responding (its event loop may be blocked); the pass result is unknown."),
					);
					console.log(
						chalk.dim("  Check `signet daemon logs` for the pass error; a restart may not clear a wedged worker."),
					);
				} else if (statusUnavailable !== null) {
					console.log(
						chalk.yellow(
							`  Could not retrieve pass result (${statusUnavailable === "offline" ? "daemon unreachable" : "daemon returned an error"}).`,
						),
					);
					console.log(chalk.dim("  Check `signet dream status` once the daemon is healthy."));
				} else {
					console.log(
						chalk.yellow(`  Pass ${accepted.passId} did not appear in status within ${Math.round(maxWait / 1000)}s.`),
					);
					console.log(chalk.dim("  Check `signet dream status` for the pass outcome."));
				}
				console.log();
				return;
			}

			if (pass.status === "running") {
				console.log(chalk.yellow(`  Pass ${pass.id} is still running after ${Math.round(maxWait / 1000)}s.`));
				console.log(chalk.dim("  Check `signet dream status` for the outcome."));
				console.log();
				return;
			}

			if (pass.status === "failed") {
				console.error(chalk.red("  Dreaming pass failed"));
				if (pass.error) console.error(chalk.red(`  Error: ${pass.error}`));
				process.exit(1);
			}

			const attributedPass = (await decorate([pass]))[0];
			if (attributedPass) printResultAttribution(attributedPass);
			console.log(chalk.green("  Dreaming pass complete"));
			console.log(`  ${chalk.dim("Pass ID:")}    ${pass.id}`);
			console.log(`  ${chalk.dim("Applied:")}    ${pass.mutationsApplied ?? 0} mutations`);
			console.log(`  ${chalk.dim("Skipped:")}    ${pass.mutationsSkipped ?? 0} mutations`);
			console.log(`  ${chalk.dim("Failed:")}     ${pass.mutationsFailed ?? 0} mutations`);

			const usage = formatTokenUsage(pass);
			if (usage) console.log(`  ${chalk.dim("Tokens:")}    ${usage}`);
			const servedBy = formatServedBy(pass);
			if (servedBy) console.log(`  ${chalk.dim("Served by:")} ${servedBy}`);
			if (pass.summary) console.log(`  ${chalk.dim("Summary:")}    ${pass.summary}`);
			console.log();
		});
}
