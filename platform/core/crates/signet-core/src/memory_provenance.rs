pub const DAEMON_DERIVED_MEMORY_SOURCE_TYPES: &[&str] = &[
    "extract",
    "aggregate-recall",
    "session_end",
    "checkpoint",
    "dreaming",
];
pub fn is_daemon_derived_memory_source_type(source_type: Option<&str>) -> bool {
    source_type.is_some_and(|s| DAEMON_DERIVED_MEMORY_SOURCE_TYPES.contains(&s))
}
