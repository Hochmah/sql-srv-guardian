import { ExplainNode } from './planner';
import { SlowQuery } from './collector';

export interface Diagnostic {
  rule: string;
  table: string;
  query: string;
  detail: string;
  suggestion: string;
  severity: 'warning' | 'critical';
  confidence: 'high' | 'medium' | 'low';
}

// ---------------------------------------------------------------------------
// Tree walker
// ---------------------------------------------------------------------------

function walkNodes(node: ExplainNode, callback: (n: ExplainNode) => void): void {
  callback(node);
  for (const child of node.children) {
    walkNodes(child, callback);
  }
}

// ---------------------------------------------------------------------------
// Helper: extract column names from a Filter expression
// ---------------------------------------------------------------------------

function extractFilterColumns(filter: string): string[] {
  // Remove fully-qualified prefixes: [db].[schema].[table].
  const cleaned = filter.replace(/\[\w+\]\.\[\w+\]\.\[\w+\]\./g, '');
  // Remove remaining brackets
  const noBrackets = cleaned.replace(/\[|\]/g, '');
  // Split on AND / OR
  const parts = noBrackets.split(/\bAND\b|\bOR\b/i);
  const columns: string[] = [];
  for (const part of parts) {
    const match = part.match(/(\w+)\s*[=<>!]/);
    if (match) {
      const col = match[1];
      // Exclude common SQL keywords/literals
      if (col && !columns.includes(col) && !['N', 'NULL', 'CONVERT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END'].includes(col.toUpperCase())) {
        columns.push(col);
      }
    }
  }
  return columns.length > 0 ? columns : ['<unknown column>'];
}

// ---------------------------------------------------------------------------
// Helper: check if a column is already indexed
// ---------------------------------------------------------------------------

function isColumnIndexed(
  column: string,
  indexDefs: string[]
): boolean {
  const colLower = column.toLowerCase();
  return indexDefs.some((def) => {
    const lower = def.toLowerCase();
    return (
      lower.includes(`(${colLower})`) ||
      lower.includes(`(${colLower},`) ||
      lower.includes(`, ${colLower})`) ||
      lower.includes(`, ${colLower},`)
    );
  });
}

// ---------------------------------------------------------------------------
// Helper: extract join column from a condition
// ---------------------------------------------------------------------------

function extractJoinColumn(node: ExplainNode): string {
  const cond = node.filter || node.seekPredicate;
  if (!cond) return '<join column>';
  // SQL Server format: [db].[schema].[table].[column] = [db].[schema].[table2].[column2]
  const match = cond.match(/\[(\w+)\]\s*=\s*\[\w+\]\.\[\w+\]\.\[\w+\]\.\[(\w+)\]/);
  if (match) return match[2];
  // Fallback: last bracketed identifier before =
  const fallback = cond.match(/\[(\w+)\]\s*=/);
  if (fallback) return fallback[1];
  return '<join column>';
}

// ---------------------------------------------------------------------------
// Helper: find the inner relation table of a Nested Loop
// ---------------------------------------------------------------------------

function findInnerRelation(node: ExplainNode): string {
  if (node.children.length >= 2) {
    const inner = node.children[1];
    return inner.relationName || '<inner table>';
  }
  return '<inner table>';
}

// ---------------------------------------------------------------------------
// Rule 1: TABLE_SCAN_LARGE
// ---------------------------------------------------------------------------

export function checkTableScanLarge(
  plan: ExplainNode,
  query: string,
  indexesByTable: Map<string, string[]>,
  estimated: boolean
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  walkNodes(plan, (node) => {
    const isTableScan = node.nodeType === 'Table Scan';
    const isClusteredScanWithFilter =
      node.nodeType === 'Clustered Index Scan' && node.filter;

    if (
      (isTableScan || isClusteredScanWithFilter) &&
      node.estimatedRows > 100_000 &&
      node.filter
    ) {
      const table = node.relationName || '<unknown>';
      const columns = extractFilterColumns(node.filter);
      const tableIndexes = indexesByTable.get(table) || [];
      const isMultiColumn = columns.length > 1;

      // Check if all filter columns are already indexed
      const allIndexed = columns.every((col) =>
        col !== '<unknown column>' && isColumnIndexed(col, tableIndexes)
      );
      if (allIndexed) return;

      const unindexedCols = columns.filter(
        (col) => col !== '<unknown column>' && !isColumnIndexed(col, tableIndexes)
      );

      let confidence: 'high' | 'medium' | 'low';
      let suggestion: string;
      let detailSuffix = '';

      const scanType = isTableScan ? 'Table Scan' : 'Clustered Index Scan';

      if (isMultiColumn) {
        confidence = 'low';
        detailSuffix = ' Complex filter detected — manual review recommended.';
        suggestion = `-- Consider a composite index:\nCREATE NONCLUSTERED INDEX IX_${table}_composite ON ${table} (${unindexedCols.join(', ')});`;
      } else {
        confidence = 'high';
        const col = unindexedCols[0] || columns[0];
        suggestion = `CREATE NONCLUSTERED INDEX IX_${table}_${col} ON ${table} (${col});`;
      }

      if (estimated) {
        detailSuffix += ' (Estimated plan from cache)';
        if (confidence === 'high') confidence = 'medium';
      }

      diagnostics.push({
        rule: 'TABLE_SCAN_LARGE',
        table,
        query,
        detail: `${scanType} on "${table}" with ~${node.estimatedRows.toLocaleString()} estimated rows and filter on ${columns.map((c) => `"${c}"`).join(', ')}.${detailSuffix}`,
        suggestion,
        severity: 'warning',
        confidence,
      });
    }
  });

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Rule 2: BAD_CARDINALITY (bidirectional)
// ---------------------------------------------------------------------------

export function checkBadCardinality(
  plan: ExplainNode,
  query: string
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  walkNodes(plan, (node) => {
    if (node.actualRows === undefined || node.estimatedRows <= 0) return;

    const actualExecutions = node.actualExecutions ?? 1;
    const totalActual = node.actualRows * actualExecutions;
    const totalPlanned = node.estimatedRows;

    // Underestimate: actual >> planned
    if (totalActual > 10 * totalPlanned) {
      const table = node.relationName || '<unknown>';
      const ratio = Math.round(totalActual / totalPlanned);
      diagnostics.push({
        rule: 'BAD_CARDINALITY',
        table,
        query,
        detail: `Planner underestimated: expected ${totalPlanned.toLocaleString()} rows but got ${totalActual.toLocaleString()} actual rows (${ratio}x off). Statistics are likely stale.`,
        suggestion: `UPDATE STATISTICS ${table};`,
        severity: 'warning',
        confidence: 'high',
      });
    }

    // Overestimate: planned >> actual
    if (totalActual > 0 && totalPlanned > 10 * totalActual) {
      const table = node.relationName || '<unknown>';
      const ratio = Math.round(totalPlanned / totalActual);
      diagnostics.push({
        rule: 'BAD_CARDINALITY',
        table,
        query,
        detail: `Planner overestimated: expected ${totalPlanned.toLocaleString()} rows but got ${totalActual.toLocaleString()} actual rows (${ratio}x off). This can cause suboptimal join strategies.`,
        suggestion: `UPDATE STATISTICS ${table};`,
        severity: 'warning',
        confidence: 'high',
      });
    }
  });

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Rule 3: NESTED_LOOP_EXPLOSION
// ---------------------------------------------------------------------------

export function checkNestedLoopExplosion(
  plan: ExplainNode,
  query: string,
  indexesByTable: Map<string, string[]>
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  walkNodes(plan, (node) => {
    if (node.nodeType === 'Nested Loops') {
      const executions = node.actualExecutions ?? 1;
      const rows = node.actualRows ?? 0;
      if (executions * rows > 50_000) {
        const innerTable = findInnerRelation(node);
        const joinCol = extractJoinColumn(node);
        const tableIndexes = indexesByTable.get(innerTable) || [];

        // Skip if join column is already indexed
        if (joinCol !== '<join column>' && isColumnIndexed(joinCol, tableIndexes)) {
          return;
        }

        diagnostics.push({
          rule: 'NESTED_LOOP_EXPLOSION',
          table: innerTable,
          query,
          detail: `Nested Loops produced ${(executions * rows).toLocaleString()} rows (${executions.toLocaleString()} executions x ${rows.toLocaleString()} rows). Consider adding an index on the inner relation to reduce loop cost.`,
          suggestion: `CREATE NONCLUSTERED INDEX IX_${innerTable}_${joinCol} ON ${innerTable} (${joinCol});`,
          severity: 'warning',
          confidence: joinCol === '<join column>' ? 'low' : 'medium',
        });
      }
    }
  });

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Rule 4: SORT_WARNING
// ---------------------------------------------------------------------------

export function checkSortWarning(
  plan: ExplainNode,
  query: string,
  estimated: boolean
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  walkNodes(plan, (node) => {
    // Check for actual sort spill warnings in plan XML
    if (node.warnings && node.warnings.some((w) => w.includes('SpillToTempDb'))) {
      const table = node.relationName || '<unknown>';
      diagnostics.push({
        rule: 'SORT_WARNING',
        table,
        query,
        detail: 'Sort operation spilled to tempdb. The data set is too large to sort in memory.',
        suggestion:
          '-- Consider adding a covering index to avoid the sort, or:\n' +
          '-- Restructure the query to reduce the result set before sorting.\n' +
          '-- Server-level: review max server memory and tempdb configuration.',
        severity: 'warning',
        confidence: 'high',
      });
      return;
    }

    // For estimated plans: flag very large sorts as potential concern
    if (
      estimated &&
      node.nodeType === 'Sort' &&
      node.estimatedRows > 500_000
    ) {
      const table = node.relationName || '<unknown>';
      diagnostics.push({
        rule: 'SORT_WARNING',
        table,
        query,
        detail: `Sort operation on ~${node.estimatedRows.toLocaleString()} estimated rows. Large sorts may spill to tempdb. (Estimated plan — actual behavior may differ.)`,
        suggestion:
          '-- Consider adding an index that provides the required sort order.\n' +
          '-- Or restructure the query to reduce rows before sorting.',
        severity: 'warning',
        confidence: 'low',
      });
    }
  });

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Rule 5: SLOW_QUERY
// ---------------------------------------------------------------------------

export function checkSlowQuery(sq: SlowQuery): Diagnostic | null {
  if (sq.meanTime > 500 && sq.calls > 100) {
    return {
      rule: 'SLOW_QUERY',
      table: '-',
      query: sq.query,
      detail: `Query averages ${Math.round(sq.meanTime)}ms over ${sq.calls.toLocaleString()} calls (total: ${Math.round(sq.totalTime / 1000)}s). High frequency + high latency = critical impact.`,
      suggestion: 'Review this query for optimization opportunities. Consider caching, query rewriting, or adding indexes.',
      severity: 'critical',
      confidence: 'high',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main analysis function
// ---------------------------------------------------------------------------

export function analyzeAll(
  plans: Array<{
    slowQuery: SlowQuery;
    plan: ExplainNode | null;
    estimated: boolean;
  }>,
  indexesByTable: Map<string, string[]>
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const { slowQuery, plan, estimated } of plans) {
    // Rule 5 applies to the query metadata, not the plan
    const slowDiag = checkSlowQuery(slowQuery);
    if (slowDiag) diagnostics.push(slowDiag);

    // Rules 1-4 require a valid execution plan
    if (!plan) continue;

    // TABLE_SCAN_LARGE works with estimatedRows (ok for estimated plans)
    diagnostics.push(...checkTableScanLarge(plan, slowQuery.query, indexesByTable, estimated));

    // BAD_CARDINALITY needs actualRows — skip for estimated plans
    if (!estimated) {
      diagnostics.push(...checkBadCardinality(plan, slowQuery.query));
    }

    // NESTED_LOOP_EXPLOSION needs actualRows/actualExecutions — skip for estimated plans
    if (!estimated) {
      diagnostics.push(...checkNestedLoopExplosion(plan, slowQuery.query, indexesByTable));
    }

    // SORT_WARNING works for both estimated and actual plans (different signals)
    diagnostics.push(...checkSortWarning(plan, slowQuery.query, estimated));
  }

  return diagnostics;
}
