import "../../../../tests/support/connector-safety.js";
import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { inTerminal } from "../lib/test-support/pty.js";
import { withSetupPrompt } from "./setup-terminal.js";

function fakeSpinner(events: string[], spinning = true) {
	return {
		get isSpinning() {
			return spinning;
		},
		stop() {
			events.push("stop");
			spinning = false;
			return this;
		},
		start() {
			events.push("start");
			spinning = true;
			return this;
		},
	};
}

describe("setup prompt terminal ownership", () => {
	it("stops the spinner before rendering a prompt and resumes after it returns", async () => {
		const events: string[] = [];
		const spinner = fakeSpinner(events);

		const answer = await withSetupPrompt(spinner, async () => {
			expect(spinner.isSpinning).toBe(false);
			events.push("prompt");
			return "answer";
		});

		expect(answer).toBe("answer");
		expect(events).toEqual(["stop", "prompt", "start"]);
		expect(spinner.isSpinning).toBe(true);
	});

	it("keeps the spinner stopped for the whole prompt lifetime", async () => {
		const events: string[] = [];
		const spinner = fakeSpinner(events);
		let finishPrompt: (() => void) | undefined;
		const promptDone = new Promise<void>((resolve) => {
			finishPrompt = resolve;
		});

		const answerPromise = withSetupPrompt(spinner, async () => {
			events.push("prompt-start");
			await promptDone;
			events.push("prompt-end");
			return "answer";
		});
		await Promise.resolve();

		expect(spinner.isSpinning).toBe(false);
		expect(events).toEqual(["stop", "prompt-start"]);
		finishPrompt?.();
		await expect(answerPromise).resolves.toBe("answer");
		expect(events).toEqual(["stop", "prompt-start", "prompt-end", "start"]);
	});

	it("does not start a spinner that was already stopped", async () => {
		const events: string[] = [];
		const spinner = fakeSpinner(events, false);

		await withSetupPrompt(spinner, async () => {
			expect(spinner.isSpinning).toBe(false);
			events.push("prompt");
		});

		expect(events).toEqual(["prompt"]);
		expect(spinner.isSpinning).toBe(false);
	});

	it("leaves the spinner stopped after a prompt rejects", async () => {
		const events: string[] = [];
		const spinner = fakeSpinner(events);
		const failure = new Error("prompt cancelled");

		await expect(
			withSetupPrompt(spinner, async () => {
				expect(spinner.isSpinning).toBe(false);
				events.push("prompt");
				throw failure;
			}),
		).rejects.toBe(failure);

		expect(events).toEqual(["stop", "prompt"]);
		expect(spinner.isSpinning).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("setup progress in the registered CLI", () => {
	const terminals: readonly (readonly [string, readonly [number, number] | null, boolean])[] = [
		["a 0x0 terminal", [0, 0], true],
		["an 80x24 terminal", [80, 24], true],
		["no terminal", null, false],
	];
	for (const [workspaceState, title] of [
		["new", "Setting up Signet..."],
		["existing", "Setting up Signet for existing workspace..."],
	] as const) {
		for (const [name, size, animates] of terminals) {
			it(`finishes setup of a ${workspaceState} workspace in ${name}`, async () => {
				const root = mkdtempSync(join(tmpdir(), "setup-terminal-"));
				try {
					const workspace = join(root, "workspace");
					mkdirSync(workspace);
					if (workspaceState === "existing") writeFileSync(join(workspace, "AGENTS.md"), "# Mine\n");
					const command = [
						process.execPath,
						join(import.meta.dir, "../cli.ts"),
						...["setup", "--non-interactive", "--path", workspace, "--skip-git"],
						...["--remote-url", "http://127.0.0.1:9"],
						...["--embedding-provider", "none", "--extraction-provider", "none"],
					];
					const child = Bun.spawn(size ? inTerminal(command, { cols: size[0], rows: size[1] }) : command, {
						env: { PATH: process.env.PATH, HOME: root, TERM: "xterm", SIGNET_TELEMETRY_OPTOUT: "1" },
						stdout: "pipe",
						stderr: "pipe",
						timeout: 100_000,
					});
					const [code, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					const output = `${stdout}${stderr}`;

					expect(code).toBe(0);
					expect(output).toContain(title);
					expect(output.includes("\u001b[?25l")).toBe(animates);
					expect(existsSync(join(workspace, "agent.yaml"))).toBe(true);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}, 110_000);
		}
	}
});

it.skipIf(process.platform === "win32")(
	"finishes progress in a terminal that shrinks to 0x0 after it started",
	async () => {
		const probe = `
			const { setupSpinner } = await import(${JSON.stringify(join(import.meta.dir, "setup-terminal.ts"))});
			const spinner = setupSpinner("Title");
			while (process.stderr.columns) await new Promise((resolve) => setImmediate(resolve));
			spinner.text = "Next stage";
			spinner.render();
			spinner.succeed("Finished");
		`;
		const child = Bun.spawn(inTerminal([process.execPath, "-e", probe], { cols: 80, rows: 24, shrinkAt: "Title" }), {
			env: { PATH: process.env.PATH, TERM: "xterm" },
			stdout: "pipe",
			timeout: 100_000,
		});
		const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);

		expect(output).toContain("Finished");
		expect(code).toBe(0);
	},
	110_000,
);

it.skipIf(process.platform === "win32")(
	"leaves the directory as it was when Ctrl-C answers the workspace protection question",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protect-"));
		try {
			const workspace = join(root, "workspace");
			mkdirSync(workspace);
			mkdirSync(join(root, ".openclaw"));
			writeFileSync(join(workspace, "AGENTS.md"), "# Mine\n");
			writeFileSync(join(root, ".openclaw", "openclaw.json"), JSON.stringify({ agents: { defaults: { workspace } } }));
			const command = [process.execPath, join(import.meta.dir, "../cli.ts"), "setup", "--path", workspace];
			const child = Bun.spawn(
				inTerminal(command, { cols: 120, rows: 40, interruptAt: "Protect this workspace before" }),
				{
					env: {
						PATH: process.env.PATH,
						HOME: root,
						TERM: "xterm",
						SIGNET_DAEMON_URL: "http://127.0.0.1:9",
						SIGNET_TELEMETRY_OPTOUT: "1",
					},
					stdout: "pipe",
					timeout: 100_000,
				},
			);
			const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			const lines = stripVTControlCharacters(output).split(/\r?\n|\r/);

			expect(lines.filter((line) => /canceled/i.test(line))).toHaveLength(1);
			expect(code).toBe(130);
			expect(readdirSync(workspace)).toEqual(["AGENTS.md"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	110_000,
);
