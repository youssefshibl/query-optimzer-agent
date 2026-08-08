import { traceable } from "langsmith/traceable";
import type { Db } from "./db.js";

export type ToolArgs = { sql: string };

export type ConfirmIndexFn = (sql: string) => Promise<boolean>;

export const TOOL_NAMES = {
  run_query: "run_query",
  create_index_concurrently: "create_index_concurrently",
} as const;

const CONCURRENT_INDEX_PATTERN = /^\s*CREATE\s+INDEX\s+CONCURRENTLY\b/i;

/** Shared tool definitions used by both OpenAI and Claude wrappers. */
export const TOOL_DEFINITIONS = [
  {
    name: TOOL_NAMES.run_query,
    description:
      "Execute a read-only SQL statement against PostgreSQL (SELECT, EXPLAIN, EXPLAIN ANALYZE, SHOW, etc.). " +
      "Returns rows or plan output as JSON. Rejects writes and DDL.",
    input_schema: {
      type: "object" as const,
      properties: {
        sql: {
          type: "string",
          description: "The read-only SQL statement to execute.",
        },
      },
      required: ["sql"],
    },
  },
  {
    name: TOOL_NAMES.create_index_concurrently,
    description:
      "Create a PostgreSQL index using CREATE INDEX CONCURRENTLY. " +
      "The user will be asked to confirm before the statement runs. " +
      "Only accepts statements that start with CREATE INDEX CONCURRENTLY.",
    input_schema: {
      type: "object" as const,
      properties: {
        sql: {
          type: "string",
          description:
            'Full statement, e.g. CREATE INDEX CONCURRENTLY idx_name ON table (col);',
        },
      },
      required: ["sql"],
    },
  },
];

export function toOpenAITools() {
  return TOOL_DEFINITIONS.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

export function toClaudeTools() {
  return TOOL_DEFINITIONS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
}

async function dispatchToolImpl(
  name: string,
  args: ToolArgs,
  ctx: { db: Db; confirmIndex: ConfirmIndexFn },
): Promise<string> {
  if (name === TOOL_NAMES.run_query) {
    if (!args.sql || typeof args.sql !== "string") {
      return "Error: run_query requires a string 'sql' argument.";
    }
    return ctx.db.executeReadonly(args.sql);
  }

  if (name === TOOL_NAMES.create_index_concurrently) {
    if (!args.sql || typeof args.sql !== "string") {
      return "Error: create_index_concurrently requires a string 'sql' argument.";
    }
    if (!CONCURRENT_INDEX_PATTERN.test(args.sql)) {
      return (
        "Error: only CREATE INDEX CONCURRENTLY ... statements are allowed. " +
        "Got: " +
        args.sql.slice(0, 200)
      );
    }

    const ok = await ctx.confirmIndex(args.sql);
    if (!ok) {
      return "user declined to create this index";
    }
    return ctx.db.executeConcurrently(args.sql);
  }

  return `Error: unknown tool "${name}".`;
}

/** Dispatches a tool call and records it as a LangSmith tool span when tracing is on. */
export async function dispatchTool(
  name: string,
  args: ToolArgs,
  ctx: { db: Db; confirmIndex: ConfirmIndexFn },
): Promise<string> {
  return traceable(
    async (toolName: string, toolArgs: ToolArgs) =>
      dispatchToolImpl(toolName, toolArgs, ctx),
    {
      name,
      run_type: "tool",
      metadata: { tool_name: name },
      processInputs: ({ args: [toolName, toolArgs] }) => ({
        name: toolName,
        sql: toolArgs.sql,
      }),
    },
  )(name, args);
}
