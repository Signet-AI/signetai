import { DISPLAY_NAME_HELP, USERNAME_HELP, usernameProblem } from "@signet/core/username";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { SignetMark } from "@/components/icons";
import { Field, Input } from "@/components/ui/field";
import { cn } from "@/lib/utils";

export function AuthScreen({ children, footer }: { readonly children: ReactNode; readonly footer?: ReactNode }) {
	return (
		<div className="flex h-full min-h-0 flex-col items-center overflow-auto bg-background px-4 pt-12 pb-10 text-foreground sm:pt-16">
			<div className="flex items-center gap-3 text-[18px] font-medium tracking-[-0.6px]">
				<SignetMark width={26} height={28} />
				Signet
			</div>
			<div className="mt-10 flex w-full max-w-[440px] flex-col items-center gap-5">
				{children}
				{footer}
			</div>
		</div>
	);
}

export function AuthCard({
	title,
	description,
	context,
	className,
	children,
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly context?: string;
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return (
		<section
			aria-label={title}
			className={cn("flex w-full flex-col gap-5 rounded-2xl border bg-card p-6 text-card-foreground sm:p-8", className)}
		>
			<header className="flex flex-col gap-2">
				<h1 className="m-0 text-[26px] leading-[1.2] font-medium tracking-[-0.025em] text-foreground">{title}</h1>
				{description && <p className="m-0 text-body text-muted-foreground">{description}</p>}
				{context && (
					<p className="m-0 self-start rounded-full border px-2.5 py-0.5 font-mono text-[11px] break-all text-muted-foreground">
						{context}
					</p>
				)}
			</header>
			{children}
		</section>
	);
}

export function AuthInput({
	id,
	label,
	hint,
	...props
}: ComponentProps<"input"> & { readonly id: string; readonly label: string; readonly hint?: ReactNode }) {
	return (
		<Field label={label} htmlFor={id} hint={hint}>
			<Input id={id} {...props} />
		</Field>
	);
}

export function UsernameInput({
	id,
	value,
	validate = true,
	conflict = null,
	onBlur,
	...props
}: Omit<ComponentProps<"input">, "value"> & {
	readonly id: string;
	readonly value: string;
	readonly validate?: boolean;
	readonly conflict?: string | null;
}) {
	const [touched, setTouched] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		const form = input.current?.form;
		if (!form) return;
		const reveal = () => setTouched(true);
		form.addEventListener("submit", reveal);
		return () => form.removeEventListener("submit", reveal);
	}, []);
	const format = validate ? usernameProblem(value.trim()) : null;
	const problem = format && touched ? format : conflict;
	const visible = Boolean(problem);
	return (
		<AuthInput
			ref={input}
			id={id}
			label="Username"
			autoComplete="username"
			autoCapitalize="none"
			spellCheck={false}
			maxLength={validate ? 64 : 128}
			value={value}
			aria-invalid={visible ? true : undefined}
			onBlur={(event) => {
				setTouched(true);
				onBlur?.(event);
			}}
			onInvalid={() => setTouched(true)}
			hint={visible ? <span className="text-destructive">{problem}</span> : USERNAME_HELP}
			{...props}
		/>
	);
}

export function DisplayNameInput({ id, ...props }: ComponentProps<"input"> & { readonly id: string }) {
	return (
		<AuthInput id={id} label="Display name" autoComplete="name" maxLength={128} hint={DISPLAY_NAME_HELP} {...props} />
	);
}

export function AuthMessage({ tone, children }: { readonly tone: "error" | "status"; readonly children: ReactNode }) {
	return (
		<p
			role={tone === "error" ? "alert" : "status"}
			className={cn("m-0 text-small", tone === "error" ? "text-destructive" : "text-muted-foreground")}
		>
			{children}
		</p>
	);
}

export const AUTH_PRIMARY = "h-9 w-full rounded-full";

export function AuthLink({ className, ...props }: ComponentProps<"a">) {
	return (
		<a
			className={cn(
				"text-small text-muted-foreground underline-offset-4 hover:text-foreground hover:underline",
				className,
			)}
			{...props}
		/>
	);
}

export function organizationContext(name: string | null | undefined, origin?: string): string | undefined {
	if (!name) return undefined;
	const instance = origin ?? (typeof location === "undefined" ? "" : location.origin);
	return instance ? `${name} · ${instance}` : name;
}
