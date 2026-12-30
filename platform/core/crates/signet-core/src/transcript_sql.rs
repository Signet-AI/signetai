use crate::compartments::visible_turn_sql;

fn visible_parts(head: &str) -> String {
    format!(
        "session_transcript_turns turn_part WHERE turn_part.agent_id={head}.agent_id AND turn_part.session_key={head}.session_key AND {}",
        visible_turn_sql("turn_part", head)
    )
}

pub(crate) fn readable(head: &str) -> String {
    format!("{head}.turn_storage IN (0,1)")
}

pub(crate) fn text(head: &str) -> String {
    format!(
        "CASE {head}.turn_storage WHEN 0 THEN {head}.content WHEN 1 THEN COALESCE((SELECT CAST(substr(CAST(group_concat(turn_part.content,'' ORDER BY turn_part.position,turn_part.part) AS BLOB),2) AS TEXT) FROM {}),'') END",
        visible_parts(head)
    )
}

pub(crate) fn prefix(head: &str, length: &str) -> String {
    format!(
        "CASE {head}.turn_storage WHEN 0 THEN substr(CAST({head}.content AS BLOB),1,{length}) WHEN 1 THEN COALESCE((SELECT substr(CAST(group_concat(turn_body.content,'' ORDER BY turn_size.first) AS BLOB),2,{length}) FROM (SELECT turn_part.id,SUM(octet_length(turn_part.content)) OVER (ORDER BY turn_part.position,turn_part.part)-octet_length(turn_part.content) AS first FROM {}) turn_size JOIN session_transcript_turns turn_body ON turn_body.id=turn_size.id WHERE turn_size.first<=({length})),x'') END",
        visible_parts(head)
    )
}

pub(crate) fn artifact_text(copy: &str, access: &str) -> String {
    format!(
        "CASE WHEN {copy}.source_kind IS 'transcript' AND {copy}.content='' THEN (SELECT {} FROM session_transcripts copied WHERE copied.agent_id={copy}.agent_id AND copied.session_key=COALESCE(NULLIF({copy}.session_key,''),{copy}.session_id) AND {}{access}) ELSE {copy}.content END",
        text("copied"),
        readable("copied")
    )
}
