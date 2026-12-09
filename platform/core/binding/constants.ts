import { pure } from "./helpers.ts";
import type { SchemaConstants } from "./generated/index.ts";
const constants = pure<SchemaConstants>("schema.constants", {});
export const HISTORICAL_COMPARTMENT_TABLES: readonly string[] = constants.historicalCompartmentTables;
export const COMPARTMENT_TABLES: readonly string[] = constants.compartmentTables;
export const EVERYONE_GROUP_ID = constants.everyoneGroupId;
export const SUPERSEDE_DETACHED_PREDECESSOR_SQL = constants.supersedeDetachedPredecessorSql;
