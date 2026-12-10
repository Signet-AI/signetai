import { pure } from "./index.ts";
export function identifier(value: string): string {
	return pure("read_scope.identifier", { value });
}
export function classificationJobTargetIndexSql(): string {
	return pure("read_scope.classification_job_target_index_sql", {});
}
export function missingClassificationAudienceSql(classification: string): string {
	return pure("read_scope.missing_classification_audience_sql", { classification });
}
export function inFlightClassificationSql(alias: string): string {
	return pure("read_scope.in_flight_classification_sql", { alias });
}
export interface ClassificationColumns {
	agent?: string;
	checkpoint?: boolean;
	memory?: string | null;
	session?: string | null;
	source?: string | null;
}
export function inFlightClassificationLabelsSql(
	alias: string,
	cols?: ClassificationColumns,
	preparingJob?: string,
): string {
	return pure("read_scope.in_flight_classification_labels_sql", {
		alias,
		...(cols === undefined ? {} : { cols }),
		...(preparingJob === undefined ? {} : { preparingJob }),
	});
}
export function inFlightClassificationJobsSql(
	alias: string,
	cols?: ClassificationColumns,
	preparingJob?: string,
): string {
	return pure("read_scope.in_flight_classification_jobs_sql", {
		alias,
		...(cols === undefined ? {} : { cols }),
		...(preparingJob === undefined ? {} : { preparingJob }),
	});
}
export function classificationLabelsForJobsSql(alias: string, field: string): string {
	return pure("read_scope.classification_labels_for_jobs_sql", { alias, field });
}
export function readAdmissionKeySql(alias: string): string {
	return pure("read_scope.read_admission_key_sql", { alias });
}
