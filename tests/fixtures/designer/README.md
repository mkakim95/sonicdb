# Table designer acceptance fixtures

The SQL scripts are hand-authored expectations. The JSON files currently hold hand-authored expected catalog snapshots, not captured server output: disposable Docker containers could not start because daemon storage was read-only during implementation. Deterministic round trips exercise these snapshots; live catalog equality and execution remain unverified.

When Docker is available, run `SONICDB_UPDATE_DESIGNER_FIXTURES=1 bash scripts/test-connections-live.sh --server live_designer_`, review every JSON diff against the fixture SQL, then run without the update variable. Never treat deterministic snapshot round trips as proof of live acceptance.
