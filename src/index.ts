#!/usr/bin/env node

import { Command } from 'commander';
import * as sql from 'mssql';
import chalk from 'chalk';
import { collectSlowQueries, fetchTableIndexes, InsufficientPermissionsError } from './collector';
import { fetchPlan, fetchEstimatedPlanFromText, ExplainNode } from './planner';
import { analyzeAll } from './analyzer';
import { printReport, printSkippedQueries, SkippedQuery } from './reporter';

const program = new Command();

program
  .name('sql-srv-guardian')
  .description('Analyze SQL Server query performance via DMVs and execution plans')
  .version('1.0.0');

program
  .command('analyze')
  .description('Collect slow queries, parse execution plans, and report diagnostics')
  .requiredOption('--conn <connection_string>', 'SQL Server connection string')
  .action(async (opts: { conn: string }) => {
    let pool: sql.ConnectionPool | null = null;

    try {
      pool = await sql.connect(opts.conn);
      console.log(chalk.gray('Connected to database.\n'));

      // Step 1: Collect slow queries
      console.log(chalk.gray('Collecting top 20 slow queries from DMVs...'));
      const slowQueries = await collectSlowQueries(pool);

      if (slowQueries.length === 0) {
        console.log(chalk.yellow('\nNo queries found in DMV cache. The server may be freshly started or have no recorded activity.\n'));
        return;
      }

      console.log(chalk.gray(`Found ${slowQueries.length} queries. Fetching execution plans...\n`));

      // Step 2: Fetch cached plan for each query
      const plans: Array<{
        slowQuery: (typeof slowQueries)[number];
        plan: ExplainNode | null;
        estimated: boolean;
      }> = [];
      const skipped: SkippedQuery[] = [];

      for (const sq of slowQueries) {
        let outcome = await fetchPlan(pool, sq.planHandle);

        // Fallback: if cached plan was evicted, generate an estimated plan from query text
        if (!outcome.ok && outcome.reason.includes('Plan not found in cache')) {
          outcome = await fetchEstimatedPlanFromText(pool, sq.query);
        }

        if (outcome.ok) {
          plans.push({ slowQuery: sq, plan: outcome.plan, estimated: outcome.estimated });
        } else {
          plans.push({ slowQuery: sq, plan: null, estimated: false });
          skipped.push({ query: sq.query, reason: outcome.reason });
        }
      }

      const explained = plans.filter((p) => p.plan !== null).length;
      console.log(chalk.gray(`Successfully parsed ${explained}/${slowQueries.length} execution plans.\n`));

      // Step 3: Collect existing indexes for tables found in plans
      const tableRefs = new Set<string>();
      for (const { plan } of plans) {
        if (!plan) continue;
        const collectTables = (node: ExplainNode): void => {
          if (node.relationName) tableRefs.add(`${node.schema || 'dbo'}.${node.relationName}`);
          node.children.forEach(collectTables);
        };
        collectTables(plan);
      }

      const indexesByTable = new Map<string, string[]>();
      for (const ref of tableRefs) {
        try {
          const parts = ref.split('.');
          const schema = parts[0];
          const tableName = parts[1];
          const indexes = await fetchTableIndexes(pool, schema, tableName);
          // Store by table name only (analyzer uses relationName without schema)
          indexesByTable.set(tableName, indexes);
        } catch {
          const tableName = ref.split('.').pop() || ref;
          indexesByTable.set(tableName, []);
        }
      }

      // Step 4: Analyze
      const diagnostics = analyzeAll(plans, indexesByTable);

      // Step 5: Report
      printReport(diagnostics);
      printSkippedQueries(skipped);
    } catch (err) {
      if (err instanceof InsufficientPermissionsError) {
        console.error(chalk.red(`\nError: ${err.message}`));
      } else if (err instanceof Error) {
        console.error(chalk.red(`\nConnection error: ${err.message}`));
      } else {
        console.error(chalk.red('\nUnknown error occurred.'));
      }
      process.exitCode = 1;
    } finally {
      if (pool) {
        await pool.close().catch(() => { });
      }
    }
  });

program.parse();
