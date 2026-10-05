# Table designer acceptance fixtures

The SQL scripts are hand-authored expectations. The JSON files were captured and verified against disposable PostgreSQL 16.15 and ClickHouse 26.3.33.24 servers on 2026-10-05. The initial expected snapshots needed only PostgreSQL generated-expression formatting corrections.

Run `SONICDB_UPDATE_DESIGNER_FIXTURES=1 bash scripts/test-connections-live.sh --server live_designer_` to recapture JSON, review every diff against the fixture SQL, then run without the update variable. Deterministic snapshot tests complement the live catalog equality and console execution tests.
