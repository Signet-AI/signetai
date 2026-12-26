import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizePublicUrl, parseSimpleYaml, PUBLIC_URL_RULE, resolveWorkspaceLayout } from "@signet/core";
import { SignetTransport, SignetError } from "../../../../libs/sdk/src/index.js";
import { readKeyFile } from "../../../../libs/sdk/src/node.js";
import type { SetupFlags } from "./setup-flags.js";
import { assertNoExistingWorkspaceDatabase, runDashboardSetupBootstrap } from "./setup-fresh.js";
import { assertSetupProtection } from "./setup-protection.js";
import { readRecord } from "./setup-shared.js";
import type { SetupDeps } from "./setup-types.js";
import { resolveDaemonNetwork } from "../lib/network.js";
import { assertHostPortAvailable, resolveHostOrigin } from "../lib/host-target.js";

export interface HostAdmission {
	readonly branch: "host";
	readonly flags: SetupFlags;
	readonly basePath: string;
	readonly origin: string;
	readonly publicUrl: string;
	readonly exists: boolean;
}

export function admitOrganizationHost(
	flags: SetupFlags,
	deps: Pick<SetupDeps, "AGENTS_DIR" | "DEFAULT_PORT" | "normalizeAgentPath">,
): HostAdmission {
	const origin = resolveHostOrigin(flags.port, process.env, deps.DEFAULT_PORT);
	const publicUrl = normalizePublicUrl(flags.publicUrl ?? origin);
	if (!publicUrl) throw new SignetError(PUBLIC_URL_RULE, "invalid_public_url");
	const basePath = deps.normalizeAgentPath(flags.path ?? deps.AGENTS_DIR);
	const manifest = join(basePath, "agent.yaml");
	const exists = existsSync(manifest);
	if (!exists) {
		assertNoExistingWorkspaceDatabase(basePath);
		assertSetupProtection(basePath, flags);
	} else if (readRecord(parseSimpleYaml(readFileSync(manifest, "utf8")).auth).mode !== "team") {
		throw new SignetError(
			"This is an existing personal workspace; run signet org convert to turn it into an organization",
			"workspace_exists",
		);
	}
	return { branch: "host", flags, basePath, origin, publicUrl, exists };
}

export async function setupOrganizationHost(
	{ flags, basePath, origin, publicUrl, exists }: HostAdmission,
	deps: Pick<SetupDeps, "getTemplatesDir" | "startDaemon">,
): Promise<void> {
	await assertHostPortAvailable(origin, resolveDaemonNetwork(basePath, process.env).bind);
	const local = new SignetTransport({ baseUrl: origin, retries: 0, timeoutMs: 2000 });
	if (!exists)
		await runDashboardSetupBootstrap(
			basePath,
			{
				allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
				createLocalBackup: flags.createLocalBackup === true,
				organization: true,
			},
			deps,
		);
	if (!(await deps.startDaemon(basePath, undefined, { origin })))
		throw new SignetError(
			"Organization workspace created, but daemon startup failed; fix startup and rerun --host",
			"daemon_start_failed",
		);
	const launchedPid = Number((await readFile(join(resolveWorkspaceLayout(basePath).runtime, "pid"), "utf8")).trim());
	const health = await local.get<{ agentsDir: string; pid: number }>("/health");
	if (
		!Number.isSafeInteger(launchedPid) ||
		launchedPid <= 0 ||
		health.pid !== launchedPid ||
		health.agentsDir !== basePath
	)
		throw new SignetError("Daemon readiness belongs to another workspace", "workspace_conflict");
	const setupToken = await readKeyFile(join(resolveWorkspaceLayout(basePath).runtime, "setup-token"));
	const publicClient = new SignetTransport({ baseUrl: publicUrl, retries: 0, timeoutMs: 10_000 });
	const prepared = await publicClient.post<{ prepared: boolean; publicUrl: string }>("/api/org/bootstrap", {
		setupToken,
		publicUrl,
	});
	if (!prepared.prepared || prepared.publicUrl !== publicUrl)
		throw new SignetError("Public URL did not confirm this instance's setup nonce", "public_url_unverified");
	console.error(
		"This instance uses team authentication. Do not deploy hybrid mode behind an untrusted reverse proxy. Configure providers and sources after claiming; no server harnesses were installed.",
	);
	console.log(`Daemon: ${origin}\nSetup URL: ${publicUrl}/auth/setup\nOne-time setup token: ${setupToken}`);
}
