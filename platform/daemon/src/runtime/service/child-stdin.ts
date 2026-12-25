import type { ChildProcess } from "@signet/core/child-process";

export function endStdin(child: Pick<ChildProcess, "stdin" | "emit" | "kill">, input?: string): void {
	child.stdin?.on("error", (error) => {
		if (Reflect.get(error, "code") === "EPIPE") return;
		child.kill();
		child.emit("error", error);
	});
	child.stdin?.end(input);
}
