import { attempt } from "@signet/core/attempt";
import { useSyncExternalStore } from "react";

export const DESIGN_VARIANTS = {
	settings: { recommended: "S1", options: ["S1", "S2"] },
	operatorOnboarding: { recommended: "O1", options: ["O1", "O2"] },
} as const;
export type DesignVariantKey = keyof typeof DESIGN_VARIANTS;
export const DESIGN_VARIANT_KEYS: readonly DesignVariantKey[] = ["settings", "operatorOnboarding"];

const EVENT = "signet:design-variant";

export function designVariantStorageKey(key: DesignVariantKey): string {
	return `signet.designVariant.${key}`;
}

export function designVariant(key: DesignVariantKey): string {
	const { recommended, options } = DESIGN_VARIANTS[key];
	const stored =
		typeof localStorage === "undefined" ? null : attempt(() => localStorage.getItem(designVariantStorageKey(key)));
	return options.find((option) => option === stored) ?? recommended;
}

export function setDesignVariant(key: DesignVariantKey, value: string): void {
	localStorage.setItem(designVariantStorageKey(key), value);
	window.dispatchEvent(new Event(EVENT));
}

function subscribe(listener: () => void): () => void {
	window.addEventListener(EVENT, listener);
	window.addEventListener("storage", listener);
	return () => {
		window.removeEventListener(EVENT, listener);
		window.removeEventListener("storage", listener);
	};
}

export function useDesignVariant(key: DesignVariantKey): string {
	return useSyncExternalStore(
		subscribe,
		() => designVariant(key),
		() => DESIGN_VARIANTS[key].recommended,
	);
}
