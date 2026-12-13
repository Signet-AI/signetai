import type {
	confirm as confirmPrompt,
	input as inputPrompt,
	password as passwordPrompt,
	select as selectPrompt,
} from "@inquirer/prompts";

export async function confirm(...args: Parameters<typeof confirmPrompt>) {
	return (await import("@inquirer/prompts")).confirm(...args);
}

export async function input(...args: Parameters<typeof inputPrompt>) {
	return (await import("@inquirer/prompts")).input(...args);
}

export async function password(...args: Parameters<typeof passwordPrompt>) {
	return (await import("@inquirer/prompts")).password(...args);
}

export async function select<Value>(...args: Parameters<typeof selectPrompt<Value>>) {
	return (await import("@inquirer/prompts")).select<Value>(...args);
}
