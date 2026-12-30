import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface FakeLaunchctl {
	readonly calls: () => string[];
	readonly restore: () => void;
}

export function installFakeLaunchctl(
	root: string,
	options: { readonly current: number; readonly legacy?: number; readonly terminatesCaller?: "current" | "legacy" },
): FakeLaunchctl {
	const bin = join(root, "launchctl-bin");
	const log = join(root, "launchctl.log");
	const released = join(root, "launchctl.released");
	mkdirSync(bin, { recursive: true });
	const wait = `kill -TERM $PPID; while [ -d '${bin}' ] && [ ! -e '${released}' ]; do sleep 0.05; done`;
	const program = join(bin, "launchctl");
	writeFileSync(
		program,
		`#!/bin/sh
echo "$*" >> '${log}'
case "$2" in
*/ai.signet.daemon) ${options.terminatesCaller === "legacy" ? "kill -TERM $PPID; sleep 0.2;" : ""} exit ${options.legacy ?? 3} ;;
esac
${options.terminatesCaller === "current" ? wait : ""}
[ ${options.current} = 0 ] || echo "Boot-out failed: ${options.current}: stand-in" >&2
exit ${options.current}
`,
	);
	chmodSync(program, 0o755);
	const previous = process.env.PATH;
	process.env.PATH = [bin, previous ?? ""].join(delimiter);
	return {
		calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
		restore: () => {
			writeFileSync(released, "");
			process.env.PATH = previous;
		},
	};
}
