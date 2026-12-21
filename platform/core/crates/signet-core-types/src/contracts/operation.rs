#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RefusalKind {
    Cooldown,
    Budget,
    Policy,
    Conflict,
    Retired,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS, schemars::JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum OperationOutcome {
    Completed,
    #[serde(rename_all = "camelCase")]
    Accepted {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        job_id: Option<String>,
    },
    Partial {
        reason: String,
    },
    Skipped {
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Refused {
        kind: RefusalKind,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        retry_after_ms: Option<u64>,
    },
    Invalid {
        field: String,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Unavailable {
        reason: String,
        retry_after_ms: u64,
    },
    Failed {
        code: String,
        reason: String,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepairProgress {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
    pub processed: u64,
    pub affected: u64,
    pub remaining: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RepairTarget {
    Agent,
    All,
}
