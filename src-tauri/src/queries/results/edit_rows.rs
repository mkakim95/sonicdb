use super::{copy_value, CopyCell, ResultStore, RowVersion};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct EditRow {
    pub row: usize,
    pub cells: Vec<CopyCell>,
    pub version: RowVersion,
}

impl ResultStore {
    /// Read sparse exact values and their original versions under one store lock.
    pub fn edit_rows(
        &mut self,
        id: &str,
        owner: &str,
        node_id: &str,
        rows: &[usize],
        columns: &[usize],
    ) -> Result<Vec<EditRow>, String> {
        if rows.is_empty()
            || rows.len() > 256
            || columns.is_empty()
            || rows.len().saturating_mul(columns.len()) > 10_000
        {
            return Err("Read at most 256 rows and 10,000 exact cells per edit request.".into());
        }
        if rows.iter().copied().collect::<HashSet<_>>().len() != rows.len()
            || columns.iter().copied().collect::<HashSet<_>>().len() != columns.len()
        {
            return Err("Edit coordinates must not contain duplicates.".into());
        }
        let result = self.get(id)?;
        if result.status != "completed" {
            return Err("Only a completed table result can be edited.".into());
        }
        if result.owner != owner || result.table_node_id.as_deref() != Some(node_id) {
            return Err("These rows do not belong to the requested table tab.".into());
        }
        let set = result.sets.first().ok_or("Result has no table rows.")?;
        if rows.iter().any(|&row| row >= set.rows.len())
            || columns.iter().any(|&column| column >= set.columns.len())
        {
            return Err("The requested cells are no longer in this result.".into());
        }
        let mut total_bytes = 0;
        rows.iter()
            .map(|&row| {
                let version = set
                    .versions
                    .as_ref()
                    .and_then(|versions| versions.get(row))
                    .and_then(Option::as_ref)
                    .filter(|version| version.valid())
                    .ok_or("This row has no reliable version. Reload the page before editing.")?
                    .clone();
                let cells = columns
                    .iter()
                    .map(|&column| {
                        copy_value(
                            set.cell(row, column).ok_or("Invalid cell coordinates.")?,
                            &mut total_bytes,
                        )
                    })
                    .collect::<Result<_, _>>()?;
                Ok(EditRow {
                    row,
                    cells,
                    version,
                })
            })
            .collect()
    }
}
