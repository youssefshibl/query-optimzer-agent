# Query Optimizer Agent (`dbagent`)

Interactive CLI agent that chats with an LLM (Claude or OpenAI) about your PostgreSQL database. The model inspects schemas, runs `EXPLAIN ANALYZE`, and — with your confirmation — creates indexes concurrently to speed up slow queries.

## Architecture

![Architecture](arch.png)

### Module map

| File | Role |
|------|------|
| `src/main.ts` | Entrypoint, chat loop, system prompt, LangSmith turn tracing |
| `src/llm.ts` | OpenAI / Claude tool-calling wrappers (provider-agnostic messages) |
| `src/tools.ts` | Tool schemas + dispatch (`run_query`, `create_index_concurrently`) |
| `src/db.ts` | Postgres pool, read-only SQL, concurrent index creation |
| `src/stage.ts` | Infers optimize-loop stage labels (BASELINE → VERIFY → …) |
| `src/format.ts` | Terminal formatting for plans, tables, and agent answers |

## How it works

Standard tool-calling agent loop: the LLM reasons; the CLI only connects to Postgres, validates SQL, and executes tools.

1. You ask a question (e.g. why a query is slow).
2. The CLI sends the conversation + tool schemas to the LLM.
3. If the model calls `run_query`, the CLI runs read-only SQL and feeds the result back.
4. If it calls `create_index_concurrently`, you confirm with `y/N` before anything is written.
5. The loop repeats (up to 20 tool steps) until the model returns a final text answer.

### Optimize loop (performance questions)

When you ask about a slow query, the system prompt steers the model through this cycle. The CLI prints stage labels as tools run:

1. **BASELINE** — measure the current plan with `EXPLAIN ANALYZE`
2. **DIAGNOSE** — inspect catalogs / existing indexes
3. **TRY A FIX** — propose `CREATE INDEX CONCURRENTLY` (you must confirm)
4. **VERIFY** — re-run `EXPLAIN ANALYZE` and compare
5. **ITERATE** — if no win, try another approach
6. **ANSWER** — report before/after times and plan shape

## Safety

- `run_query` only allows read-only SQL (`SELECT`, `EXPLAIN`, …). Writes and plain `CREATE INDEX` are rejected before hitting the DB, and statements run in a `READ ONLY` transaction.
- `create_index_concurrently` only accepts `CREATE INDEX CONCURRENTLY ...`, always prompts `[y/N]`, and runs **outside** a transaction (required for `CONCURRENTLY`).
- The agent cannot `DROP` indexes; if an `INVALID` index is left behind, it tells you the manual `DROP INDEX CONCURRENTLY` to run.

## Setup

```bash
npm install
cp .env.example .env
# Edit .env: DATABASE_URL + ANTHROPIC_API_KEY (or OPENAI_API_KEY)
```

## Run

```bash
# Claude (default)
npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm claude

# OpenAI
npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm openai

# Or rely on .env (DATABASE_URL + LLM_PROVIDER)
npm start

# Full SQL + result tables for every tool step
npm run dbagent -- --verbose
```

| Flag | Description |
|------|-------------|
| `--conn`, `-c` | PostgreSQL connection string (else `DATABASE_URL`) |
| `--llm` | `openai` or `claude` (else `LLM_PROVIDER`, default `claude`) |
| `--verbose`, `-v` | Show full SQL and result tables per tool step |
| `--help`, `-h` | Show usage |

Type `quit` or `\exit` to leave the chat.

## Environment

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | PostgreSQL connection string |
| `LLM_PROVIDER` | `openai` or `claude` |
| `ANTHROPIC_API_KEY` | Required for Claude |
| `OPENAI_API_KEY` | Required for OpenAI |
| `DBAGENT_VERBOSE` | Set `1` for the same as `--verbose` |
| `LANGSMITH_TRACING` | Set `true` to send traces to LangSmith |
| `LANGSMITH_API_KEY` | LangSmith API key |
| `LANGSMITH_PROJECT` | LangSmith project name (optional) |

## LangSmith tracing

Set `LANGSMITH_TRACING=true` and `LANGSMITH_API_KEY` in `.env`. Each chat turn is traced as `dbagent_turn` with nested LLM and tool spans. View them at [smith.langchain.com](https://smith.langchain.com).

## Tools

1. **`run_query`** — read-only SQL only. Writes and plain `CREATE INDEX` are rejected.
2. **`create_index_concurrently`** — only `CREATE INDEX CONCURRENTLY ...`. Always prompts for confirmation before running.

## Example session

```
$ npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm claude
Connected to mydb. Ask me anything about your database.

You: why is "SELECT * FROM orders WHERE customer_id = 42 AND status = 'shipped'" slow?

  · step 1  BASELINE  EXPLAIN ANALYZE SELECT * FROM orders WHERE …  →  Seq Scan · time 812 ms

Agent wants to run:
  CREATE INDEX CONCURRENTLY idx_orders_customer_status ON orders (customer_id, status);
Create this index? Type y to confirm, N to cancel: y

  · step 2  VERIFY  EXPLAIN ANALYZE SELECT * FROM orders WHERE …  →  Index Scan · time 0.04 ms

Agent
────────────────────────────────────────
Seq Scan → Index Scan; ~20,000× faster (812 ms → 0.04 ms).
```

## Scripts

| Script | Command |
|--------|---------|
| Run CLI | `npm start` / `npm run dbagent` |
| Typecheck | `npm run typecheck` |
| Build | `npm run build` |
