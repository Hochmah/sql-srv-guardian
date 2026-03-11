import * as sql from 'mssql';

export interface SlowQuery {
  queryId: string;
  query: string;
  calls: number;
  meanTime: number;
  totalTime: number;
  planHandle: Buffer;
}

export class InsufficientPermissionsError extends Error {
  constructor() {
    super(
      'Cannot access SQL Server DMVs.\n\n' +
      'The VIEW SERVER STATE permission is required.\n' +
      'To grant it, run in the master database:\n\n' +
      '  USE master;\n' +
      '  GRANT VIEW SERVER STATE TO [your_login];\n'
    );
    this.name = 'InsufficientPermissionsError';
  }
}

export async function collectSlowQueries(pool: sql.ConnectionPool): Promise<SlowQuery[]> {
  // Check permissions by attempting a simple DMV query
  try {
    await pool.request().query('SELECT TOP 1 1 FROM sys.dm_exec_query_stats');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('permission') || msg.includes('297')) {
      throw new InsufficientPermissionsError();
    }
    throw err;
  }

  const result = await pool.request().query(`
    SELECT TOP 20
      CONVERT(VARCHAR(256), qs.query_hash, 2) AS query_id,
      SUBSTRING(
        st.text,
        (qs.statement_start_offset / 2) + 1,
        (
          (CASE qs.statement_end_offset
            WHEN -1 THEN DATALENGTH(st.text)
            ELSE qs.statement_end_offset
          END - qs.statement_start_offset) / 2
        ) + 1
      ) AS query,
      qs.execution_count AS calls,
      (qs.total_elapsed_time / qs.execution_count) / 1000.0 AS mean_time,
      qs.total_elapsed_time / 1000.0 AS total_time,
      qs.plan_handle
    FROM sys.dm_exec_query_stats qs
    CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
    WHERE qs.execution_count > 0
      AND st.text NOT LIKE '%dm_exec_query_stats%'
      AND st.text NOT LIKE '%dm_exec_sql_text%'
    ORDER BY (qs.total_elapsed_time / qs.execution_count) DESC
  `);

  return result.recordset.map((row: Record<string, unknown>) => ({
    queryId: String(row.query_id),
    query: String(row.query ?? ''),
    calls: Number(row.calls),
    meanTime: Number(row.mean_time),
    totalTime: Number(row.total_time),
    planHandle: row.plan_handle as Buffer,
  }));
}

export async function fetchTableIndexes(
  pool: sql.ConnectionPool,
  schema: string,
  tableName: string
): Promise<string[]> {
  const result = await pool
    .request()
    .input('schema', sql.NVarChar, schema)
    .input('tableName', sql.NVarChar, tableName)
    .query(`
      SELECT
        i.name AS index_name,
        STRING_AGG(c.name, ', ') WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns
      FROM sys.indexes i
      INNER JOIN sys.index_columns ic
        ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      INNER JOIN sys.columns c
        ON ic.object_id = c.object_id AND ic.column_id = c.column_id
      WHERE i.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@tableName))
        AND i.type > 0
        AND ic.is_included_column = 0
      GROUP BY i.name
    `);

  return result.recordset.map(
    (row: Record<string, unknown>) => `${row.index_name} (${row.columns})`
  );
}
