import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DESIGN_VARIANTS, type DesignVariantKey, designVariant, designVariantStorageKey } from "@/lib/design-variants";

const LABELS: Record<DesignVariantKey, string> = {
	settings: "Settings",
	operatorOnboarding: "Operator first run",
};

export function DesignVariantsPanel() {
	const [open, setOpen] = useState(true);
	const keys = Object.keys(DESIGN_VARIANTS).filter((key): key is DesignVariantKey => key in DESIGN_VARIANTS);
	return (
		<aside
			aria-label="Design variants"
			className="fixed right-3 bottom-3 z-[70] flex w-[232px] flex-col gap-2 rounded-[14px] border bg-card p-3 text-card-foreground shadow-lg"
		>
			<div className="flex items-center justify-between gap-2">
				<span className="text-small font-medium">Design variants</span>
				<Button variant="ghost" size="compact" onClick={() => setOpen(!open)}>
					{open ? "Hide" : "Show"}
				</Button>
			</div>
			{open &&
				keys.map((key) => (
					<div key={key} className="flex items-center justify-between gap-2">
						<span className="text-small text-muted-foreground">{LABELS[key]}</span>
						<div className="flex gap-1">
							{DESIGN_VARIANTS[key].options.map((option) => (
								<Button
									key={option}
									size="compact"
									variant={designVariant(key) === option ? "default" : "outline"}
									aria-pressed={designVariant(key) === option}
									onClick={() => {
										localStorage.setItem(designVariantStorageKey(key), option);
										location.reload();
									}}
								>
									{option}
								</Button>
							))}
						</div>
					</div>
				))}
		</aside>
	);
}
