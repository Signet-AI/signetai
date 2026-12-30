import type {
	confirm as confirmPrompt,
	input as inputPrompt,
	password as passwordPrompt,
	select as selectPrompt,
} from "@inquirer/prompts";
import { SignetError } from "../../../../libs/sdk/src/index.js";

export function isPromptCanceled(error: unknown): boolean {
	return error instanceof SignetError && error.code === "canceled";
}

async function answered<T>(prompt: PromiseLike<T>): Promise<T> {
	try {
		return await prompt;
	} catch (error) {
		if (error instanceof Error && error.name === "ExitPromptError") throw new SignetError("Canceled", "canceled");
		throw error;
	}
}

export async function confirm(...args: Parameters<typeof confirmPrompt>): Promise<boolean> {
	return answered((await import("@inquirer/prompts")).confirm(...args));
}

export async function input(...args: Parameters<typeof inputPrompt>): Promise<string> {
	return answered((await import("@inquirer/prompts")).input(...args));
}

export async function password(...args: Parameters<typeof passwordPrompt>): Promise<string> {
	return answered((await import("@inquirer/prompts")).password(...args));
}

export async function select<Value>(...args: Parameters<typeof selectPrompt<Value>>): Promise<Value> {
	return answered((await import("@inquirer/prompts")).select<Value>(...args));
}
