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
	let dueAt: number | null = null;

	const runNext = async (): Promise<void> => {
		if (options.stopped() || options.paused()) return;
		dueAt = null;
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
	const resume = (): void => {
		if (dueAt === null || running || timer !== null || options.stopped() || options.paused()) return;
		timer = setTimeout(
			() => {
				timer = null;
				void runNext();
			},
			Math.max(0, dueAt - performance.now()),
		);
		timer.unref?.();
	};
	const request = (delayMs = 0): void => {
		dueAt = Math.max(dueAt ?? 0, performance.now() + delayMs);
		resume();
	};
	return { request, resume };
}
