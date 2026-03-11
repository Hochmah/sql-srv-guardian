import * as sql from 'mssql';
import { XMLParser } from 'fast-xml-parser';

export interface ExplainNode {
  nodeType: string;
  logicalOp: string;
  relationName?: string;
  schema?: string;
  estimatedRows: number;
  actualRows?: number;
  actualExecutions?: number;
  filter?: string;
  seekPredicate?: string;
  sortColumns?: string[];
  warnings?: string[];
  children: ExplainNode[];
}

export interface ExplainSuccess {
  ok: true;
  plan: ExplainNode;
  estimated: boolean;
}

export interface ExplainFailure {
  ok: false;
  reason: string;
}

export type ExplainOutcome = ExplainSuccess | ExplainFailure;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) =>
    name === 'RelOp' ||
    name === 'ColumnReference' ||
    name === 'OrderByColumn' ||
    name === 'SetPredicate' ||
    name === 'ScalarOperator',
});

function stripBrackets(s: string): string {
  return s.replace(/^\[|\]$/g, '');
}

function extractObjectInfo(opElement: Record<string, unknown>): {
  relationName?: string;
  schema?: string;
} {
  // The Object element can be inside IndexScan, TableScan, etc.
  const obj =
    getChild(opElement, 'Object') as Record<string, unknown> | undefined;
  if (!obj) return {};

  const table = obj['@_Table'] as string | undefined;
  const schema = obj['@_Schema'] as string | undefined;

  return {
    relationName: table ? stripBrackets(table) : undefined,
    schema: schema ? stripBrackets(schema) : undefined,
  };
}

function extractPredicate(opElement: Record<string, unknown>): string | undefined {
  const predicate = getChild(opElement, 'Predicate') as Record<string, unknown> | undefined;
  if (!predicate) return undefined;

  const scalar = getChild(predicate, 'ScalarOperator') as Record<string, unknown> | undefined;
  if (scalar) {
    // ScalarOperator may be an array due to isArray config
    const target = Array.isArray(scalar) ? scalar[0] : scalar;
    if (target && typeof target === 'object') {
      return (target as Record<string, unknown>)['@_ScalarString'] as string | undefined;
    }
  }

  return undefined;
}

function extractSeekPredicate(opElement: Record<string, unknown>): string | undefined {
  const seekPredicates = getChild(opElement, 'SeekPredicates') as Record<string, unknown> | undefined;
  if (!seekPredicates) return undefined;

  const seekPredicate = getChild(seekPredicates, 'SeekPredicate') as Record<string, unknown> | undefined;
  if (!seekPredicate) return undefined;

  // Try to get the ScalarString from nested elements
  const prefix = getChild(seekPredicate, 'Prefix') ?? getChild(seekPredicate, 'StartRange') ?? getChild(seekPredicate, 'EndRange');
  if (prefix && typeof prefix === 'object') {
    const rangeExpr = getChild(prefix as Record<string, unknown>, 'RangeExpressions');
    if (rangeExpr && typeof rangeExpr === 'object') {
      const scalar = getChild(rangeExpr as Record<string, unknown>, 'ScalarOperator');
      if (scalar) {
        const target = Array.isArray(scalar) ? scalar[0] : scalar;
        if (target && typeof target === 'object') {
          return (target as Record<string, unknown>)['@_ScalarString'] as string | undefined;
        }
      }
    }
  }

  return undefined;
}

function extractSortColumns(opElement: Record<string, unknown>): string[] | undefined {
  const orderBy = getChild(opElement, 'OrderBy') as Record<string, unknown> | undefined;
  if (!orderBy) return undefined;

  const orderByColumns = orderBy['OrderByColumn'] as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(orderByColumns)) return undefined;

  const cols: string[] = [];
  for (const obc of orderByColumns) {
    const colRef = getChild(obc, 'ColumnReference') as Record<string, unknown> | undefined;
    if (colRef) {
      const target = Array.isArray(colRef) ? colRef[0] : colRef;
      if (target && typeof target === 'object') {
        const col = (target as Record<string, unknown>)['@_Column'] as string | undefined;
        if (col) cols.push(stripBrackets(col));
      }
    }
  }

  return cols.length > 0 ? cols : undefined;
}

function extractWarnings(relOp: Record<string, unknown>): string[] | undefined {
  const warnings = getChild(relOp, 'Warnings') as Record<string, unknown> | undefined;
  if (!warnings) return undefined;

  const result: string[] = [];
  for (const key of Object.keys(warnings)) {
    if (key.startsWith('@_')) continue;
    result.push(key);
  }
  return result.length > 0 ? result : undefined;
}

function getChild(obj: Record<string, unknown>, name: string): unknown {
  // Try direct child
  if (obj[name] !== undefined) return obj[name];

  // Search one level deep in non-attribute children
  for (const key of Object.keys(obj)) {
    if (key.startsWith('@_') || key === '#text') continue;
    const child = obj[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      const nested = (child as Record<string, unknown>)[name];
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

// Known operator element names in SQL Server showplan XML
const OPERATOR_ELEMENTS = [
  'TableScan', 'IndexScan', 'IndexSeek', 'ClusteredIndexScan',
  'ClusteredIndexSeek', 'NestedLoops', 'Hash', 'MergeJoin',
  'Sort', 'Filter', 'Top', 'StreamAggregate', 'HashMatch',
  'Parallelism', 'ComputeScalar', 'ConstantScan', 'Concatenation',
  'Update', 'Insert', 'Delete', 'TableValuedFunction', 'Spool',
  'Segment', 'Sequence', 'Assert', 'Collapse', 'Split',
  'WindowAggregate', 'AdaptiveJoin', 'BatchHashTableBuild',
  'ColumnStoreIndexScan', 'ColumnStoreIndexInsert',
];

function findOperatorElement(relOp: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const name of OPERATOR_ELEMENTS) {
    if (relOp[name] && typeof relOp[name] === 'object') {
      return relOp[name] as Record<string, unknown>;
    }
  }
  // Fallback: try any non-attribute child that is an object
  for (const key of Object.keys(relOp)) {
    if (key.startsWith('@_') || key === 'RelOp' || key === 'Warnings' || key === 'OutputList' || key === 'RunTimeInformation') continue;
    const child = relOp[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      return child as Record<string, unknown>;
    }
  }
  return undefined;
}

function findChildRelOps(element: Record<string, unknown>): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];

  // Direct RelOp children
  if (element['RelOp']) {
    const relOps = element['RelOp'];
    if (Array.isArray(relOps)) {
      result.push(...relOps);
    } else if (typeof relOps === 'object') {
      result.push(relOps as Record<string, unknown>);
    }
    return result;
  }

  // Search one level deep in operator-specific elements
  for (const key of Object.keys(element)) {
    if (key.startsWith('@_') || key === '#text') continue;
    const child = element[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      const nested = (child as Record<string, unknown>)['RelOp'];
      if (nested) {
        if (Array.isArray(nested)) {
          result.push(...nested);
        } else if (typeof nested === 'object') {
          result.push(nested as Record<string, unknown>);
        }
      }
    }
  }

  return result;
}

function parseRelOp(relOp: Record<string, unknown>): ExplainNode {
  const nodeType = (relOp['@_PhysicalOp'] as string) || 'Unknown';
  const logicalOp = (relOp['@_LogicalOp'] as string) || nodeType;
  const estimatedRows = Number(relOp['@_EstimateRows']) || 0;

  // Actual execution stats (from SET STATISTICS XML ON plans)
  let actualRows: number | undefined;
  let actualExecutions: number | undefined;
  const runtime = relOp['RunTimeInformation'] as Record<string, unknown> | undefined;
  if (runtime) {
    const threadStats = runtime['RunTimeCountersPerThread'];
    if (threadStats) {
      const stats = Array.isArray(threadStats) ? threadStats[0] : threadStats;
      if (stats && typeof stats === 'object') {
        const s = stats as Record<string, unknown>;
        actualRows = s['@_ActualRows'] !== undefined ? Number(s['@_ActualRows']) : undefined;
        actualExecutions = s['@_ActualExecutions'] !== undefined ? Number(s['@_ActualExecutions']) : undefined;
      }
    }
  }

  // Find the operator-specific element (e.g., IndexScan, Sort, NestedLoops)
  const opElement = findOperatorElement(relOp);

  let relationName: string | undefined;
  let schema: string | undefined;
  let filter: string | undefined;
  let seekPredicate: string | undefined;
  let sortColumns: string[] | undefined;

  if (opElement) {
    const objInfo = extractObjectInfo(opElement);
    relationName = objInfo.relationName;
    schema = objInfo.schema;
    filter = extractPredicate(opElement);
    seekPredicate = extractSeekPredicate(opElement);
    sortColumns = extractSortColumns(opElement);
  }

  const warnings = extractWarnings(relOp);

  // Find child RelOp nodes
  const childRelOps = opElement ? findChildRelOps(opElement) : findChildRelOps(relOp);
  const children = childRelOps.map(parseRelOp);

  return {
    nodeType,
    logicalOp,
    relationName,
    schema,
    estimatedRows,
    actualRows,
    actualExecutions,
    filter,
    seekPredicate,
    sortColumns,
    warnings,
    children,
  };
}

function findRootRelOp(parsed: Record<string, unknown>): Record<string, unknown> | null {
  // Navigate: ShowPlanXML > BatchSequence > Batch > Statements > StmtSimple > QueryPlan > RelOp
  const showPlan = parsed['ShowPlanXML'] as Record<string, unknown> | undefined;
  if (!showPlan) return null;

  const batchSequence = showPlan['BatchSequence'] as Record<string, unknown> | undefined;
  if (!batchSequence) return null;

  const batch = batchSequence['Batch'] as Record<string, unknown> | undefined;
  if (!batch) return null;

  const statements = batch['Statements'] as Record<string, unknown> | undefined;
  if (!statements) return null;

  // StmtSimple may be an object or array
  let stmtSimple = statements['StmtSimple'] as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
  if (Array.isArray(stmtSimple)) {
    stmtSimple = stmtSimple[0];
  }
  if (!stmtSimple) return null;

  const queryPlan = stmtSimple['QueryPlan'] as Record<string, unknown> | undefined;
  if (!queryPlan) return null;

  const relOp = queryPlan['RelOp'];
  if (Array.isArray(relOp)) return relOp[0] as Record<string, unknown>;
  return relOp as Record<string, unknown> | null;
}

export async function fetchPlan(
  pool: sql.ConnectionPool,
  planHandle: Buffer
): Promise<ExplainOutcome> {
  try {
    const result = await pool
      .request()
      .input('planHandle', sql.VarBinary(64), planHandle)
      .query('SELECT query_plan FROM sys.dm_exec_query_plan(@planHandle)');

    if (result.recordset.length === 0 || !result.recordset[0].query_plan) {
      return { ok: false, reason: 'Plan not found in cache (may have been evicted)' };
    }

    const xmlString = String(result.recordset[0].query_plan);
    const parsed = xmlParser.parse(xmlString) as Record<string, unknown>;

    const rootRelOp = findRootRelOp(parsed);
    if (!rootRelOp) {
      return { ok: false, reason: 'Could not locate RelOp root in execution plan XML' };
    }

    const plan = parseRelOp(rootRelOp);
    return { ok: true, plan, estimated: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: message };
  }
}
