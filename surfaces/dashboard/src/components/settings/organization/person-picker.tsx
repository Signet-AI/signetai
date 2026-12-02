import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/field";
import { usePanelQuery } from "@/lib/use-panel-query";
import { Initials, SettingsItem, SettingsRows } from "@/components/settings/rows";
import { QueryPanel } from "./shared";

export interface LookupPerson {
	readonly id: string;
	readonly displayName: string;
	readonly email: string | null;
}

export function PersonPicker({
	label,
	placeholder = "Search people by name or email",
	onSelect,
	onSearch,
}: {
	readonly label: string;
	readonly placeholder?: string;
	readonly onSelect: (person: LookupPerson) => void;
	readonly onSearch?: () => void;
}) {
	const [query, setQuery] = useState("");
	const [cursor, setCursor] = useState("");
	const [history, setHistory] = useState<readonly string[]>([]);
	const [selected, setSelected] = useState("");
	const result = usePanelQuery<{ users: readonly LookupPerson[]; nextCursor: string | null }>(
		query.trim()
			? `/api/org/users/lookup?q=${encodeURIComponent(query)}&limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
			: null,
	);
	return (
		<div className="flex flex-col gap-2">
			<SearchField
				aria-label={label}
				placeholder={placeholder}
				value={query}
				className="h-[34px]"
				onChange={(event) => {
					setQuery(event.target.value);
					setCursor("");
					setHistory([]);
					setSelected("");
					onSearch?.();
				}}
			/>
			{query.trim() && !selected && (
				<QueryPanel
					result={result.result}
					empty={result.result?.data?.users.length === 0}
					emptyMessage="No matching people."
					onRetry={result.refresh}
				>
					{(data) => (
						<div role="listbox" aria-label={label} className="max-h-60 overflow-y-auto">
							<SettingsRows label={`${label} results`}>
								{data.users.map((person) => (
									<SettingsItem
										key={person.id}
										dense
										leading={<Initials name={person.displayName} />}
										title={person.displayName}
										meta={person.email ?? undefined}
										cells={selected === person.id ? <span className="settings-item-cell">Selected</span> : undefined}
										openLabel={`Select ${person.displayName}`}
										onOpen={() => {
											setSelected(person.id);
											onSelect(person);
										}}
									/>
								))}
							</SettingsRows>
							{(history.length > 0 || data.nextCursor) && (
								<div className="flex justify-end gap-2 pt-1">
									<Button
										type="button"
										variant="ghost"
										size="compact"
										disabled={!history.length}
										onClick={() => {
											setCursor(history.at(-1) ?? "");
											setHistory(history.slice(0, -1));
										}}
									>
										Previous
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="compact"
										disabled={!data.nextCursor}
										onClick={() => {
											if (data.nextCursor) {
												setHistory([...history, cursor]);
												setCursor(data.nextCursor);
											}
										}}
									>
										More people
									</Button>
								</div>
							)}
						</div>
					)}
				</QueryPanel>
			)}
		</div>
	);
}
