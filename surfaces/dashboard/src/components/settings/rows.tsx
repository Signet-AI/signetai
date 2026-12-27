import type { ReactNode } from "react";
import { ChevronRight } from "@/components/mingcute-icons";
import { cn } from "@/lib/utils";

export function SettingsHeader({
	title,
	description,
	action,
}: {
	readonly title: ReactNode;
	readonly description?: ReactNode;
	readonly action?: ReactNode;
}) {
	return (
		<header className="settings-header">
			<div className="min-w-0">
				<h2 className="settings-title">{title}</h2>
				{description && <p className="settings-description">{description}</p>}
			</div>
			{action}
		</header>
	);
}

export function SettingsToolbar({ children, end }: { readonly children?: ReactNode; readonly end?: ReactNode }) {
	return (
		<div className="settings-toolbar" role="toolbar">
			{children}
			{end && <div className="settings-toolbar-end">{end}</div>}
		</div>
	);
}

export function GroupHead({ label, action }: { readonly label: ReactNode; readonly action?: ReactNode }) {
	return (
		<div className="settings-group-head">
			<div className="settings-group-label">{label}</div>
			{action}
		</div>
	);
}

export function SettingsRows({
	label,
	empty,
	children,
}: {
	readonly label: string;
	readonly empty?: ReactNode;
	readonly children: ReactNode;
}) {
	const items = Array.isArray(children) ? children.filter(Boolean) : children ? [children] : [];
	if (items.length === 0 && empty) return <p className="settings-empty">{empty}</p>;
	return (
		<ul className="settings-rows" aria-label={label}>
			{children}
		</ul>
	);
}

export function SettingsItem({
	title,
	meta,
	leading,
	cells,
	actions,
	onOpen,
	openLabel,
	dense = false,
	className,
}: {
	readonly title: ReactNode;
	readonly meta?: ReactNode;
	readonly leading?: ReactNode;
	readonly cells?: ReactNode;
	readonly actions?: ReactNode;
	readonly onOpen?: () => void;
	readonly openLabel?: string;
	readonly dense?: boolean;
	readonly className?: string;
}) {
	return (
		<li className={cn("settings-item", className)} data-dense={dense ? "" : undefined}>
			{onOpen && <button type="button" className="settings-item-link" aria-label={openLabel} onClick={onOpen} />}
			{leading}
			<div className="settings-item-main">
				<span className="settings-item-title">{title}</span>
				{meta && <span className="settings-item-meta">{meta}</span>}
			</div>
			{cells}
			{actions && <div className="settings-item-actions">{actions}</div>}
			{onOpen && <ChevronRight className="settings-item-chevron" aria-hidden="true" />}
		</li>
	);
}

export function ItemCell({
	children,
	width,
	optional = false,
	align = "left",
}: {
	readonly children: ReactNode;
	readonly width: number;
	readonly optional?: boolean;
	readonly align?: "left" | "right";
}) {
	return (
		<span className="settings-item-cell" data-optional={optional ? "" : undefined} style={{ width, textAlign: align }}>
			{children}
		</span>
	);
}

export function Initials({ name }: { readonly name: string }) {
	const letters = name
		.split(/[\s._@-]+/)
		.filter(Boolean)
		.slice(0, 2)
		.map((part) => part[0]?.toUpperCase() ?? "")
		.join("");
	return (
		<span className="settings-avatar" aria-hidden="true">
			{letters || "?"}
		</span>
	);
}

export function ErrorLine({ error }: { readonly error: string | null | undefined }) {
	return error ? (
		<p role="alert" className="m-0 text-small text-destructive">
			{error}
		</p>
	) : null;
}

export function formatDate(value: string | null | undefined, fallback = "Never"): string {
	if (!value) return fallback;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function formatDateTime(value: string | null | undefined, fallback = "Never"): string {
	if (!value) return fallback;
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function relativeTime(value: string | null | undefined, now = Date.now()): string {
	if (!value) return "never";
	const time = new Date(value).getTime();
	if (Number.isNaN(time)) return value;
	const minutes = Math.round((now - time) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.round(hours / 24);
	if (days < 30) return days === 1 ? "1 day ago" : `${days} days ago`;
	return formatDate(value);
}
