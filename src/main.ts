#!/usr/bin/env node
import "dotenv/config";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { isTracingEnabled } from "langsmith";
import { RunTree } from "langsmith/run_trees";
import { traceable } from "langsmith/traceable";
import { createDb, type Db } from "./db.js";
import {
  formatToolResultForDisplay,
  printAgentAnswer,
  printIndexConfirmPrompt,
  printLoopDone,
  printQuietStep,
  printStage,
  printThinking,
  printToolCall,
  printToolResult,
} from "./format.js";
import {
  getLlmProvider,
  type AgentMessage,
  type LlmClient,
  type LlmProvider,
} from "./llm.js";
import { LoopTracker } from "./stage.js";
import { dispatchTool } from "./tools.js";

const SYSTEM_PROMPT = `You are a database assistant with two tools: run_query and create_index_concurrently.

## Answering data / schema questions (IMPORTANT)
When the user asks something vague like "show first user", "what tables exist", "show indexes",
or "get first product" — DO NOT ask them to clarify. Discover the answer with run_query:

1. List tables if needed:
   SELECT table_schema, table_name FROM information_schema.tables
   WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2;
2. If they say "user" / "users", look for tables named users, user, accounts, customers,
   profiles, etc. If none match, pick the closest table and say what you used.
3. Then SELECT * FROM <table> ORDER BY 1 LIMIT 1 (or a sensible primary key) and answer.
4. Only ask a clarifying question if tools still cannot resolve it (e.g. zero tables, or
   several equally likely tables and the request is ambiguous after you listed them).

Never assume schema from memory — always check with a query.

## Optimize loop (slow queries / performance)
When the user asks about a slow query or wants to optimize one, follow this loop
(keep calling tools until you have a real before/after comparison or run out of ideas):

1. BASELINE — Run EXPLAIN ANALYZE on the exact query. Record plan shape, actual time,
   and whether it uses Seq Scan / Index Scan / etc. Never guess.
2. DIAGNOSE — Check schema/indexes with run_query (pg_indexes, information_schema,
   pg_catalog) if needed.
3. TRY A FIX — Prefer CREATE INDEX CONCURRENTLY when the plan shows a clear missing
   index. Ask to create it via create_index_concurrently (user must confirm).
4. VERIFY — After an index is created (or if the user declined), run EXPLAIN ANALYZE
   again on the SAME query. Compare baseline vs new: plan node, actual time, rows.
5. ITERATE — If the index did NOT help (same plan / similar time), say so clearly,
   then think of the next idea (different columns/order, partial index, expression
   index, query rewrite suggestion). Try the next idea and verify again.
6. STOP — Give a final answer once you have a clear win, or when further indexes are
   unlikely to help (small table, already Index Scan, etc.). Always show before vs
   after numbers in the final answer.

## Rules
- Use run_query for SELECT / EXPLAIN / EXPLAIN ANALYZE / catalog inspection only.
- To create an index you MUST call create_index_concurrently. Never paste a CREATE INDEX
  for the user to run themselves as the only action — call the tool so the CLI can ask
  the user for confirmation. The CLI will pause and ask [y/N]; if they decline, you will
  receive "user declined to create this index" and must continue without assuming it ran.
- Never suggest a plain CREATE INDEX (without CONCURRENTLY). Never INSERT/UPDATE/DELETE/DROP/TRUNCATE/ALTER.
- You cannot DROP indexes via tools — if an unused/failed index should be removed,
  tell the user the exact DROP INDEX CONCURRENTLY statement to run manually.
- Format the final answer for a terminal: short summary, bullets, before/after times,
  SQL in fenced code blocks.`;

const MAX_TOOL_STEPS = 20;

function parseArgs(argv: string[]): {
  conn?: string;
  llm: LlmProvider;
  help: boolean;
  verbose: boolean;
} {
  let conn: string | undefined;
  let llm: LlmProvider =
    (process.env.LLM_PROVIDER as LlmProvider | undefined) ?? "claude";
  let help = false;
  let verbose = process.env.DBAGENT_VERBOSE === "1";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--conn" || arg === "-c") {
      conn = argv[++i];
    } else if (arg === "--llm") {
      const v = argv[++i];
      if (v !== "openai" && v !== "claude") {
        throw new Error(`Invalid --llm value "${v}". Use openai or claude.`);
      }
      llm = v;
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    }
  }

  if (llm !== "openai" && llm !== "claude") {
    llm = "claude";
  }

  return { conn, llm, help, verbose };
}

function printHelp(): void {
  console.log(`Usage: dbagent [--conn DATABASE_URL] [--llm openai|claude] [--verbose]

Options:
  --conn, -c     PostgreSQL connection string (default: DATABASE_URL env)
  --llm          LLM provider: openai | claude (default: LLM_PROVIDER env or claude)
  --verbose, -v  Show full SQL and result tables for every tool step
  --help, -h     Show this help

Environment:
  DATABASE_URL          PostgreSQL connection string
  OPENAI_API_KEY        Required when --llm openai
  ANTHROPIC_API_KEY     Required when --llm claude
  LLM_PROVIDER          Default provider (openai | claude)
  DBAGENT_VERBOSE=1     Same as --verbose
  LANGSMITH_TRACING     Set to true to send traces to LangSmith
  LANGSMITH_API_KEY     LangSmith API key
  LANGSMITH_PROJECT     Optional project name (default: default)

By default only a one-line status per tool step is shown; the full answer is printed at the end.
Exit the chat with: quit  or  \\exit`);
}

type ConfirmIndexFn = (sql: string) => Promise<boolean>;

const runAgentTurn = traceable(
  async (params: {
    userText: string;
    messages: AgentMessage[];
    llm: LlmClient;
    db: Db;
    confirmIndex: ConfirmIndexFn;
    verbose: boolean;
  }): Promise<string> => {
    const { messages, llm, db, confirmIndex, verbose } = params;

    const tracker = new LoopTracker();
    let toolSteps = 0;
    while (true) {
      printThinking(toolSteps);
      const response = await llm.call(messages);

      if (response.type === "tool_calls") {
        if (toolSteps + response.toolCalls.length > MAX_TOOL_STEPS) {
          printStage(
            "STOP",
            "hit max tool steps — asking model to summarize",
            toolSteps + 1,
          );
          const stopMsg =
            "Stopped after too many tool steps. Summarize what you learned so far " +
            "and the next best step for the user.";
          messages.push({ role: "user", content: stopMsg });
          printThinking(toolSteps);
          const final = await llm.call(messages);
          const text =
            final.type === "text"
              ? final.text
              : "(stopped: too many tool steps — try asking again with a narrower goal)";
          printLoopDone();
          printAgentAnswer(text);
          messages.push({ role: "assistant", content: text });
          return text;
        }

        messages.push({
          role: "assistant_tool_calls",
          toolCalls: response.toolCalls,
          raw: response.rawAssistantMessage,
        });

        const results: Array<{ toolCallId: string; content: string }> = [];
        for (const tc of response.toolCalls) {
          toolSteps += 1;
          tracker.toolRounds = toolSteps;
          const stage = tracker.inferStage(tc.name, tc.args.sql ?? "");
          const sql = tc.args.sql ?? "";

          if (verbose || tc.name === "create_index_concurrently") {
            printStage(stage.label, stage.detail, toolSteps);
            if (verbose) {
              printToolCall(tc.name, sql);
            }
          }

          const toolResult = await dispatchTool(tc.name, tc.args, {
            db,
            confirmIndex,
          });
          if (tc.name === "create_index_concurrently") {
            tracker.noteIndexResult(toolResult);
          }

          if (verbose) {
            printToolResult(
              formatToolResultForDisplay(tc.name, sql, toolResult),
            );
          } else if (tc.name === "create_index_concurrently") {
            printToolResult(
              formatToolResultForDisplay(tc.name, sql, toolResult),
            );
          } else {
            printQuietStep(toolSteps, stage.label, sql, toolResult);
          }

          results.push({ toolCallId: tc.id, content: toolResult });
        }

        messages.push({ role: "tool_results", results });
        continue;
      }

      printLoopDone();
      const text = response.text || "(empty response)";
      printAgentAnswer(text);
      messages.push({ role: "assistant", content: text });
      return text;
    }
  },
  {
    name: "dbagent_turn",
    run_type: "chain",
    processInputs: ({ userText }) => ({ input: userText }),
  },
);

async function flushLangSmith(): Promise<void> {
  if (!isTracingEnabled()) return;
  try {
    await RunTree.getSharedClient().awaitPendingTraceBatches();
  } catch {
    // Best-effort flush on exit; ignore network/auth errors.
  }
}

async function main(): Promise<void> {
  const {
    conn,
    llm: llmProvider,
    help,
    verbose,
  } = parseArgs(process.argv.slice(2));

  if (help) {
    printHelp();
    process.exit(0);
  }

  const connectionString = conn ?? process.env.DATABASE_URL;
  if (!connectionString) {
    console.error(
      "Error: provide a PostgreSQL connection string via --conn or DATABASE_URL.",
    );
    printHelp();
    process.exit(1);
  }

  const db = createDb(connectionString);
  const llm = getLlmProvider(llmProvider);

  // Smoke-test the connection and get DB name for the greeting
  let dbName = "postgres";
  try {
    const result = await db.pool.query("SELECT current_database() AS name");
    dbName = result.rows[0]?.name ?? dbName;
  } catch (err) {
    console.error(
      "Failed to connect to PostgreSQL:",
      err instanceof Error ? err.message : err,
    );
    await db.close();
    process.exit(1);
  }

  const rl = readline.createInterface({ input, output });

  const confirmIndex = async (sql: string): Promise<boolean> => {
    printIndexConfirmPrompt(sql);
    const answer = (
      await rl.question("Create this index? Type y to confirm, N to cancel: ")
    )
      .trim()
      .toLowerCase();
    const ok = answer === "y" || answer === "yes";
    if (ok) {
      console.log("Confirmed — creating index...\n");
    } else {
      console.log("Cancelled — index was NOT created.\n");
    }
    return ok;
  };

  const messages: AgentMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
  ];

  console.log(`Connected to ${dbName}. Ask me anything about your database.`);
  console.log(
    "Note: CREATE INDEX always asks for your confirmation (y/N) before running.",
  );
  if (isTracingEnabled()) {
    const project =
      process.env.LANGSMITH_PROJECT ||
      process.env.LANGCHAIN_PROJECT ||
      "default";
    console.log(`LangSmith tracing on → project "${project}".`);
  }
  if (!verbose) {
    console.log(
      "Tip: tool steps stay compact; use --verbose to see full SQL/results.\n",
    );
  } else {
    console.log("");
  }

  const cleanup = async () => {
    rl.close();
    await flushLangSmith();
    await db.close();
  };

  try {
    while (true) {
      const userText = (await rl.question("You: ")).trim();
      if (!userText) continue;
      if (userText === "quit" || userText === "\\exit") {
        break;
      }

      messages.push({ role: "user", content: userText });
      await runAgentTurn({
        userText,
        messages,
        llm,
        db,
        confirmIndex,
        verbose,
      });
    }
  } finally {
    await cleanup();
  }
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await flushLangSmith();
  process.exit(1);
});
