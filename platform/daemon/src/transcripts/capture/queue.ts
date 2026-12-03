export const TRANSCRIPT_CAPTURE_SESSION_LIMIT = 4;

export class TranscriptCapturePressureError extends Error {
	readonly retryable = true;
	constructor(readonly code: "transcript_capture_queue_full" | "transcript_capture_queue_deadline") {
		super(code);
		this.name = "TranscriptCapturePressureError";
	}
}

interface CaptureEntry<Input, Result> {
	readonly input: Input;
	readonly signal: AbortSignal | undefined;
	readonly promise: Promise<Result>;
	readonly resolve: (result: Result) => void;
	readonly reject: (error: unknown) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface SessionQueue<Input, Result> {
	active: CaptureEntry<Input, Result> | undefined;
	readonly pending: CaptureEntry<Input, Result>[];
	admitted: number;
}

export class TranscriptCaptureQueue<Input, Result> {
	private readonly sessions = new Map<string, SessionQueue<Input, Result>>();
	private admitted = 0;
	constructor(
		private readonly capture: (input: Input, signal?: AbortSignal) => Promise<Result>,
		private readonly covers: (admitted: Input, incoming: Input) => boolean,
	) {}

	async run(key: string, input: Input, signal?: AbortSignal): Promise<Result> {
		const session = this.sessions.get(key) ?? { active: undefined, pending: [], admitted: 0 };
		if (session.admitted >= TRANSCRIPT_CAPTURE_SESSION_LIMIT || this.admitted >= 128)
			throw new TranscriptCapturePressureError("transcript_capture_queue_full");
		this.sessions.set(key, session);
		session.admitted++;
		this.admitted++;
		try {
			const covered = [session.active, ...session.pending].find((entry) => entry && this.covers(entry.input, input));
			if (covered) return await covered.promise;
			let resolve: (result: Result) => void = () => undefined;
			let reject: (error: unknown) => void = () => undefined;
			const promise = new Promise<Result>((complete, fail) => {
				resolve = complete;
				reject = fail;
			});
			const timer = setTimeout(() => {
				const index = session.pending.indexOf(entry);
				if (index < 0) return;
				session.pending.splice(index, 1);
				reject(new TranscriptCapturePressureError("transcript_capture_queue_deadline"));
			}, 2_000);
			const entry = { input, signal, promise, resolve, reject, timer };
			session.pending.push(entry);
			this.start(session);
			return await promise;
		} finally {
			session.admitted--;
			this.admitted--;
			if (session.admitted === 0) this.sessions.delete(key);
		}
	}

	private start(session: SessionQueue<Input, Result>): void {
		if (session.active) return;
		const entry = session.pending.shift();
		if (!entry) return;
		session.active = entry;
		clearTimeout(entry.timer);
		void this.execute(session, entry);
	}

	private async execute(session: SessionQueue<Input, Result>, entry: CaptureEntry<Input, Result>): Promise<void> {
		try {
			entry.resolve(await this.capture(entry.input, entry.signal));
		} catch (error) {
			entry.reject(error);
		} finally {
			session.active = undefined;
			this.start(session);
		}
	}
}
