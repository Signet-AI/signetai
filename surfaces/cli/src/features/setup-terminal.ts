import ora, { type Ora } from "ora";

const stream = new Proxy(process.stderr, {
	get(target, key) {
		if (key === "columns") return target.columns > 0 ? target.columns : 80;
		const value: unknown = Reflect.get(target, key);
		return typeof value === "function" ? value.bind(target) : value;
	},
});

export function setupSpinner(text: string): Ora {
	return ora({ text, stream }).start();
}

export interface SetupSpinner {
	readonly isSpinning: boolean;
	stop(): SetupSpinner;
	start(text?: string): SetupSpinner;
}
export async function withSetupPrompt<T>(spinner: SetupSpinner, prompt: () => Promise<T>): Promise<T> {
	const wasSpinning = spinner.isSpinning;
	if (wasSpinning) {
		spinner.stop();
	}

	try {
		return await prompt();
	} finally {
		if (wasSpinning) {
			spinner.start();
		}
	}
}
