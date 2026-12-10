import { coreCall, pure } from "./index.ts";
import { currentWritePrincipal } from "./write-principal.ts";

export function compartmentCall<T>(db: object, name: string, input: Readonly<Record<string, unknown>>): T {
	const principal = currentWritePrincipal();
	return coreCall(db, `compartments.${name}`, {
		...input,
		now: new Date().toISOString(),
		...(principal === undefined ? {} : { principal }),
	});
}
export { coreCall, pure };
