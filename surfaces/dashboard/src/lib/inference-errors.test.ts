import { describe, expect, it } from "bun:test";
import { catalogModelWarnings, routeTargetNotes } from "@/lib/inference-errors";

describe("routeTargetNotes", () => {
	it("explains unavailable targets, unverified account models, and recent failures", () => {
		expect(
			routeTargetNotes({
				runtimeSnapshot: {
					targets: {
						"chatgpt/default": { available: false, unavailableReason: "model gpt-5.5 is not offered" },
						"chatgpt/mini": { available: true },
						"api/default": { available: true },
					},
				},
				modelAccess: {
					"chatgpt/default": { state: "unsupported", model: "gpt-5.5", reason: "not offered" },
					"chatgpt/mini": { state: "unverified", model: "gpt-6-luna", reason: "HTTP 503" },
				},
				recentFailures: {
					"chatgpt/default": { at: "2026-12-20T21:10:00.000Z", error: "model rejected" },
					"api/default": { at: "2026-12-20T21:15:00.000Z", error: "HTTP 500" },
				},
			}),
		).toEqual([
			"chatgpt/default: model gpt-5.5 is not offered",
			"chatgpt/mini: gpt-6-luna not checked against the signed-in account (HTTP 503)",
			"api/default: last request failed at 2026-12-20T21:15:00.000Z: HTTP 500",
		]);
	});
});

describe("catalogModelWarnings", () => {
	it("lists catalog errors and account model lists that could not be checked", () => {
		expect(
			catalogModelWarnings({
				providers: [],
				models: {},
				modelErrors: { broken: "catalog failed" },
				modelAccess: {
					"openai-codex": { state: "unverified", reason: "HTTP 503" },
					other: { state: "verified" },
				},
				oauthProviders: [],
				acpxAgents: [],
			}),
		).toEqual([
			["broken", "catalog failed"],
			["openai-codex", "models not checked against the signed-in account: HTTP 503"],
		]);
	});
});
