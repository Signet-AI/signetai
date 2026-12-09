import { coreCall, pure } from "./index";
import { currentWritePrincipal } from "./write-principal";

export function compartmentCall<T>(db: object, name: string, input: Readonly<Record<string, unknown>>): T {
	const principal = currentWritePrincipal();
	return coreCall(db, `compartments.${name}`, {
		...input,
		now: new Date().toISOString(),
		...(principal === undefined ? {} : { principal }),
	});
}
export { coreCall, pure };
