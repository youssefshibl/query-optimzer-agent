import { isExplainSql } from "./format.js";

export type StageName =
  | "THINKING"
  | "BASELINE"
  | "DIAGNOSE"
  | "TRY_A_FIX"
  | "VERIFY"
  | "ITERATE"
  | "ANSWER";

export type StageInfo = {
  name: StageName;
  label: string;
  detail: string;
};

const CATALOG_PATTERN =
  /\b(pg_catalog|information_schema|pg_indexes|pg_class|pg_index|pg_attribute|pg_stat|pg_tables|pg_namespace)\b/i;

/**
 * Tracks optimize-loop progress so the CLI can print the current stage.
 */
export class LoopTracker {
  explainCount = 0;
  indexAttempts = 0;
  indexSucceeded = 0;
  catalogQueries = 0;
  otherQueries = 0;
  toolRounds = 0;

  inferStage(toolName: string, sql: string): StageInfo {
    const trimmed = sql.trim();

    if (toolName === "create_index_concurrently") {
      this.indexAttempts += 1;
      if (this.indexAttempts === 1) {
        return {
          name: "TRY_A_FIX",
          label: "TRY A FIX",
          detail: "proposing CREATE INDEX CONCURRENTLY",
        };
      }
      return {
        name: "ITERATE",
        label: "ITERATE",
        detail: `trying another index (attempt ${this.indexAttempts})`,
      };
    }

    if (isExplainSql(trimmed)) {
      this.explainCount += 1;
      if (this.explainCount === 1) {
        return {
          name: "BASELINE",
          label: "BASELINE",
          detail: "measuring current plan with EXPLAIN ANALYZE",
        };
      }
      if (this.indexAttempts > 0) {
        return {
          name: "VERIFY",
          label: "VERIFY",
          detail: "re-measuring after index change (before vs after)",
        };
      }
      return {
        name: "DIAGNOSE",
        label: "DIAGNOSE",
        detail: "additional EXPLAIN to understand the plan",
      };
    }

    if (CATALOG_PATTERN.test(trimmed)) {
      this.catalogQueries += 1;
      return {
        name: "DIAGNOSE",
        label: "DIAGNOSE",
        detail: "inspecting schema / existing indexes",
      };
    }

    this.otherQueries += 1;
    return {
      name: "DIAGNOSE",
      label: "DIAGNOSE",
      detail: "running a read-only inspection query",
    };
  }

  noteIndexResult(result: string): void {
    if (/^Success/i.test(result)) {
      this.indexSucceeded += 1;
    }
  }
}
