import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mock } from "bun:test";

const control = process.env.SIGNET_TEST_REVERT_SEAM;
assert(control && process.env.HOME?.startsWith(resolve(control, "..")), "Revert seams require a disposable fixture");
const daemonSource = resolve(import.meta.dir, "../../../platform/daemon/src");
const classificationsPath = join(daemonSource, "memory/classifications/classifications.ts");
const transitionPath = join(daemonSource, "auth/organization-mode-transition.ts");
const ownerPath = join(daemonSource, "workspace/conversion-owner.ts");

type Phase = "unlabel" | "before-switch" | "after-switch";

function armed(phase: Phase): boolean {
	const path = join(control ?? "", "arm");
	return existsSync(path) && readFileSync(path, "utf8").trim() === phase;
}

function hold(phase: Phase): Promise<never> {
	writeFileSync(join(control ?? "", "reached"), phase);
	return new Promise<never>(() => {});
}

const classifications = await import(classificationsPath);
const transition = await import(transitionPath);
const owner = await import(ownerPath);
const executeClassificationJob = classifications.executeClassificationJob;
const switchAuthority = transition.switchAuthority;
const switchRevertAuthority = owner.switchRevertAuthority;
let unlabeled = 0;

mock.module(classificationsPath, () => ({
	...classifications,
	async executeClassificationJob(...args: Parameters<typeof executeClassificationJob>) {
		const result = await executeClassificationJob(...args);
		if (armed("unlabel") && (await owner.readOpenConversionJob())?.progress.phase === "reverting") {
			unlabeled++;
			if (unlabeled === 1) await hold("unlabel");
		}
		return result;
	},
}));
mock.module(transitionPath, () => ({
	...transition,
	switchAuthority<T>(deadline: number, change: () => Promise<T>): Promise<T> {
		return switchAuthority(deadline, async () => {
			if (armed("before-switch")) await hold("before-switch");
			return change();
		});
	},
}));
mock.module(ownerPath, () => ({
	...owner,
	async switchRevertAuthority(...args: Parameters<typeof switchRevertAuthority>) {
		await switchRevertAuthority(...args);
		if (armed("after-switch")) await hold("after-switch");
	},
}));
