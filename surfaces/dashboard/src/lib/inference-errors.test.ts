import { describe, expect, it } from "bun:test";
import type { InferenceCatalog } from "@/lib/api";
import { catalogModelLabel, catalogModelWarnings, routeTargetNotes } from "@/lib/inference-errors";

const model = (id: string) => ({ id, name: id, contextWindow: 1, input: ["text"], reasoning: false });

describe("routeTargetNotes", () => {
	it("explains unavailable targets, account model lists, and recent failures", () => {
		expect(
			routeTargetNotes({
				runtimeSnapshot: {
					targets: {
						"chatgpt/default": { available: false, unavailableReason: "The 'gpt-5.5' model is not supported" },
						"chatgpt/mini": { available: true },
						"chatgpt/luna": { available: true },
						"api/default": { available: true },
					},
				},
				modelAccess: {
					"chatgpt/mini": { state: "not_listed", model: "gpt-6-mini", reason: "not listed" },
					"chatgpt/luna": { state: "unverified", model: "gpt-6-luna", reason: "HTTP 503" },
				},
				recentFailures: {
					"chatgpt/default": { at: "2026-12-20T21:10:00.000Z", error: "model rejected" },
					"api/default": { at: "2026-12-20T21:15:00.000Z", error: "HTTP 500" },
				},
			}),
		).toEqual([
			"chatgpt/default: The 'gpt-5.5' model is not supported",
			"chatgpt/mini: gpt-6-mini is not listed for the signed-in account",
			"chatgpt/luna: gpt-6-luna not checked against the signed-in account (HTTP 503)",
			"api/default: last request failed at 2026-12-20T21:15:00.000Z: HTTP 500",
		]);
	});
});

describe("catalog account models", () => {
	const catalog: InferenceCatalog = {
		providers: [],
		models: { "openai-codex": [model("gpt-6-luna"), model("gpt-6.2-sol")], other: [model("x")] },
		modelErrors: { broken: "catalog failed" },
		modelAccess: {
			"openai-codex": { state: "listed", models: ["gpt-6-luna"] },
			other: { state: "unverified", reason: "HTTP 503" },
		},
		oauthProviders: [],
		acpxAgents: [],
	};

	it("lists catalog errors, unlisted models, and lists that could not be checked", () => {
		expect(catalogModelWarnings(catalog)).toEqual([
			["broken", "catalog failed"],
			["openai-codex", "not listed for the signed-in account: gpt-6.2-sol"],
			["other", "models not checked against the signed-in account: HTTP 503"],
		]);
	});

	it("keeps unlisted models selectable and labels them", () => {
		expect(catalogModelLabel(catalog, "openai-codex", model("gpt-6.2-sol"))).toBe(
			"gpt-6.2-sol (gpt-6.2-sol) · not listed for your account",
		);
		expect(catalogModelLabel(catalog, "openai-codex", model("gpt-6-luna"))).toBe("gpt-6-luna (gpt-6-luna)");
		expect(catalogModelLabel(catalog, "other", model("x"))).toBe("x (x)");
	});
});
