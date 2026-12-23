import type { OperationOutcome } from "@signet/core-binding";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type Settled<T> =
	T extends PromiseLike<unknown> ? never : T extends object ? { readonly [K in keyof T]: Settled<T[K]> } : T;

export function json<T>(c: Context, body: T & Settled<T>, status: ContentfulStatusCode = 200): Response {
	return c.json(body, status);
}

export function outcomeStatus(outcome: OperationOutcome): ContentfulStatusCode {
	switch (outcome.status) {
		case "completed":
		case "partial":
		case "skipped":
			return 200;
		case "accepted":
			return 202;
		case "invalid":
			return 400;
		case "unavailable":
			return 503;
		case "failed":
			return 500;
		case "refused":
			if (outcome.kind === "policy") return 403;
			if (outcome.kind === "conflict") return 409;
			if (outcome.kind === "retired") return 410;
			return 429;
	}
}

function retryAfterMs(outcome: OperationOutcome): number | undefined {
	if (outcome.status === "unavailable") return outcome.retryAfterMs;
	if (outcome.status === "refused") return outcome.retryAfterMs;
	return undefined;
}

function send(c: Context, outcome: OperationOutcome, body: object, status = outcomeStatus(outcome)): Response {
	const retry = retryAfterMs(outcome);
	if (retry !== undefined) c.header("Retry-After", String(Math.max(1, Math.ceil(retry / 1000))));
	return c.json({ ...body, outcome }, status);
}

export function respondOutcome<T extends object>(
	c: Context,
	outcome: OperationOutcome,
	body: T & Settled<T>,
): Response {
	return send(c, outcome, body);
}

export function respondInvalid(c: Context, field: string, reason: string): Response {
	return respondOutcome(c, { status: "invalid", field, reason }, { error: field ? `${field}: ${reason}` : reason });
}

export function respondRepair<T extends { readonly outcome: OperationOutcome }>(
	c: Context,
	result: T & Settled<T>,
	status?: 404 | 422,
): Response {
	return send(c, result.outcome, { ...result, success: result.outcome.status === "completed" }, status);
}
