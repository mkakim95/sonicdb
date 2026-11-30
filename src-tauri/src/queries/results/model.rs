use crate::queries::model::QueryStatus;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ResultStatus {
    Running,
    Cancelling,
    Completed,
    Cancelled,
    TimedOut,
    Failed,
    Truncated,
    Evicted,
}
impl ResultStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Cancelling => "cancelling",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timedOut",
            Self::Failed => "failed",
            Self::Truncated => "truncated",
            Self::Evicted => "evicted",
        }
    }
}
impl TryFrom<&str> for ResultStatus {
    type Error = String;
    fn try_from(value: &str) -> Result<Self, Self::Error> {
        match value {
            "running" => Ok(Self::Running),
            "cancelling" => Ok(Self::Cancelling),
            "completed" => Ok(Self::Completed),
            "cancelled" => Ok(Self::Cancelled),
            "timedOut" => Ok(Self::TimedOut),
            "failed" => Ok(Self::Failed),
            "truncated" => Ok(Self::Truncated),
            "evicted" => Ok(Self::Evicted),
            _ => Err("Invalid result status.".into()),
        }
    }
}
impl From<QueryStatus> for ResultStatus {
    fn from(value: QueryStatus) -> Self {
        match value {
            QueryStatus::Completed => Self::Completed,
            QueryStatus::Cancelled => Self::Cancelled,
            QueryStatus::TimedOut => Self::TimedOut,
            QueryStatus::Truncated => Self::Truncated,
            QueryStatus::Failed => Self::Failed,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CellEncoding {
    Utf8,
    Hex,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ColumnDescriptor {
    pub name: String,
    pub native_type: String,
    pub native_type_id: Option<u32>,
    pub type_modifier: Option<i32>,
    // PostgreSQL RowDescription does not report nullability.
    pub nullable: Option<bool>,
    pub representation: String,
}
impl ColumnDescriptor {
    pub(super) fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.name.capacity()
            + self.native_type.capacity()
            + self.representation.capacity()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SetDescriptor {
    pub columns: Vec<ColumnDescriptor>,
    pub row_count: usize,
    pub row_versions: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultDescriptor {
    pub result_id: String,
    pub status: ResultStatus,
    pub sets: Vec<SetDescriptor>,
    pub rows_retained: usize,
    pub retained_bytes: usize,
    pub limit_reason: Option<String>,
    pub table_node_id: Option<String>,
}
/// Small, value-free snapshot for frequent updates while rows are arriving.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultProgress {
    pub result_id: String,
    pub status: ResultStatus,
    pub row_counts: Vec<usize>,
    pub rows_retained: usize,
    pub retained_bytes: usize,
    pub limit_reason: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RowVersion {
    pub table_oid: String,
    pub xmin: String,
    pub ctid: String,
}
impl RowVersion {
    pub fn valid(&self) -> bool {
        fn xid(raw: &str) -> bool {
            !raw.is_empty()
                && raw.len() <= 10
                && raw.bytes().all(|b| b.is_ascii_digit())
                && raw.parse::<u32>().is_ok()
        }
        xid(&self.table_oid)
            && self.table_oid != "0"
            && xid(&self.xmin)
            && self.ctid.len() <= 32
            && self.ctid.starts_with('(')
            && self.ctid.ends_with(')')
            && self.ctid[1..self.ctid.len() - 1]
                .split_once(',')
                .is_some_and(|(block, offset)| xid(block) && offset.parse::<u16>().is_ok())
    }
    pub(super) fn bytes(&self) -> usize {
        self.table_oid.capacity() + self.xmin.capacity() + self.ctid.capacity()
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ViewCell {
    pub text: String,
    pub is_null: bool,
    pub truncated: bool,
    pub encoding: CellEncoding,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Viewport {
    pub row_start: usize,
    pub column_start: usize,
    pub rows: Vec<Vec<ViewCell>>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ExactCell {
    pub data: String,
    pub encoding: CellEncoding,
    pub is_null: bool,
    pub offset: usize,
    pub next_offset: usize,
    pub total_bytes: usize,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CopyCell {
    pub data: String,
    pub is_null: bool,
    pub encoding: CellEncoding,
}
/// A cell holding the text searched for, and where it stands among all of
/// them: the grid's find bar says `3 of 17`.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FoundCell {
    pub row: usize,
    pub column: usize,
    /// One-based position of this match in row-major order.
    pub index: usize,
    pub matches: usize,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultLimits {
    pub max_rows: usize,
    pub query_bytes: usize,
    pub global_bytes: usize,
}
