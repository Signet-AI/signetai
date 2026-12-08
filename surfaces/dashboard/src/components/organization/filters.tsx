import { useId, useState, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { ChevronDownIcon, Filter } from "@/components/mingcute-icons";
import { Panel } from "@/components/shell/panel";
import { SearchField } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { usePanelQuery } from "@/lib/use-panel-query";
import type { LookupPerson } from "@/components/settings/organization/person-picker";

export interface AuthorOption {
	readonly value: string;
	readonly label: string;
	readonly unavailable?: boolean;
}

const POPOVER_CLASS =
	"home-source-options z-50 flex w-72 flex-col gap-2 border p-2 data-[state=open]:animate-in data-[state=open]:fade-in-0";

export function FilterToolbar({ active = 0, children }: { active?: number; children: ReactNode }) {
	return (
		<>
			<div role="toolbar" aria-label="Filters" className="hidden shrink-0 items-center gap-2 xl:flex">
				{children}
			</div>
			<Popover.Root>
				<Popover.Trigger asChild>
					<button type="button" className="home-source-filter flex items-center gap-2 xl:hidden">
						<Filter className="size-3.5 shrink-0" aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate text-start">Filters</span>
						{active > 0 && <span className="text-meta tabular-nums text-muted-foreground">{active}</span>}
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						align="end"
						sideOffset={4}
						aria-label="Filters"
						className={`${POPOVER_CLASS} home-filter-popover`}
					>
						{children}
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		</>
	);
}

export function FilterSearch({
	value,
	onChange,
	label,
}: {
	value: string;
	onChange: (value: string) => void;
	label: string;
}) {
	return (
		<SearchField
			className="min-w-0 flex-1"
			aria-label={label}
			value={value}
			onChange={(event) => onChange(event.target.value)}
			placeholder={`${label}…`}
		/>
	);
}

const ALL = "__all__";

export function FilterSelect({
	label,
	value,
	onChange,
	options,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	options: readonly { value: string; label: string }[];
}) {
	return (
		<Select value={value || ALL} onValueChange={(next) => onChange(next === ALL ? "" : next)}>
			<SelectTrigger className="home-source-filter" aria-label={label}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent className="home-source-options" position="popper" align="end" sideOffset={4}>
				{options.map((option) => (
					<SelectItem key={option.value || ALL} value={option.value || ALL}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function AuthorFilter({
	value,
	options,
	remote = false,
	onChange,
}: {
	value: string;
	options: readonly AuthorOption[];
	remote?: boolean;
	onChange: (value: string, person?: LookupPerson) => void;
}) {
	const [open, setOpen] = useState(false),
		[query, setQuery] = useState(""),
		[cursor, setCursor] = useState("");
	const [active, setActive] = useState(-1);
	const listId = useId();
	const lookup = usePanelQuery<{ users: readonly LookupPerson[]; nextCursor: string | null }>(
		remote && open && query.trim()
			? `/api/org/users/lookup?q=${encodeURIComponent(query)}&limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
			: null,
	);
	const people = lookup.result?.data?.users ?? [];
	const remoteSearch = remote && !!query.trim();
	const choices: readonly (AuthorOption & { person?: LookupPerson })[] = remoteSearch
		? people.map((person) => ({ value: person.id, label: person.displayName, person }))
		: options.filter((option) => option.label.toLowerCase().includes(query.toLowerCase()));
	const select = (option: AuthorOption & { person?: LookupPerson }) => {
		onChange(option.value, option.person);
		setOpen(false);
	};
	const selected = options.find((option) => option.value === value);
	const list = (
		<div id={listId} role="listbox" aria-label="Authors" className="max-h-48 overflow-y-auto">
			{choices.map((option, index) => (
				<button
					key={option.value}
					id={`${listId}-${index}`}
					type="button"
					role="option"
					aria-selected={value === option.value}
					data-highlighted={active === index ? "" : undefined}
					className="flex min-h-8 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-small hover:bg-[var(--home-selection,var(--accent))] data-[highlighted]:bg-[var(--home-selection,var(--accent))]"
					onClick={() => select(option)}
				>
					<span className={option.unavailable ? "text-muted-foreground" : undefined}>{option.label}</span>
					{option.person?.email && (
						<span className="truncate text-meta text-muted-foreground">{option.person.email}</span>
					)}
				</button>
			))}
			{!remoteSearch && !choices.length && (
				<p className="m-0 p-2 text-small text-muted-foreground">No matching people.</p>
			)}
		</div>
	);
	return (
		<Popover.Root
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				setQuery("");
				setCursor("");
				setActive(-1);
			}}
		>
			<Popover.Trigger asChild>
				<button
					type="button"
					role="combobox"
					aria-label="Author"
					aria-controls={listId}
					aria-expanded={open}
					aria-haspopup="listbox"
					className="home-source-filter flex items-center justify-between gap-2"
				>
					<span className="min-w-0 truncate text-start">
						{selected?.unavailable || (value && !selected) ? "Another person" : (selected?.label ?? "All authors")}
					</span>
					<ChevronDownIcon className="size-4 shrink-0 opacity-50" aria-hidden="true" />
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content align="end" sideOffset={4} className={POPOVER_CLASS}>
					<SearchField
						aria-label="Search authors"
						placeholder="Search authors…"
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setCursor("");
							setActive(-1);
						}}
						onKeyDown={(event) => {
							if (event.key === "ArrowDown") {
								event.preventDefault();
								setActive(Math.min(active + 1, choices.length - 1));
							} else if (event.key === "ArrowUp") {
								event.preventDefault();
								setActive(Math.max(active - 1, 0));
							} else if (event.key === "Enter" && active >= 0) {
								event.preventDefault();
								const option = choices[active];
								if (option) select(option);
							}
						}}
						aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
					/>
					{remoteSearch ? (
						<Panel
							result={lookup.result}
							empty={!choices.length}
							emptyMessage="No matching people."
							onRetry={lookup.refresh}
						>
							{() => list}
						</Panel>
					) : (
						list
					)}
					{remoteSearch && lookup.result?.data?.nextCursor && (
						<button
							type="button"
							className="home-text-action self-start px-2 py-1"
							onClick={() => {
								const next = lookup.result?.data?.nextCursor;
								if (next) {
									setCursor(next);
									setActive(-1);
								}
							}}
						>
							Next people
						</button>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
