export interface IntegritySweepScheduler {
	readonly request: (delayMs?: number) => void;
	readonly resume: () => void;
}

export interface IntegritySweepSchedulerOptions {
	readonly stopped: () => boolean;
	readonly paused: () => boolean;
	readonly runBatch: () => Promise<number | null>;
}

export function createIntegritySweepScheduler(options: IntegritySweepSchedulerOptions): IntegritySweepScheduler {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let running = false;
	let pending = false;

	const runNext = async (): Promise<void> => {
		if (options.stopped() || options.paused()) return;
		pending = false;
		running = true;
		let retryDelayMs: number | null = null;
		try {
			retryDelayMs = await options.runBatch();
		} finally {
			running = false;
			if (retryDelayMs !== null) request(retryDelayMs);
			else resume();
		}
	};
	const request = (delayMs = 0): void => {
		if (options.stopped()) return;
		pending = true;
		if (running || timer !== null || options.paused()) return;
		timer = setTimeout(() => {
			timer = null;
			void runNext();
		}, delayMs);
		timer.unref?.();
	};
	const resume = (): void => {
		if (pending) request();
	};
	return { request, resume };
}
