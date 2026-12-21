import { chooseSetupEntry } from "../features/setup-entry.js";
import {
	EMBEDDING_PROVIDER_CHOICES,
	EXTRACTION_PROVIDER_CHOICES,
	SETUP_HARNESS_CHOICES,
} from "../features/setup-shared.js";
import chalk from "chalk";
import type { Command } from "commander";
import { withJson, withPath } from "./shared.js";

interface SetupOptions {
	join?: string;
	host?: boolean;
	port?: string;
	publicUrl?: string;
	deviceCode?: boolean;
	path?: string;
	nonInteractive?: boolean;
	name?: string;
	description?: string;
	deploymentType?: string;
	networkMode?: string;
	harness?: string[];
	embeddingProvider?: string;
	embeddingModel?: string;
	extractionProvider?: string;
	extractionModel?: string;
	extractionEndpoint?: string;
	aggregateRecallProvider?: string;
	aggregateRecallModel?: string;
	aggregateRecallEndpoint?: string;
	openclawRuntimePath?: string;
	configureOpenclawWorkspace?: boolean;
	openDashboard?: boolean;
	skipGit?: boolean;
	allowUnprotectedWorkspace?: boolean;
	createLocalBackup?: boolean;
	disableSignetSecrets?: boolean;
	withGraphiq?: boolean;
	disableGraphiq?: boolean;
	schema?: boolean;
	file?: string;
	json?: string;
	dryRun?: boolean;
	enableDreaming?: boolean;
	agent?: string[];
	remoteUrl?: string;
	obsidianSource?: string[];
}

interface PathOptions {
	path?: string;
}

interface StatusOptions extends PathOptions {
	json?: boolean;
	target?: string;
}

interface InstallOptions {
	binDir?: string;
	force?: boolean;
	json?: boolean;
	connectorAssets?: string;
	daemonJsAssets?: string;
}

interface AppDeps {
	readonly collectListOption: (value: string, previous: string[]) => string[];
	readonly configureAgent: () => Promise<void>;
	readonly installNative: (options: InstallOptions) => Promise<void>;
	readonly launchDashboard: (options: PathOptions) => Promise<void>;
	readonly migrateSchema: (options: PathOptions) => Promise<void>;
	readonly setupWizard: (options: SetupOptions) => Promise<void>;
	readonly showDoctor: (options: StatusOptions) => Promise<void>;
	readonly showStatus: (options: StatusOptions) => Promise<void>;
	readonly syncTemplates: () => Promise<void>;
}

export function registerAppCommands(program: Command, deps: AppDeps): void {
	program
		.command("install")
		.description("Install the compiled Signet binary on PATH")
		.option("--bin-dir <path>", "Directory where the signet binary should be installed")
		.option("--force", "Replace an existing signet binary")
		.option("--json", "Output install result as JSON")
		.option(
			"--connector-assets <path>",
			"Path to a connector-asset tarball (signet-connectors-*.tar.gz) to extract alongside the binary",
		)
		.option(
			"--daemon-js-assets <path>",
			"Path to the production Bun daemon bundle tarball to extract alongside the binary",
		)
		.action(deps.installNative);

	program
		.command("setup")
		.description("Initialize Signet and open setup in the dashboard")
		.option("--join <url>", "Join an organization without creating a local workspace")
		.option("--host", "Create an organization instance on this machine")
		.option("--port <port>", "Listen port for the organization daemon")
		.option("--public-url <url>", "Checked public URL for --host")
		.option("--device-code", "Print the sign-in URL without opening a browser")
		.option("-p, --path <path>", "Base path for agent files")
		.option("--non-interactive", "Run setup without prompts")
		.option("--name <name>", "Agent name (non-interactive mode)")
		.option("--description <description>", "Agent description (non-interactive mode)")
		.option(
			"--deployment-type <type>",
			"Deployment context (local, vps, server). Adjusts non-interactive inferred defaults.",
		)
		.option("--network-mode <mode>", "Daemon network mode in non-interactive mode (localhost, tailscale)")
		.option(
			"--harness <harness>",
			`Harness to configure (repeatable or comma-separated: ${SETUP_HARNESS_CHOICES.join(", ")})`,
			deps.collectListOption,
			[],
		)
		.option(
			"--embedding-provider <provider>",
			`Embedding provider in non-interactive mode (${EMBEDDING_PROVIDER_CHOICES.join(", ")})`,
		)
		.option("--embedding-model <model>", "Embedding model in non-interactive mode")
		.option(
			"--extraction-provider <provider>",
			`Extraction provider in non-interactive mode (${EXTRACTION_PROVIDER_CHOICES.join(", ")})`,
		)
		.option("--extraction-model <model>", "Extraction model in non-interactive mode")
		.option("--extraction-endpoint <url>", "OpenAI-compatible extraction endpoint in non-interactive mode")
		.option("--aggregate-recall-provider <provider>", "Distinct provider for aggregate recall (non-interactive mode)")
		.option("--aggregate-recall-model <model>", "Model for aggregate recall (non-interactive mode)")
		.option("--aggregate-recall-endpoint <url>", "OpenAI-compatible aggregate-recall endpoint (non-interactive mode)")
		.option("--openclaw-runtime-path <mode>", "OpenClaw runtime path in non-interactive mode (plugin, legacy)")
		.option(
			"--configure-openclaw-workspace",
			"Patch discovered OpenClaw configs to use the selected setup path in non-interactive mode",
		)
		.option("--open-dashboard", "Open dashboard after setup in non-interactive mode")
		.option("--skip-git", "Skip git initialization and setup commits in non-interactive mode")
		.option(
			"--allow-unprotected-workspace",
			"Allow setup to finish without remote origin or local snapshot when OpenClaw points at this workspace",
		)
		.option(
			"--create-local-backup",
			"Create a local snapshot backup automatically when OpenClaw points at this workspace and no origin remote exists",
		)
		.option(
			"--disable-signet-secrets",
			"Leave the bundled Signet Secrets core plugin installed but disabled during setup",
		)
		.option("--with-graphiq", "Install and enable the optional GraphIQ code retrieval plugin")
		.option("--disable-graphiq", "Leave the optional GraphIQ plugin disabled during setup")
		.option("--schema", "Print the JSON Schema for the setup plan (for --json/--file payloads) and exit")
		.option("--file <path>", "Apply a setup plan from a JSON file (headless, no prompts)")
		.option("--json <plan>", "Apply an inline setup plan JSON string (headless, no prompts)")
		.option("--dry-run", "Resolve and print the setup plan, then exit without applying")
		.option(
			"--enable-dreaming",
			"Enable background memory consolidation for an existing workspace (fresh setups default on and ask during provider/model onboarding)",
		)
		.option("--remote-url <url>", "Point this workspace at a remote daemon instead of starting a local one")
		.option(
			"--obsidian-source <path[::name]>",
			"Connect an Obsidian vault source (repeatable). Optionally name it with path::name",
			deps.collectListOption,
			[],
		)
		.option(
			"--agent <name:policy[:group]>",
			"Add a named agent to the roster (repeatable). policy: isolated|shared|group",
			deps.collectListOption,
			[],
		)
		.option(
			"--identity-preset <preset>",
			"Identity preset for startup/special prompt files (minimal, hermes, openclaw, custom)",
		)
		.option("--identity-mode <mode>", "Identity management mode in non-interactive mode (managed, off)")
		.action(async (input: SetupOptions, command: Command) => {
			const supplied = Object.values(command.optsWithGlobals()).some(
				(value) => value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0),
			);
			const options: SetupOptions =
				!supplied && process.stdin.isTTY ? { ...input, ...(await chooseSetupEntry()) } : input;
			if (options.join && options.host) throw new Error("Choose --join or --host, not both");
			if (options.port !== undefined && !options.host)
				throw new Error("--port requires --host; --join does not launch a daemon");
			if (options.join) {
				if (options.path || options.harness?.length)
					throw new Error("Join does not create local workspace files; connect harnesses after signing in");
				await program.parseAsync(
					[
						"login",
						"--url",
						options.join,
						...(options.deviceCode ? ["--device-code"] : []),
						...(options.nonInteractive ? ["--non-interactive"] : []),
					],
					{ from: "user" },
				);
				return;
			}
			await deps.setupWizard(options);
		});

	const dashboard = program
		.command("dashboard")
		.alias("ui")
		.description("Open the web dashboard")
		.action(deps.launchDashboard);
	withPath(dashboard);

	const status = program
		.command("status")
		.allowExcessArguments(false)
		.description("Show agent and daemon status")
		.action(deps.showStatus);
	withJson(withPath(status));

	const doctor = program
		.command("doctor")
		.argument("[target]", "Optional doctor target (hermes)")
		.allowExcessArguments(false)
		.description("Run local health checks and suggest fixes")
		.action((target: string | undefined, options: StatusOptions) => deps.showDoctor({ ...options, target }));
	withJson(withPath(doctor));

	const migrate = program
		.command("migrate-schema")
		.description("Migrate database to unified schema")
		.action(deps.migrateSchema);
	withPath(migrate);

	program
		.command("configure")
		.alias("config")
		.description("Open setup and connection settings")
		.action(deps.configureAgent);

	program
		.command("sync")
		.description("Sync hooks, extensions, built-in templates, and skills")
		.action(() => deps.syncTemplates());
}

interface DefaultActionDeps {
	readonly agentsDir: string;
	readonly defaultPort: number;
	readonly getStatusReport: (
		basePath: string,
		deps: unknown,
	) => Promise<{
		installed: boolean;
		basePath: string;
		daemon: { running: boolean };
	}>;
	readonly signetBanner: () => string;
	readonly statusDeps: unknown;
}
export function registerDefaultAction(program: Command, deps: DefaultActionDeps): void {
	program.action(async (_options: unknown, command: Command) => {
		if (command.args.length > 0) {
			program.error(`error: unknown command '${command.args[0]}'`);
			return;
		}

		if (process.stdout.isTTY) {
			console.log(deps.signetBanner());
		}
		program.outputHelp();
		const report = await deps.getStatusReport(deps.agentsDir, deps.statusDeps);
		console.log();
		if (!report.installed) {
			console.log(chalk.dim("Run `signet setup` to initialize a workspace."));
		} else if (report.daemon.running) {
			console.log(chalk.dim(`Daemon running at http://127.0.0.1:${deps.defaultPort} • ${report.basePath}`));
		} else {
			console.log(chalk.dim("Workspace found. Run `signet daemon start` or `signet doctor`."));
		}
	});
}
