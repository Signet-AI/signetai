import { attempt } from "@signet/core/attempt";

export const DESIGN_VARIANTS = {
	settings: { recommended: "S1", options: ["S1", "S2"] },
	operatorOnboarding: { recommended: "O1", options: ["O1", "O2"] },
} as const;

export type DesignVariantKey = keyof typeof DESIGN_VARIANTS;

export function designVariantStorageKey(key: DesignVariantKey): string {
	return `signet.designVariant.${key}`;
}

export function designVariant(key: DesignVariantKey): string {
	const variant = DESIGN_VARIANTS[key];
	const stored =
		typeof localStorage === "undefined" ? null : attempt(() => localStorage.getItem(designVariantStorageKey(key)));
	return variant.options.find((option) => option === stored) ?? variant.recommended;
}
