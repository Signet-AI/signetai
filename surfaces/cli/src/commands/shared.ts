import { type Command, Option } from "commander";

export interface PathOptions {
	path?: string;
}

export interface RuntimeOptions {
	runtime?: string;
	daemonJsPath?: string;
}

export interface StartOptions extends PathOptions, RuntimeOptions {}

export interface StatusOptions extends PathOptions {
	json?: boolean;
}

export interface RestartOptions extends PathOptions, RuntimeOptions {
	json?: boolean;
	wait?: boolean;
	openclaw?: boolean;
	sync?: boolean;
}

export interface LogOptions extends PathOptions {
	json?: boolean;
	lines?: string;
	follow?: boolean;
	level?: string;
	category?: string;
}

export function withPath(cmd: Command): Command {
	return cmd.option("-p, --path <path>", "Base path for agent files");
}

export function withRuntime(cmd: Command): Command {
	return cmd
		.option("--runtime <runtime>", "Daemon runtime: compiled or bun-js")
		.option("--daemon-js-path <path>", "Built daemon.js to run with bun-js (overrides SIGNET_DAEMON_JS_PATH)");
}

export function withJson(cmd: Command): Command {
	return cmd.option("--json", "Output as JSON");
}

export function withLogOptions(cmd: Command): Command {
	return withPath(cmd)
		.option("--json", "Output organization logs as JSON (NDJSON with --follow)")
		.option("-n, --lines <lines>", "Number of lines to show", "50")
		.option("-f, --follow", "Follow log output in real-time")
		.addOption(
			new Option("-l, --level <level>", "Show this level and higher").choices(["debug", "info", "warn", "error"]),
		)
		.option("-c, --category <category>", "Filter by category (daemon, api, memory, sync, git, watcher)");
}
