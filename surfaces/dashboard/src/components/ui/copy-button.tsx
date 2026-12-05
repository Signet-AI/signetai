import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Check, Copy } from "@/components/mingcute-icons";
import { Button } from "@/components/ui/button";

export function CopyButton({
	value,
	label,
	className,
}: {
	readonly value: string;
	readonly label: string;
	readonly className?: string;
}) {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(false), 1200);
		} catch {
			toast.error(`Copy failed. Select the ${label.toLowerCase()} and copy it manually.`);
		}
	};
	return (
		<Button
			variant="ghost"
			size="icon-xs"
			type="button"
			onClick={() => void copy()}
			title={copied ? "Copied" : `Copy ${label.toLowerCase()}`}
			aria-label={copied ? "Copied" : `Copy ${label.toLowerCase()}`}
			className={className}
		>
			{copied ? <Check className="size-3" /> : <Copy className="size-3" />}
		</Button>
	);
}
