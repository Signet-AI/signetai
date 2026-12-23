import { existsSync } from "node:fs";
import { join } from "node:path";
import { findLaunchdExecutable, loadConfiguredHarnesses, spawnHidden as spawn } from "@signet/core";
import type { Hono } from "hono";
import { enumerateHarnessConnectors, inspectHarnessConnector } from "../../harness/health/health.js";
import { resolveHarnessPythonCommand } from "../../harness/install/python.js";
import { logger } from "../../runtime/logging/logger.js";
import { which } from "../../runtime/service/which.js";
import { AGENTS_DIR, harnessLastSeen, SCRIPTS_DIR } from "./state.js";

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
		const configuredHarnesses = loadConfiguredHarnesses(AGENTS_DIR);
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
		const configuredHarnesses = loadConfiguredHarnesses(AGENTS_DIR);
		const connector = await inspectHarnessConnector(id, configuredHarnesses, harnessLastSeen, c.req.raw.signal);
		if (!connector) return c.json({ error: "Unsupported harness connector." }, 404);
		return c.json(connector);
	});

	app.post("/api/harnesses/regenerate", async (c) => {
		return new Promise<Response>((resolve) => {
			const script = join(SCRIPTS_DIR, "generate-harness-configs.py");

			if (!existsSync(script)) {
				resolve(c.json({ success: false, error: "Regeneration script not found" }, 404));
				return;
			}

			const python = resolveHarnessPythonCommand(
				process.platform,
				which,
				process.platform === "darwin" ? (findLaunchdExecutable("python3") ?? undefined) : undefined,
			);
			if (python === null) {
				resolve(c.json({ success: false, error: "Python 3 executable not found" }, 500));
				return;
			}
			const proc = spawn(python.executable, [...python.args, script], {
				timeout: 10000,
				cwd: AGENTS_DIR,
			});

			let stdout = "";
			let stderr = "";

			proc.stdout.on("data", (data) => {
				stdout += data.toString();
			});
			proc.stderr.on("data", (data) => {
				stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (code === 0) {
					logger.info("harness", "Harness configs regenerated");
					resolve(
						c.json({
							success: true,
							message: "Configs regenerated successfully",
							output: stdout,
						}),
					);
				} else {
					resolve(
						c.json(
							{
								success: false,
								error: stderr || `Script exited with code ${code}`,
							},
							500,
						),
					);
				}
			});

			proc.on("error", (err) => {
				resolve(c.json({ success: false, error: err.message }, 500));
			});
		});
	});
}
