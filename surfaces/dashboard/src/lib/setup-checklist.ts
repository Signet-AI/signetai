export interface SetupChecklistItem {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly done: boolean;
	readonly actionLabel?: string;
	readonly onOpen: () => void;
}

export interface SetupChecklistModel {
	readonly title: string;
	readonly items: readonly SetupChecklistItem[];
	readonly onDismiss?: () => void;
}

export type SetupChecklistHook = () => SetupChecklistModel | null;

const none: SetupChecklistHook = () => null;
let source: SetupChecklistHook = none;

export function provideSetupChecklist(hook: SetupChecklistHook): void {
	source = hook;
}

export function useSetupChecklist(): SetupChecklistModel | null {
	return source();
}
