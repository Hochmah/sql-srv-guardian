# Changelog

## 1.0.0

Initial release.

### Features

- **TABLE_SCAN_LARGE** — Detects table scans and clustered index scans on 100k+ row tables with filter predicates. Checks existing indexes to avoid duplicate suggestions. Supports both single-column (high confidence) and multi-column (low confidence) filters.
- **BAD_CARDINALITY** — Flags 10x deviation between estimated and actual rows in both directions (underestimate and overestimate). Requires actual execution plans.
- **NESTED_LOOP_EXPLOSION** — Catches nested loops producing 50k+ row iterations. Verifies join column is not already indexed before suggesting.
- **SORT_WARNING** — Identifies sort spills to tempdb via plan warnings. For estimated plans, flags sorts with 500k+ estimated rows as potential concern (low confidence).
- **SLOW_QUERY** — Marks queries averaging >500ms with 100+ calls as critical impact.

### Architecture

- Collects slow queries from `sys.dm_exec_query_stats` + `sys.dm_exec_sql_text` DMVs
- Fetches cached XML execution plans from `sys.dm_exec_query_plan`
- Parses XML plans into normalized tree structure using `fast-xml-parser`
- Checks existing indexes via `sys.indexes` + `sys.index_columns` + `sys.columns`
- All diagnostics include confidence levels (high/medium/low)
- Skipped queries are reported with reasons
