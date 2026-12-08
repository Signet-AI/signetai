import { TranscriptCapturePressureError } from "../../transcripts/capture/queue";
import { DbWriteQueueFullError } from "../owner/accessor";
import { DbOwnerError, isDbOwnerUnavailable } from "../owner/client";
import { WorkspaceMigrationRetryableError } from "./workspace-writer-barrier";
export function transcriptCapturePressureReason(error: unknown): string | undefined {
	if (error instanceof TranscriptCapturePressureError) return error.code;
	if (
		error instanceof DbOwnerError &&
		(error.code === "transcript_capture_queue_full" || error.code === "transcript_capture_queue_deadline")
	)
		return error.code;
	return undefined;
}
export function isRetryableWritePressure(error: unknown): boolean {
	if (isDbOwnerUnavailable(error)) return true;
	if (transcriptCapturePressureReason(error) !== undefined) return true;
	if (error instanceof DbWriteQueueFullError || error instanceof WorkspaceMigrationRetryableError) return true;
	if (error instanceof DbOwnerError && error.code === "TRANSCRIPT_CAPTURE_BACKLOG_FULL") return true;
	return (
		error instanceof Error &&
		(error.name === "TranscriptCaptureBacklogFullError" ||
			error.name === "TranscriptCapturePendingError" ||
			error.name === "TranscriptLockTimeoutError")
	);
}

export const WRITE_PRESSURE_RETRY_AFTER_SECONDS = 1;
