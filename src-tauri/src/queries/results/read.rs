use super::{
    packed::{hex, text, Value},
    CellEncoding, CopyCell, ExactCell, ResultStore, ViewCell, Viewport,
};

impl ResultStore {
    pub fn copy_cell(
        &mut self,
        id: &str,
        set: usize,
        row: usize,
        column: usize,
    ) -> Result<ExactCell, String> {
        let e = self.get(id)?;
        let cell = e
            .sets
            .get(set)
            .and_then(|s| s.cell(row, column))
            .ok_or("Invalid cell coordinates.")?;
        let size = match cell {
            Value::Binary(b) => b.len().saturating_mul(2),
            _ => cell.raw().len(),
        };
        if size > 1024 * 1024 {
            return Err(
                "Exact copy is limited to 1 MiB. Export this result to CSV instead.".into(),
            );
        }
        let (data, encoding) = match cell {
            Value::Text(t) => (text(t), CellEncoding::Utf8),
            Value::Binary(b) => (hex(b), CellEncoding::Hex),
            Value::Null => (String::new(), CellEncoding::Utf8),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Value::Null),
            offset: 0,
            next_offset: cell.raw().len(),
            total_bytes: cell.raw().len(),
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub fn copy_range(
        &mut self,
        id: &str,
        set: usize,
        row_start: usize,
        row_end: usize,
        column_start: usize,
        column_end: usize,
    ) -> Result<Vec<Vec<CopyCell>>, String> {
        let e = self.get(id)?;
        let set = e.sets.get(set).ok_or("Invalid result set.")?;
        let rows = row_end
            .checked_sub(row_start)
            .ok_or("Invalid copy range.")?;
        let columns = column_end
            .checked_sub(column_start)
            .ok_or("Invalid copy range.")?;
        if rows == 0
            || columns == 0
            || rows.saturating_mul(columns) > 10_000
            || row_end > set.rows.len()
            || column_end > set.columns.len()
        {
            return Err("Select at most 10,000 retained cells to copy.".into());
        }
        let mut total_bytes = 0usize;
        let mut output = Vec::with_capacity(rows);
        for row in row_start..row_end {
            let mut values = Vec::with_capacity(columns);
            for column in column_start..column_end {
                let value = set.cell(row, column).ok_or("Invalid cell coordinates.")?;
                values.push(copy_value(value, &mut total_bytes)?);
            }
            output.push(values);
        }
        Ok(output)
    }

    pub fn viewport(
        &mut self,
        id: &str,
        set: usize,
        row_start: usize,
        row_count: usize,
        column_start: usize,
        column_count: usize,
    ) -> Result<Viewport, String> {
        if row_count > 200 || column_count > 64 || row_count.saturating_mul(column_count) > 2048 {
            return Err("Viewport exceeds the 200 row, 64 column or 2048 cell limit.".into());
        }
        let e = self.get(id)?;
        let set = e.sets.get(set).ok_or("Invalid result set.")?;
        if row_start > set.rows.len() || column_start > set.columns.len() {
            return Err("Invalid viewport range.".into());
        }
        // Allocate fairly across the actual rectangle so read-ahead rows cannot
        // exhaust the budget before the visible rows receive their previews.
        let cells = row_count.min(set.rows.len() - row_start)
            * column_count.min(set.columns.len() - column_start);
        let cell_limit = (256 * 1024 / cells.max(1)).min(1024);
        let width = set.columns.len();
        let column_end = column_start.saturating_add(column_count).min(width);
        let rows = (row_start..row_start.saturating_add(row_count).min(set.rows.len()))
            .filter_map(|row| set.row_at(row))
            .map(|row| {
                (column_start..column_end)
                    .filter_map(|column| row.get(column, width))
                    .map(|cell| {
                        let limit = cell_limit;
                        let (preview, encoding) = match cell {
                            Value::Null => (String::new(), CellEncoding::Utf8),
                            Value::Text(s) => (
                                text(&s[..utf8_end(s, limit.min(s.len()))]),
                                CellEncoding::Utf8,
                            ),
                            Value::Binary(b) => {
                                (hex(&b[..(limit / 2).min(b.len())]), CellEncoding::Hex)
                            }
                        };
                        let truncated = match cell {
                            Value::Binary(b) => preview.len() / 2 < b.len(),
                            _ => preview.len() < cell.raw().len(),
                        };
                        ViewCell {
                            text: preview,
                            is_null: matches!(cell, Value::Null),
                            truncated,
                            encoding,
                        }
                    })
                    .collect()
            })
            .collect();
        Ok(Viewport {
            row_start,
            column_start,
            rows,
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub fn cell(
        &mut self,
        id: &str,
        set: usize,
        row: usize,
        column: usize,
        offset: usize,
        max_bytes: usize,
    ) -> Result<ExactCell, String> {
        if max_bytes == 0 || max_bytes > 65536 {
            return Err("Exact cell reads require 1 to 65,536 bytes.".into());
        }
        let e = self.get(id)?;
        let cell = e
            .sets
            .get(set)
            .and_then(|s| s.cell(row, column))
            .ok_or("Invalid cell coordinates.")?;
        let raw = cell.raw();
        if offset > raw.len() {
            return Err("Invalid cell byte offset.".into());
        }
        let mut end = offset.saturating_add(max_bytes).min(raw.len());
        let (data, encoding) = match cell {
            Value::Text(s) => {
                if !is_char_boundary(s, offset) {
                    return Err("Offset must be a UTF-8 boundary.".into());
                }
                end = utf8_end(s, end);
                if end == offset && end < raw.len() {
                    return Err("Read size is smaller than the next UTF-8 character.".into());
                }
                (text(&s[offset..end]), CellEncoding::Utf8)
            }
            Value::Binary(_) => (hex(&raw[offset..end]), CellEncoding::Hex),
            Value::Null => (String::new(), CellEncoding::Utf8),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Value::Null),
            offset,
            next_offset: end,
            total_bytes: raw.len(),
        })
    }
}

/// `str::is_char_boundary` for bytes known to be UTF-8.
fn is_char_boundary(bytes: &[u8], at: usize) -> bool {
    at == bytes.len() || bytes.get(at).is_some_and(|b| (*b as i8) >= -0x40)
}
fn utf8_end(bytes: &[u8], mut end: usize) -> usize {
    while !is_char_boundary(bytes, end) {
        end -= 1;
    }
    end
}
pub(super) fn copy_value(value: Value<'_>, total_bytes: &mut usize) -> Result<CopyCell, String> {
    const LIMIT: usize = 1024 * 1024;
    const ERROR: &str = "Copy is limited to 1 MiB of exact values. Export this result instead.";
    let minimum_bytes = match value {
        Value::Binary(bytes) => bytes.len().saturating_mul(2),
        _ => value.raw().len(),
    };
    if minimum_bytes > LIMIT.saturating_sub(*total_bytes) {
        return Err(ERROR.into());
    }
    let (data, is_null, encoding) = match value {
        Value::Text(bytes) => (text(bytes), false, CellEncoding::Utf8),
        Value::Binary(bytes) => (hex(bytes), false, CellEncoding::Hex),
        Value::Null => (String::new(), true, CellEncoding::Utf8),
    };
    *total_bytes = total_bytes.saturating_add(data.len());
    if *total_bytes > LIMIT {
        return Err(ERROR.into());
    }
    Ok(CopyCell {
        data,
        is_null,
        encoding,
    })
}
