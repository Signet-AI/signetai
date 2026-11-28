import { captureRemoteSessionEnd, type UploadState } from "./capture.js";
import type { RequestOptions } from "../transport.js";

export function hasTranscriptPath(body: unknown): boolean {
	return (
		typeof body === "object" &&
		body !== null &&
		["transcriptPath", "transcript_path"].some(
			(key) => typeof Reflect.get(body, key) === "string" && Reflect.get(body, key).length > 0,
		)
	);
}

export async function captureHookTranscript(
	path: string,
	body: unknown,
	signal?: AbortSignal,
	remote?: {
		readonly state?: UploadState;
		readonly checkpoint: (state: UploadState) => Promise<void>;
		readonly request: (method: string, path: string, options: RequestOptions) => Promise<unknown>;
	},
): Promise<unknown> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	const paths = [Reflect.get(body, "transcriptPath"), Reflect.get(body, "transcript_path")].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	if (new Set(paths).size > 1) throw new TypeError("Conflicting transcript paths");
	const payload = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "transcript_path"));
	const captured = await captureRemoteSessionEnd(
		paths.length ? { ...payload, transcriptPath: paths[0] } : payload,
		signal,
		path === "/api/hooks/session-end" ? remote : undefined,
	);
	if (
		path === "/api/hooks/pre-compaction" &&
		typeof captured === "object" &&
		captured !== null &&
		"transcript" in captured &&
		typeof captured.transcript === "string"
	) {
		const context = Reflect.get(captured, "sessionContext");
		return {
			...captured,
			sessionContext:
				typeof context === "string" && context.length > 0
					? `${context}\n\n${captured.transcript}`
					: captured.transcript,
		};
	}
	return captured;
}
