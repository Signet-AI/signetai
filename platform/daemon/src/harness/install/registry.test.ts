import { expect, test } from "bun:test";
import { BaseConnector, type ConnectorHealth, type InstallResult, type UninstallResult } from "@signet/connector-base";
import { inspectRegisteredConnector, type HarnessRegistry } from "./registry";

class HealthyConnector extends BaseConnector {
	readonly name = "Alpha Harness";
	readonly harnessId = "alpha";

	getIconAsset(): string {
		return "alpha.svg";
	}

	async install(_basePath: string): Promise<InstallResult> {
		return { success: true, message: "installed", filesWritten: [] };
	}

	protected async removeSignatures(): Promise<UninstallResult> {
		return { filesRemoved: [] };
	}

	isInstalled(): boolean {
		return true;
	}

	getConfigPath(): string {
		return "/tmp/alpha-config-that-is-not-used";
	}
}

class NeedsAuthConnector extends HealthyConnector {
	readonly name = "Bravo Harness";
	readonly harnessId = "bravo";

	isInstalled(): boolean {
		return false;
	}

	isDetected(): boolean {
		return true;
	}

	async inspectHealth(): Promise<ConnectorHealth> {
		return { status: "needs-auth", message: "Credentials expired." };
	}
	getConfigPath(): string {
		return "/tmp/bravo-config-that-is-not-used";
	}
}

class BrokenHealthConnector extends HealthyConnector {
	readonly name = "Charlie Harness";
	readonly harnessId = "charlie";

	isInstalled(): boolean {
		return false;
	}

	isDetected(): boolean {
		return true;
	}

	async inspectHealth(): Promise<ConnectorHealth> {
		throw new Error("probe unavailable");
	}
	getConfigPath(): string {
		return "/tmp/charlie-config-that-is-not-used";
	}
}

test("enumeration follows the supplied registry and isolates connector failures", async () => {
	const registry: HarnessRegistry = {
		alpha: async () => new HealthyConnector(),
		bravo: async () => new NeedsAuthConnector(),
		charlie: async () => new BrokenHealthConnector(),
		missing: async () => {
			throw new Error("bundle missing");
		},
	};

	const statuses = await Promise.all(
		Object.entries(registry).map(([id, loader]) =>
			inspectRegisteredConnector(
				id,
				loader,
				["bravo", "missing"].includes(id),
				id === "bravo" ? "2026-09-09T12:00:00.000Z" : null,
				"2026-09-09T12:01:00.000Z",
			),
		),
	);

	expect(statuses.map((status) => status.id)).toEqual(["alpha", "bravo", "charlie", "missing"]);
	expect(statuses.find((status) => status.id === "alpha")).toMatchObject({
		available: true,
		icon: "alpha.svg",
		installed: true,
		relevant: true,
		health: { status: "unknown", checkedAt: "2026-09-09T12:01:00.000Z" },
	});
	expect(statuses.find((status) => status.id === "bravo")).toMatchObject({
		configured: true,
		detected: true,
		relevant: true,
		health: { status: "needs-auth", message: "Credentials expired." },
	});
	expect(statuses.find((status) => status.id === "charlie")).toMatchObject({
		available: true,
		relevant: true,
		inspectionStatus: "unavailable",
		health: { status: "unknown", message: "Health inspection failed: probe unavailable" },
	});
	expect(statuses.find((status) => status.id === "missing")).toMatchObject({
		available: false,
		configured: true,
		relevant: true,
		inspectionStatus: "unavailable",
		health: { status: "unknown", message: "Connector plugin failed to load: bundle missing" },
	});
});

test("base recovery actions reuse the connector's canonical install path", async () => {
	let installCalls = 0;
	class RecordingConnector extends HealthyConnector {
		async install(_basePath: string): Promise<InstallResult> {
			installCalls += 1;
			return { success: true, message: "reconciled", filesWritten: [] };
		}
	}

	const connector = new RecordingConnector();
	await connector.repair("/workspace");
	await connector.reinitialize("/workspace");

	expect(installCalls).toBe(2);
	expect(connector.getRecoveryCapabilities()).toEqual({
		repair: true,
		reinitialize: true,
		reinitializeRequiresConfirmation: true,
	});
});

test("installation markers do not report disabled or missing Codex runtime as healthy", async () => {
	const { CodexConnector } = await import("@signet/connector-codex");
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { join } = await import("node:path");
	const dir = mkdtempSync("/tmp/signet-codex-health-");
	class FixtureCodex extends CodexConnector {
		protected getCodexHome(): string {
			return dir;
		}
	}
	try {
		for (const enabled of [false, true]) {
			writeFileSync(join(dir, "config.toml"), `[plugins."signet@signet-local"]\nenabled = ${enabled}\n`);
			const result = await inspectRegisteredConnector(
				"codex",
				async () => new FixtureCodex(),
				true,
				null,
				new Date().toISOString(),
			);
			expect(result.installed).toBe(true);
			expect(result.health.status).toBe("unknown");
			expect(result.health.message).toContain("does not check runtime health");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unreadable installation files are an unavailable inspection, not a broken connector", async () => {
	class UnreadableConnector extends HealthyConnector {
		isInstalled(): boolean {
			throw new Error("configuration unavailable");
		}
	}
	const health = await new UnreadableConnector().inspectHealth();
	expect(health).toEqual({ status: "unknown", message: "Health inspection failed: configuration unavailable" });
	const result = await inspectRegisteredConnector(
		"alpha",
		async () => new UnreadableConnector(),
		true,
		null,
		new Date().toISOString(),
	);
	expect(result.inspectionStatus).toBe("unavailable");
	expect(result.health.status).toBe("unknown");
	expect(result.icon).toBe("alpha.svg");
});
