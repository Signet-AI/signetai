import type { Hono } from "hono";
import { reloadRuntimeConfig } from "../../config/runtime-config-store";
import { configuredHarnesses as readConfiguredHarnesses } from "../../config/workspace-settings";
import { enumerateHarnessConnectors, inspectHarnessConnector } from "../../harness/health/health.js";
import { inspectGeneratedMemory } from "../../harness/identity/generated-memory.js";
import { projectHarnessIdentities } from "../../harness/identity/projection.js";
import { logger } from "../../runtime/logging/logger.js";
import { AGENTS_DIR, harnessLastSeen } from "./state.js";

const retiredConnectors = {
	error: "Filesystem connectors are retired; use Sources",
	code: "CONNECTORS_RETIRED",
	replacement: { method: "POST", path: "/api/sources/obsidian" },
	sources: "/api/sources",
} as const;

export function registerConnectorRoutes(app: Hono): void {
	app.all("/api/connectors", (c) => c.json(retiredConnectors, 410));
	app.all("/api/connectors/*", (c) => c.json(retiredConnectors, 410));

	app.get("/api/harnesses", async (c) => {
		const configuredHarnesses = readConfiguredHarnesses(AGENTS_DIR);
		const connectors = await enumerateHarnessConnectors(configuredHarnesses, harnessLastSeen, c.req.raw.signal);
		const harnesses = connectors.map((connector) => ({
			name: connector.displayName,
			id: connector.id,
			icon: connector.icon,
			path: connector.configPath ?? "",
			exists: connector.detected,
			lastSeen: connector.lastSeen,
		}));

		return c.json({ harnesses, connectors, configuredHarnesses });
	});

	app.get("/api/harnesses/:id/health", async (c) => {
		const id = c.req.param("id");
		const configuredHarnesses = readConfiguredHarnesses(AGENTS_DIR);
		const connector = await inspectHarnessConnector(id, configuredHarnesses, harnessLastSeen, c.req.raw.signal);
		if (!connector) return c.json({ error: "Unsupported harness connector." }, 404);
		return c.json(connector);
	});

	app.post("/api/harnesses/regenerate", async (c) => {
		const config = reloadRuntimeConfig(AGENTS_DIR);
		if (config?.valid === false) return c.json({ success: false, error: `Invalid agent.yaml: ${config.error}` }, 409);
		const report = await projectHarnessIdentities(AGENTS_DIR, inspectGeneratedMemory);
		if (report.source === "missing")
			return c.json({ success: false, error: `No AGENTS.md in ${AGENTS_DIR} to regenerate from` }, 404);
		if (report.failed.length > 0)
			return c.json({ success: false, error: `Could not regenerate ${report.failed.join(", ")}` }, 500);
		logger.info("harness", "Harness configs regenerated");
		return c.json({
			success: true,
			message:
				report.otherWorkspace.length > 0
					? `Configs regenerated. Skipped ${report.otherWorkspace.map((skip) => skip.harness).join(", ")}: installed for another workspace`
					: "Configs regenerated successfully",
			skipped: report.otherWorkspace.map((skip) => ({ ...skip, reason: "installed for another workspace" })),
			output: [...report.written, ...report.removed].join("\n"),
			omitted: report.omitted,
		});
	});
}
