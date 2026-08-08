# dbagent — PostgreSQL Query Optimizer CLI

Interactive CLI agent that chats with an LLM (Claude or OpenAI) about your PostgreSQL database. The model can run read-only SQL (`EXPLAIN ANALYZE`, etc.) and, with your confirmation, create indexes concurrently.

## Setup

```bash
npm install
cp .env.example .env
# Edit .env: set DATABASE_URL and ANTHROPIC_API_KEY (or OPENAI_API_KEY)
```

## Run

```bash
# Claude (default)
npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm claude

# OpenAI
npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm openai

# Or rely on .env (DATABASE_URL + LLM_PROVIDER)
npm start
```

Flags:

| Flag | Description |
|------|-------------|
| `--conn`, `-c` | PostgreSQL connection string (else `DATABASE_URL`) |
| `--llm` | `openai` or `claude` (else `LLM_PROVIDER`, default `claude`) |
| `--help` | Show usage |

Type `quit` or `\exit` to leave the chat.

## Environment

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | PostgreSQL connection string |
| `LLM_PROVIDER` | `openai` or `claude` |
| `ANTHROPIC_API_KEY` | Required for Claude |
| `OPENAI_API_KEY` | Required for OpenAI |
| `LANGSMITH_TRACING` | Set `true` to send traces to LangSmith |
| `LANGSMITH_API_KEY` | LangSmith API key |
| `LANGSMITH_PROJECT` | LangSmith project name (optional) |

## LangSmith tracing

Set `LANGSMITH_TRACING=true` and `LANGSMITH_API_KEY` in `.env`. Each chat turn is traced as a parent run (`dbagent_turn`) with nested LLM and tool spans. View them at [smith.langchain.com](https://smith.langchain.com).

## Tools

1. **`run_query`** — read-only SQL only (`SELECT`, `EXPLAIN`, `EXPLAIN ANALYZE`, …). Writes and plain `CREATE INDEX` are rejected.
2. **`create_index_concurrently`** — only `CREATE INDEX CONCURRENTLY ...`. Always prompts `Create this index? [y/N]` before running, outside a transaction.

## Example session

```
$ npm run dbagent -- --conn "postgres://user:pass@localhost/mydb" --llm claude
Connected to mydb. Ask me anything about your database.

You: why is "SELECT * FROM orders WHERE customer_id = 42 AND status = 'shipped'" slow?

Agent: Let me check the plan first...
[calls run_query: EXPLAIN ANALYZE SELECT * FROM orders WHERE customer_id = 42 AND status = 'shipped']
[tool result: Seq Scan on orders, cost=18452, actual time=812ms, no index used]

Agent: This query does a sequential scan over the whole orders table because there's
no index on customer_id/status. I'd suggest:

  CREATE INDEX CONCURRENTLY idx_orders_customer_status ON orders (customer_id, status);

Want me to create it?

You: yes

Agent wants to run:
  CREATE INDEX CONCURRENTLY idx_orders_customer_status ON orders (customer_id, status);
Create this index? [y/N]: y

[index created outside a transaction, table stays writable throughout]

Agent: Done. I re-ran EXPLAIN ANALYZE and it now uses an Index Scan, actual time 0.04ms
— about 20,000x faster than before.

You: quit
```

## Project layout

```
src/
  main.ts   — CLI entrypoint and agent loop
  db.ts     — PostgreSQL pool, readonly + concurrent index execution
  llm.ts    — OpenAI / Claude tool-calling wrappers
  tools.ts  — tool schemas and dispatch
```
