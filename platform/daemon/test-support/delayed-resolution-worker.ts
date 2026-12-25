import { writeFileSync } from "node:fs";
import { CoreHandle } from "@signet/core-binding";
import { runDbOwnerWorker } from "../src/db/owner/db-owner-worker";

const entered = process.env.SIGNET_TEST_RESOLUTION_ENTERED;
if (entered === undefined) throw new Error("delayed-resolution-worker requires SIGNET_TEST_RESOLUTION_ENTERED");
CoreHandle.prototype.call = new Proxy(CoreHandle.prototype.call, {
	apply(target, receiver: CoreHandle, args: [string, ...unknown[]]) {
		if (args[0] !== "integrity.checkpointResolveParked") return Reflect.apply(target, receiver, args);
		Bun.sleepSync(500);
		writeFileSync(entered, "");
		try {
			return Reflect.apply(target, receiver, args);
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
			writeFileSync(`${entered}.error`, String(code));
			throw error;
		}
	},
});
runDbOwnerWorker();
