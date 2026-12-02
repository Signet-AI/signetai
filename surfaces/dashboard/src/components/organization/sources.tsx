import { HomeSourceRow } from "@/components/home/sources";
import { SettingsGroup } from "@/components/settings/controls";
import type { SignetSource } from "@/lib/api";
import { OrganizationResource } from "@/views/organization";

export function OrganizationSources() {
	return (
		<SettingsGroup title="Sources">
			<OrganizationResource<{ sources: readonly SignetSource[] }>
				path="/api/sources"
				empty={(data) => !data.sources.length}
			>
				{(data, refresh) => (
					<div className="divide-y divide-border">
						{data.sources.map((source) => (
							<HomeSourceRow key={source.id} source={source} onMutate={refresh} />
						))}
					</div>
				)}
			</OrganizationResource>
		</SettingsGroup>
	);
}
