import { z } from "zod";
import { finish } from "./core-guardrails.ts";

export const requiredJobs = ["architecture", "build", "test", "core-rust", "core-asan", "core-ordering"] as const;

export function auditRequiredJobs(value: unknown): readonly string[] {
	const results = z.record(z.string(), z.object({ result: z.string() })).parse(value);
	return requiredJobs
		.filter((name) => results[name]?.result !== "success")
		.map((name) => `Required job did not succeed: ${name}`);
}

if (import.meta.main) finish(auditRequiredJobs(JSON.parse(process.env.REQUIRED_RESULTS ?? "null")));
