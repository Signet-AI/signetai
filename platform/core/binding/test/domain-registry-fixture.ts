import { type CoreHandle, coreCall, type DomainOperation, type DomainParentOperation } from "@signet/core-binding";

export function unwiredDomain(handle: CoreHandle, op: DomainOperation): boolean {
	return !handle.call<readonly { readonly name: string }[]>("operations", {}).some(({ name }) => name === op);
}

export function unwiredParent(db: object, op: DomainParentOperation["op"]): boolean {
	return !coreCall<readonly string[]>(db, "domain.parentKernels", {}).includes(op);
}
