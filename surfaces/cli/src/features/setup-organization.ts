import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { normalizePublicUrl, parseSimpleYaml, PUBLIC_URL_RULE, resolveWorkspaceLayout } from "@signet/core";
import { SignetTransport, SignetError } from "../../../../libs/sdk/src/index.js";
import { readKeyFile } from "../../../../libs/sdk/src/node.js";
import { unsupportedFlags } from "./setup-flags.js";
import { runDashboardSetupBootstrap } from "./setup-fresh.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";
import { resolveDaemonNetwork } from "../lib/network.js";
import { assertHostPortAvailable, resolveHostOrigin } from "../lib/host-target.js";

export async function setupOrganizationHost(
	options: SetupWizardOptions,
	deps: Pick<SetupDeps, "AGENTS_DIR" | "DEFAULT_PORT" | "normalizeAgentPath" | "getTemplatesDir" | "startDaemon">,
) {
	const origin = resolveHostOrigin(options.port, process.env, deps.DEFAULT_PORT);
	const publicUrl = normalizePublicUrl(options.publicUrl ?? origin);
	if (!publicUrl) throw new SignetError(PUBLIC_URL_RULE, "invalid_public_url");
	const refused = unsupportedFlags(options, "host");
	if (refused.length > 0)
		throw new SignetError(
			`These flags are not supported with --host: ${refused.join(", ")}. Configure providers and harnesses after claiming the instance`,
			"invalid_host_options",
		);
	const basePath = deps.normalizeAgentPath(options.path ?? deps.AGENTS_DIR);
	if (options.dryRun) {
		console.log(JSON.stringify({ host: true, path: basePath, origin, publicUrl, mode: "team", dryRun: true }));
		return;
	}
	await assertHostPortAvailable(origin, resolveDaemonNetwork(basePath, process.env).bind);
	const local = new SignetTransport({
		baseUrl: origin,
		retries: 0,
		timeoutMs: 2000,
	});

	let exists = false;
	try {
		await access(join(basePath, "agent.yaml"));
		exists = true;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	if (exists) {
		const source = await readFile(join(basePath, "agent.yaml"), "utf8");
		const config = parseSimpleYaml(source);
		if (
			typeof config.auth !== "object" ||
			config.auth === null ||
			!("mode" in config.auth) ||
			config.auth.mode !== "team"
		)
			throw new SignetError(
				"This is an existing personal workspace; run signet org convert to turn it into an organization",
				"workspace_exists",
			);
	} else {
		await runDashboardSetupBootstrap(
			basePath,
			{
				allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
				createLocalBackup: options.createLocalBackup === true,
				organization: true,
			},
			deps,
		);
	}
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
