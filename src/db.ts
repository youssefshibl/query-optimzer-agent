import pg from "pg";

const { Pool } = pg;

const FORBIDDEN_PATTERN =
  /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE\s+INDEX|GRANT|REVOKE|COPY|CALL|DO\b|EXECUTE|VACUUM|REINDEX|CLUSTER|COMMENT|SECURITY)\b/i;

export type Db = {
  pool: pg.Pool;
  executeReadonly: (sql: string) => Promise<string>;
  executeConcurrently: (sql: string) => Promise<string>;
  close: () => Promise<void>;
};

export function createDb(connectionString: string): Db {
  const pool = new Pool({ connectionString });

  async function executeReadonly(sql: string): Promise<string> {
    const trimmed = sql.trim();
    if (!trimmed) {
      return "Error: empty SQL statement.";
    }
    if (FORBIDDEN_PATTERN.test(trimmed)) {
      return (
        "Error: only read-only statements are allowed via run_query " +
        "(SELECT, EXPLAIN, EXPLAIN ANALYZE, SHOW, etc.). " +
        "Use create_index_concurrently for CREATE INDEX CONCURRENTLY."
      );
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET TRANSACTION READ ONLY");
      const result = await client.query(trimmed);
      await client.query("COMMIT");

      const fields = result.fields.map((f) => f.name);
      const rows = result.rows as Record<string, unknown>[];

      // EXPLAIN returns a QUERY PLAN column — give the LLM a clean plan tree
      const planKey = fields.find(
        (k) => k.toLowerCase() === "query plan" || k.toLowerCase() === "queryplan",
      );
      if (planKey) {
        const plan = rows.map((r) => String(r[planKey] ?? "")).join("\n");
        return `QUERY PLAN\n${plan}`;
      }

      return JSON.stringify(
        {
          rowCount: result.rowCount ?? rows.length,
          fields,
          rows,
        },
        null,
        2,
      );
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback errors
      }
      return `Error executing query: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      client.release();
    }
  }

  async function findInvalidIndexes(client: pg.PoolClient): Promise<string[]> {
    const result = await client.query<{ indexname: string }>(`
      SELECT c.relname AS indexname
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      WHERE NOT i.indisvalid
        AND c.relkind = 'i'
    `);
    return result.rows.map((r) => r.indexname);
  }

  async function executeConcurrently(sql: string): Promise<string> {
    const trimmed = sql.trim();
    // Must run outside any transaction for CONCURRENTLY to work
    const client = await pool.connect();
    try {
      await client.query(trimmed);
      return `Success: index created.\nSQL: ${trimmed}`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      let invalidNote = "";
      try {
        const invalid = await findInvalidIndexes(client);
        if (invalid.length > 0) {
          invalidNote =
            `\n\nWARNING: The following INVALID index(es) may have been left behind: ` +
            `${invalid.join(", ")}. ` +
            `Suggest DROP INDEX CONCURRENTLY <name> and retry. ` +
            `(Note: DROP must be run manually by the user — this tool cannot DROP.)`;
        }
      } catch {
        // ignore lookup failures
      }
      return `Error creating index: ${message}${invalidNote}`;
    } finally {
      client.release();
    }
  }

  return {
    pool,
    executeReadonly,
    executeConcurrently,
    close: async () => {
      await pool.end();
    },
  };
}
