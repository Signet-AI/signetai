export type ExportRecords = AsyncGenerator<string | Uint8Array, Readonly<Record<string, number>>>;

const NEWLINE = 10;
const encoder = new TextEncoder();
const line = (record: object): Uint8Array => encoder.encode(`${JSON.stringify(record)}\n`);

function failure(error: unknown, deadline: AbortSignal): Uint8Array {
	const timedOut = deadline.reason instanceof DOMException && deadline.reason.name === "TimeoutError";
	const code = error instanceof Error && "code" in error ? error.code : "export_failed";
	return line({ kind: "error", error: "Export failed", reason: timedOut ? "export_timeout" : code });
}

export function exportBody(
	deadline: AbortSignal,
	records: (signal: AbortSignal) => ExportRecords,
): ReadableStream<Uint8Array> {
	const reads = new AbortController();
	const source = records(reads.signal);
	let betweenRecords = true;
	let ended = false;
	const end = (): void => {
		ended = true;
		deadline.removeEventListener("abort", expire);
		reads.abort();
	};
	let expire = (): void => {};
	const fail = (controller: ReadableStreamDefaultController<Uint8Array>, error: unknown): void => {
		if (ended) return;
		end();
		if (!betweenRecords) {
			controller.error(error);
			return;
		}
		controller.enqueue(failure(error, deadline));
		controller.close();
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				expire = () => fail(controller, deadline.reason);
				if (deadline.aborted) expire();
				else deadline.addEventListener("abort", expire, { once: true });
			},
			async pull(controller) {
				try {
					const next = await source.next();
					if (ended) return;
					if (next.done) {
						end();
						controller.enqueue(line({ kind: "complete", counts: next.value }));
						controller.close();
						return;
					}
					const chunk = typeof next.value === "string" ? encoder.encode(next.value) : next.value;
					betweenRecords = chunk.at(-1) === NEWLINE;
					controller.enqueue(chunk);
				} catch (error) {
					fail(controller, error);
				}
			},
			cancel: end,
		},
		{ highWaterMark: 0 },
	);
}
