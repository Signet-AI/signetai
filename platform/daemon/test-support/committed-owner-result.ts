import { withWritePrincipal as runWithPrincipal, type WritePrincipal } from "@signet/core";
import { existsSync, rmSync, writeFileSync } from "node:fs";

export function withWritePrincipal<T>(principal: WritePrincipal | undefined, operation: () => T) {
	const result = runWithPrincipal(principal, operation);
	const gate = process.env.SIGNET_TEST_COMMITTED_OWNER_RESULT_GATE;
	if (gate === undefined || !existsSync(gate)) return result;
	rmSync(gate);
	return Promise.resolve(result).then(() => {
		writeFileSync(`${gate}.committed`, "");
		return new Promise<never>(() => {});
	});
}
