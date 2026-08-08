# Prompt: Build a Simple LLM Tool-Calling CLI Agent for DB Queries

Copy everything below into your AI coding tool (Claude Code, etc.) as the task description.

---

## Task

Build a simple interactive CLI agent in **[Node.js/TypeScript or Python — pick one]** that lets a user chat with an LLM (OpenAI or Claude) about their database. The LLM has **tools** to run SQL and create indexes; it decides on its own when to use them. Keep the whole thing as simple as possible — no separate rule-based optimizer/index-advisor modules. The LLM does the reasoning; the code just wires up the connection, tools, and loop.

## The Flow (this is the whole design)

1. User asks a question or gives a query in plain text (e.g. "why is this query slow: SELECT ... " or "check if orders table needs an index").
2. That message is sent to the LLM along with the available tools.
3. The LLM thinks and decides: answer directly, OR call a tool.
4. If it calls a tool, the CLI executes it against the DB and sends the result back to the LLM.
5. The LLM keeps thinking/looping — call another tool, look at results, call again — until it has enough information.
6. The LLM gives a final plain-text answer, which is printed to the user.
7. Wait for the next user message and repeat.

This is a standard **agent loop**: `user message -> LLM -> (tool call -> tool result)* -> LLM final answer -> print`.

## Tools Given to the LLM

Only two tools, both simple:

1. **`run_query(sql: string)`**
   - Executes any read-only statement (`SELECT`, `EXPLAIN`, `EXPLAIN ANALYZE`, etc.) against the connected DB.
   - Returns rows / plan output as text or JSON back to the LLM.
   - Reject (return an error string to the LLM, don't execute) any statement that isn't read-only: block `INSERT`, `UPDATE`, `DELETE`, `DROP`, `TRUNCATE`, `ALTER`, and plain `CREATE INDEX` (must go through the tool below instead).

2. **`create_index_concurrently(sql: string)`**
   - Only accepts a `CREATE INDEX CONCURRENTLY ...` statement (validate the string starts with this; reject anything else).
   - **Before running it against the DB, the CLI must pause and show the user the exact SQL, then ask: `Create this index? [y/N]`.**
   - If the user confirms: run it **outside any transaction block** (required for `CONCURRENTLY` to work), then return success/failure to the LLM.
   - If the user declines: return `"user declined to create this index"` to the LLM (don't touch the DB) so the LLM can adjust its answer instead of assuming it worked.
   - If the concurrent build fails and leaves an `INVALID` index behind, report that back to the LLM as the tool result so it can tell the user and suggest `DROP INDEX` + retry.

That's it — no other tools needed. The LLM uses `run_query` to run `EXPLAIN ANALYZE` itself, inspect plans, spot missing indexes, and decide when an index is worth suggesting.

## Loop (pseudocode)

```
db = connect_to_postgres(conn_string)
llm = get_llm_provider()   // "openai" or "claude", from --llm flag or env LLM_PROVIDER

messages = [ { role: "system", content: SYSTEM_PROMPT } ]

print("Connected. Ask me anything about your database.")

while True:
    user_text = input("You: ")
    if user_text in ("\\exit", "quit"): break

    messages.append({ role: "user", content: user_text })

    while True:   // inner "thinking" loop
        response = llm.call(messages, tools=[run_query, create_index_concurrently])

        if response.has_tool_call:
            name, args = response.tool_call

            if name == "create_index_concurrently":
                print("\nLLM wants to run:\n  " + args.sql)
                ok = input("Create this index? [y/N]: ").lower() == "y"
                if ok:
                    tool_result = db.execute_concurrently(args.sql)
                else:
                    tool_result = "user declined to create this index"
            else:  // run_query
                tool_result = db.execute_readonly(args.sql)

            messages.append({ role: "assistant", tool_call: response.tool_call })
            messages.append({ role: "tool", content: tool_result })
            continue   // let the LLM see the result and think again

        else:
            print("Agent: " + response.text)
            messages.append({ role: "assistant", content: response.text })
            break   // final answer given, go back to waiting for the next user message
```

## System Prompt (give this to the LLM)

```
You are a database assistant with two tools: run_query and create_index_concurrently.

- Use run_query to inspect the database: run SELECT and EXPLAIN ANALYZE statements to
  understand schema, data, and query performance. Never assume — check with a query.
- Before suggesting an index, run EXPLAIN ANALYZE first so your suggestion is based on
  a real query plan, not a guess.
- Only create indexes by calling create_index_concurrently with a
  "CREATE INDEX CONCURRENTLY ..." statement. Never suggest a plain CREATE INDEX.
- Never attempt INSERT, UPDATE, DELETE, DROP, TRUNCATE, or ALTER.
- Think step by step, call tools as needed, and only give your final answer once you
  have enough information. Explain your reasoning briefly in plain text.
```

## Database Connection
- PostgreSQL only, to start (has `EXPLAIN ANALYZE` and `CREATE INDEX CONCURRENTLY`).
- Accept a connection string via `--conn` flag or `.env` (`DATABASE_URL`).
- Connect once at startup, keep the connection/pool open for the whole session.

## LLM Provider (OpenAI or Claude)
- Support both, switchable via `--llm openai|claude` or env `LLM_PROVIDER`.
- Use each provider's native tool-calling / function-calling API (OpenAI `tools`, Claude `tool_use`) — both support the loop above directly.
- Read API keys from env only: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`. Never hardcode or prompt the user to paste a key into chat.
- Suggested SDKs: `openai` and `@anthropic-ai/sdk` (Node), or `openai` and `anthropic` (Python).
- Suggested models: `gpt-4.1`/`gpt-4o` for OpenAI, `claude-sonnet-4-6` for Claude.

## Safety Rules (non-negotiable)
- `run_query` only ever executes read-only statements. Anything else is rejected before it reaches the DB.
- `create_index_concurrently` only ever executes `CREATE INDEX CONCURRENTLY`, and **always** requires a human `[y/N]` confirmation printed with the exact SQL before running — no exceptions, even if the LLM is confident.
- `CREATE INDEX CONCURRENTLY` must run outside any open transaction.

## Suggested File Layout (minimal)
```
/src
  main.ts / main.py     - the loop above, entrypoint
  db.ts / db.py          - connect, execute_readonly(), execute_concurrently()
  llm.ts / llm.py        - get_llm_provider(), thin wrapper over OpenAI/Claude tool-calling
  tools.ts / tools.py    - tool schemas + dispatch (run_query, create_index_concurrently)
```

## Deliverables
1. Working CLI matching the loop above.
2. `README.md`: setup, `.env.example` (`DATABASE_URL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LLM_PROVIDER`), and one example session.

## Example Session (for reference — replicate this)
```
$ dbagent --conn "postgres://user:pass@localhost/mydb" --llm claude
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

You: 
```

Please implement this fully, ask me clarifying questions only if truly ambiguous, and default to PostgreSQL + Node.js/TypeScript + Claude as the LLM provider unless I specify otherwise.