export const ENTITY_TYPES = ["person","project","system","tool","concept","skill","task","source","artifact","agent","policy","action","workflow","event","object_type","interface","observation","claim_slot","claim_value","unknown"] as const;
export const ATTRIBUTE_KINDS = ["attribute","constraint","claim"] as const;
export const ATTRIBUTE_STATUSES = ["active","superseded","deleted"] as const;
export const CLAIM_TIME_PRECISIONS = ["day","week","month","year","approximate"] as const;
export const ONTOLOGY_ROW_STATUSES = ["active","archived"] as const;
export const DEPENDENCY_TYPES = ["uses","requires","owned_by","owns","blocks","informs","maintains","implements","built","depends_on","related_to","learned_from","teaches","knows","assumes","supports_claim","authored_by","links_to","contains","contains_note","contradicts","supersedes","part_of","produced_artifact","precedes","follows","triggers","may_execute","requires_approval_from","impacts","produces","consumes"] as const;
