import type { FormEvent, ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/ui/dialog";
import { ModalHeading } from "@/components/ui/modal-heading";

export function FormDialog({
	open,
	title,
	description,
	onClose,
	busy = false,
	size,
	children,
	footer,
	onSubmit,
	bare = false,
}: {
	readonly open: boolean;
	readonly title: ReactNode;
	readonly description?: ReactNode;
	readonly onClose: () => void;
	readonly busy?: boolean;
	readonly size?: "wide";
	readonly children: ReactNode;
	readonly footer?: ReactNode;
	readonly onSubmit?: () => void;
	readonly bare?: boolean;
}) {
	const submit = (event: FormEvent) => {
		event.preventDefault();
		onSubmit?.();
	};
	return (
		<DialogPrimitive.Root
			open={open}
			onOpenChange={(next) => {
				if (!next && !busy) onClose();
			}}
		>
			<DialogContent
				showCloseButton={false}
				className="settings-dialog flex max-h-[calc(100dvh-48px)] w-[480px] max-w-[calc(100vw-24px)] flex-col gap-0 overflow-hidden rounded-[16px] bg-card p-0 sm:max-w-[calc(100vw-24px)] data-[size=wide]:w-[640px]"
				data-size={size}
				aria-describedby={undefined}
			>
				<DialogPrimitive.Title asChild>
					<span className="sr-only">{typeof title === "string" ? title : "Dialog"}</span>
				</DialogPrimitive.Title>
				<ModalHeading title={title} onClose={onClose} disabled={busy} />
				{bare ? (
					children
				) : (
					<form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
						<div className="cs-body">{children}</div>
						{footer && <footer className="cs-foot">{footer}</footer>}
					</form>
				)}
				{description && <span className="sr-only">{description}</span>}
			</DialogContent>
		</DialogPrimitive.Root>
	);
}

export function DialogActions({
	cancel = "Cancel",
	submit,
	onCancel,
	disabled = false,
	busy = false,
	destructive = false,
}: {
	readonly cancel?: string;
	readonly submit?: ReactNode;
	readonly onCancel: () => void;
	readonly disabled?: boolean;
	readonly busy?: boolean;
	readonly destructive?: boolean;
}) {
	return (
		<>
			<Button type="button" variant="ghost" size="compact" onClick={onCancel} disabled={busy}>
				{cancel}
			</Button>
			{submit && (
				<Button
					type="submit"
					variant={destructive ? "destructive" : "default"}
					size="compact"
					disabled={busy || disabled}
				>
					{submit}
				</Button>
			)}
		</>
	);
}
