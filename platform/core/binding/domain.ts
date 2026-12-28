import type { CoreHandle } from "./index.ts";
import type * as Wire from "./generated/index.ts";

type WireOperation = Wire.DomainReadOperation | Wire.DomainWriteOperation;

type DomainPayload<K extends Wire.DomainOperation> = Extract<WireOperation, { readonly op: K }>["input"];

export type DomainRequests = {
	[K in Wire.DomainOperation]: (K extends Wire.DomainWriteOperation["op"]
		? Wire.DomainWriteHeader
		: Wire.DomainReadHeader) & {
		readonly input: DomainPayload<K>;
	};
};

export type DomainCommand = {
	[K in Wire.DomainOperation]: { readonly op: K; readonly payload: DomainRequests[K] };
}[Wire.DomainOperation];

export function domainCall<K extends Wire.DomainOperation>(
	handle: CoreHandle,
	op: K,
	payload: DomainRequests[K],
	admission?: Wire.OwnerAdmission,
): Wire.DomainResponses[K] {
	const requestId = "requestId" in payload ? payload.requestId : undefined;
	const { input, ...header } = payload;
	return handle.call<Wire.DomainResponses[K]>(op, { ...header, operation: { op, input } }, requestId, admission);
}

export function domainCommand(handle: CoreHandle, command: DomainCommand, admission: Wire.OwnerAdmission): unknown {
	return domainCall(handle, command.op, command.payload, admission);
}
