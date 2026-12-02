import { Button } from "@/components/ui/button";
import {
	DESIGN_VARIANTS,
	DESIGN_VARIANT_KEYS,
	type DesignVariantKey,
	setDesignVariant,
	useDesignVariant,
} from "@/lib/design-variants";

const LABELS: Readonly<Record<DesignVariantKey, string>> = {
	settings: "Settings",
	operatorOnboarding: "Operator onboarding",
};

function VariantRow({ variant }: { readonly variant: DesignVariantKey }) {
	const current = useDesignVariant(variant);
	return (
		<div className="flex items-center justify-between gap-4">
			<span className="text-small text-[var(--home-secondary)]">{LABELS[variant]}</span>
			<fieldset className="m-0 flex gap-1 border-0 p-0" aria-label={`${LABELS[variant]} variant`}>
				{DESIGN_VARIANTS[variant].options.map((option) => (
					<Button
						key={option}
						type="button"
						size="compact"
						variant={current === option ? "default" : "outline"}
						aria-pressed={current === option}
						onClick={() => setDesignVariant(variant, option)}
					>
						{option}
					</Button>
				))}
			</fieldset>
		</div>
	);
}

export function DesignVariantsPanel() {
	return (
		<aside
			aria-label="Design variants"
			className="fixed right-4 bottom-4 z-[200] flex w-[260px] flex-col gap-2 rounded-[14px] border bg-[var(--card)] p-3 shadow-lg"
		>
			<p className="m-0 text-small font-medium text-[var(--home-title)]">Design variants</p>
			{DESIGN_VARIANT_KEYS.map((variant) => (
				<VariantRow key={variant} variant={variant} />
			))}
		</aside>
	);
}
