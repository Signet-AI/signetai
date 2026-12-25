import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { requiredJobs } from "./check-required-jobs.ts";
import { finish, root } from "./core-guardrails.ts";

const workflowSchema = z.object({
	on: z.record(z.string(), z.unknown()),
	jobs: z.record(
		z.string(),
		z
			.object({
				uses: z.string().optional(),
				if: z.union([z.string(), z.boolean()]).optional(),
				needs: z.array(z.string()).optional(),
				steps: z.array(z.object({ run: z.string().optional() }).passthrough()).optional(),
			})
			.passthrough(),
	),
});
const requiredWorkflows = ["core-rust", "core-asan", "core-ordering"] as const;

export function auditCoreCi(sources: Readonly<Record<string, string>>): readonly string[] {
	const baseline = workflowSchema.parse(parse(sources["pr-baseline"] ?? ""));
	const violations: string[] = [];
	if (!("pull_request" in baseline.on) || !("push" in baseline.on) || JSON.stringify(baseline.on).includes("paths"))
		violations.push("PR baseline must run on every PR and main push");
	const required = baseline.jobs.required;
	for (const name of requiredJobs) {
		if (!required?.needs?.includes(name)) violations.push(`Required baseline omits ${name}`);
	}
	if (required?.if !== "always()") violations.push("Required baseline must fail closed after skipped or failed jobs");
	for (const name of requiredWorkflows) {
		const job = baseline.jobs[name];
		if (job?.uses !== `./.github/workflows/${name}.yml` || job.if !== undefined)
			violations.push(`PR baseline must call ${name} unconditionally`);
		const workflow = workflowSchema.parse(parse(sources[name] ?? ""));
		if (!("workflow_call" in workflow.on)) violations.push(`${name} must be reusable`);
		const runs = Object.values(workflow.jobs)
			.flatMap((entry) => entry.steps ?? [])
			.map((step) => step.run ?? "")
			.join("\n");
		const gates: Readonly<Record<string, readonly string[]>> = {
			"core-rust": [
				"cargo fmt --check",
				"cargo clippy --locked --all-targets --all-features -- -D warnings",
				"--target wasm32-unknown-unknown",
				"bun scripts/check-core-header.ts",
				"bun scripts/check-core-types.ts",
				"bun scripts/audit-core-transactions.ts",
				"bun scripts/audit-parent-writes.ts",
			],
			"core-asan": [
				"build --release",
				"-Zbuild-std",
				"-p signet-core-napi",
				"-p signet-core-ffi",
				"SIGNET_CORE_FFI_PATH",
				"platform/core/binding/connection.test.ts",
				"LD_PRELOAD",
				"platform/core/binding/test",
				"platform/daemon/src/db/owner",
				"--shard=${{ matrix.shard }}/${{ strategy.job-total }}",
				"bun scripts/check-asan-reports.ts",
			],
			"core-ordering": ["tlc2.TLC", "WorkspaceOrdering.tla"],
		};
		for (const gate of gates[name] ?? []) if (!runs.includes(gate)) violations.push(`${name} omits gate ${gate}`);
		for (const entry of Object.values(workflow.jobs)) {
			if (
				entry["continue-on-error"] !== undefined ||
				(entry.steps ?? []).some(
					(step) => (step.if !== undefined && step.if !== "always()") || step["continue-on-error"] !== undefined,
				)
			)
				violations.push(`${name} must not skip or forgive gate steps`);
		}
		if (name === "core-asan") {
			const compiled = JSON.stringify(workflow.jobs);
			if (!compiled.includes("-Zsanitizer=address") || !compiled.includes("log_path="))
				violations.push("core-asan must instrument native code and collect child reports");
		}
		if (Object.values(workflow.jobs).some((entry) => entry.if !== undefined))
			violations.push(`${name} must not skip its gate jobs`);
	}
	return violations;
}

if (import.meta.main) {
	const sources = Object.fromEntries(
		["pr-baseline", ...requiredWorkflows].map((name) => [
			name,
			readFileSync(resolve(root, `.github/workflows/${name}.yml`), "utf8"),
		]),
	);
	finish(auditCoreCi(sources));
}
