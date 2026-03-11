# sql-srv-guardian

Catch slow SQL Server queries before they hit production.

A CLI that connects to your database, analyzes recently executed queries via DMVs (`sys.dm_exec_query_stats`), parses cached execution plans, and flags likely performance issues with suggestions for where to investigate.

## Why this exists

Developers often discover slow queries only after deployment. Execution plans are hard to interpret. Missing indexes are easy to overlook. Stale statistics go unnoticed until latency spikes.

**sql-srv-guardian** automates the triage: connect, analyze, get diagnostic suggestions to guide your investigation.

## Demo

```text
$ sql-srv-guardian analyze --conn "Server=localhost;Database=mydb;User Id=sa;Password=pass;TrustServerCertificate=true"

Connected to database.
Collecting top 20 slow queries from DMVs...
Found 20 queries. Fetching execution plans...
Successfully parsed 17/20 execution plans.

  sql-srv-guardian found 3 issue(s):

⚠  [SLOW_QUERY] [high confidence]
   Query: SELECT o.*, u.name FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status = @p1 ...
   Detalhe: Query averages 842ms over 12,430 calls (total: 10,474s). High frequency + high latency = critical impact.
   Sugestão: Review this query for optimization opportunities. Consider caching, query rewriting, or adding indexes.

⚠  [TABLE_SCAN_LARGE] — table: orders [medium confidence]
   Query: SELECT * FROM orders WHERE status = 'pending'
   Detalhe: Clustered Index Scan on "orders" with ~2,340,000 estimated rows and filter on "status". (Estimated plan from cache)
   Sugestão: CREATE NONCLUSTERED INDEX IX_orders_status ON orders (status);

⚠  [SORT_WARNING] — table: products [low confidence]
   Query: SELECT * FROM products ORDER BY created_at DESC
   Detalhe: Sort operation on ~1,200,000 estimated rows. Large sorts may spill to tempdb. (Estimated plan — actual behavior may differ.)
   Sugestão: -- Consider adding an index that provides the required sort order.

  ℹ  3 query(ies) could not be analyzed:

     • "SET NOCOUNT ON" — Plan not found in cache (may have been evicted)
     • "BACKUP DATABASE mydb TO DISK..." — Could not locate RelOp root in execution plan XML
```

## Features

- **TABLE_SCAN_LARGE** — Detects table scans and clustered index scans on tables with 100k+ rows where a nonclustered index would help. Checks existing indexes to avoid duplicates.
- **BAD_CARDINALITY** — Flags nodes where actual rows differ from estimates by 10x in either direction (stale statistics). *Requires actual execution plans.*
- **NESTED_LOOP_EXPLOSION** — Catches nested loops producing 50k+ row iterations. Checks if join column is already indexed. *Requires actual execution plans.*
- **SORT_WARNING** — Identifies sort spills to tempdb, or flags large estimated sorts (500k+ rows) as potential concerns.
- **SLOW_QUERY** — Marks queries averaging >500ms with 100+ calls as critical.

Each diagnostic includes a **confidence level** (high/medium/low) so you know how much to trust the suggestion.

## Installation

```bash
npm install -g sql-srv-guardian
```

Or run directly:

```bash
npx ts-node src/index.ts analyze --conn "Server=localhost;Database=mydb;User Id=sa;Password=pass;TrustServerCertificate=true"
```

## Usage

```bash
sql-srv-guardian analyze --conn "Server=localhost;Database=mydb;User Id=sa;Password=pass;TrustServerCertificate=true"
```

You can also use the URI format:

```bash
sql-srv-guardian analyze --conn "mssql://sa:pass@localhost/mydb"
```

The tool will:
1. Connect to your SQL Server database
2. Read the top 20 slowest queries from `sys.dm_exec_query_stats`
3. Fetch cached execution plans from `sys.dm_exec_query_plan`
4. Parse XML plans into a normalized tree structure
5. Check existing indexes via `sys.indexes`
6. Apply 5 performance heuristics with confidence scoring
7. Print diagnostics with suggested fixes
8. List any queries that could not be analyzed (with reasons)

### Prerequisites

Your login must have the `VIEW SERVER STATE` permission. If it doesn't, sql-srv-guardian will tell you how to grant it:

```text
Error: Cannot access SQL Server DMVs.

The VIEW SERVER STATE permission is required.
To grant it, run in the master database:

  USE master;
  GRANT VIEW SERVER STATE TO [your_login];
```

**Minimum version:** SQL Server 2017+ (uses `STRING_AGG`).

## How it works

```
sys.dm_exec_query_stats ──→ Top 20 by avg elapsed time
                                   │
                     sys.dm_exec_query_plan(plan_handle)
                                   │
                        XML plan parsing (fast-xml-parser)
                                   │
                        Recursive RelOp tree walk
                                   │
                        5 deterministic heuristics
                           + index existence check
                           + confidence scoring
                                   │
                         Colored terminal report
```

1. **Collector** reads `sys.dm_exec_query_stats` joined with `sys.dm_exec_sql_text` ordered by average elapsed time
2. **Planner** fetches cached XML execution plans from `sys.dm_exec_query_plan` and parses them into a normalized tree. No query re-execution needed.
3. **Analyzer** walks the plan tree, checks existing indexes, and applies each heuristic with a confidence level. Cached plans (estimated-only) skip rules that need actual execution data.
4. **Reporter** prints diagnostics with severity, confidence, details, and T-SQL suggestions. Lists queries that could not be analyzed.

No ORMs. No LLMs. No magic. Just deterministic rules applied to real execution plans.

## Limitations

- Cached execution plans are **estimated-only** — they lack actual execution statistics. This means BAD_CARDINALITY and NESTED_LOOP_EXPLOSION rules are dormant when using cached plans.
- Plans may be **evicted from cache** between collection and fetch. These queries are reported as skipped.
- Index suggestions for complex multi-column filters are marked as low confidence — always review before applying.
- Requires **SQL Server 2017+** for the `STRING_AGG` function used in index queries.
- The tool reads query plans, not actual production traffic patterns.

## Contributing

Contributions are welcome. To add a new performance rule:

1. Add your check function in `src/analyzer.ts` following the existing pattern
2. Use `walkNodes()` to traverse the execution plan tree
3. Return a `Diagnostic` with rule name, detail, suggestion, and confidence level
4. Wire it into `analyzeAll()`

## License

MIT
