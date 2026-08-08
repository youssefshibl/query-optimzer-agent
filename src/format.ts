/** Terminal formatting helpers for query results and agent answers. */

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";

export function color(enabled: boolean) {
  if (!enabled) {
    return {
      bold: (s: string) => s,
      dim: (s: string) => s,
      cyan: (s: string) => s,
      green: (s: string) => s,
      yellow: (s: string) => s,
      magenta: (s: string) => s,
    };
  }
  return {
    bold: (s: string) => `${BOLD}${s}${RESET}`,
    dim: (s: string) => `${DIM}${s}${RESET}`,
    cyan: (s: string) => `${CYAN}${s}${RESET}`,
    green: (s: string) => `${GREEN}${s}${RESET}`,
    yellow: (s: string) => `${YELLOW}${s}${RESET}`,
    magenta: (s: string) => `${MAGENTA}${s}${RESET}`,
  };
}

const c = color(process.stdout.isTTY ?? false);

export function isExplainSql(sql: string): boolean {
  return /^\s*EXPLAIN\b/i.test(sql);
}

type QueryPayload = {
  rowCount: number;
  fields: string[];
  rows: Record<string, unknown>[];
};

function tryParsePayload(text: string): QueryPayload | null {
  try {
    const parsed = JSON.parse(text) as QueryPayload;
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray(parsed.fields) &&
      Array.isArray(parsed.rows)
    ) {
      return parsed;
    }
  } catch {
    // not JSON
  }
  return null;
}

function cellValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function terminalWidth(): number {
  return Math.max(40, process.stdout.columns ?? 80);
}

function wrapText(text: string, width: number): string[] {
  if (width < 8) return [text];
  const lines: string[] = [];
  let remaining = text;
  while (remaining.length > width) {
    let breakAt = remaining.lastIndexOf(" ", width);
    if (breakAt < width * 0.4) breakAt = width;
    lines.push(remaining.slice(0, breakAt));
    remaining = remaining.slice(breakAt).replace(/^\s+/, "");
  }
  if (remaining.length > 0 || lines.length === 0) lines.push(remaining);
  return lines;
}

/** Vertical key/value cards — best for wide rows (SELECT *). */
export function formatVerticalRows(
  fields: string[],
  rows: Record<string, unknown>[],
): string {
  const term = terminalWidth();
  const labelWidth = Math.min(28, Math.max(...fields.map((f) => f.length), 4));
  const valueWidth = Math.max(20, term - labelWidth - 6);
  const out: string[] = [];

  rows.forEach((row, idx) => {
    if (rows.length > 1) {
      out.push(c.bold(c.magenta(`── row ${idx + 1} ──`)));
    } else {
      out.push(c.dim("─".repeat(Math.min(term, 56))));
    }

    for (const field of fields) {
      const raw = cellValue(row[field]);
      const label = c.cyan(field.padEnd(labelWidth));
      const wrapped = wrapText(raw, valueWidth);
      out.push(`  ${label}  ${wrapped[0]}`);
      for (let i = 1; i < wrapped.length; i++) {
        out.push(`  ${" ".repeat(labelWidth)}  ${c.dim(wrapped[i])}`);
      }
    }

    if (idx < rows.length - 1) out.push("");
  });

  out.push(c.dim("─".repeat(Math.min(term, 56))));
  return out.join("\n");
}

/** Compact horizontal table — best for few narrow columns. */
export function formatAsciiTable(
  fields: string[],
  rows: Record<string, unknown>[],
): string {
  if (fields.length === 0) return "(no columns)";

  const term = terminalWidth();
  const maxCell = Math.min(40, Math.max(12, Math.floor(term / fields.length) - 3));

  const cols = fields.map((f) => {
    const values = rows.map((r) => cellValue(r[f]));
    const width = Math.min(
      maxCell,
      Math.max(f.length, ...values.map((v) => v.length), 1),
    );
    return { name: f, width, values };
  });

  const sep = "+" + cols.map((col) => "-".repeat(col.width + 2)).join("+") + "+";
  const header =
    "|" +
    cols
      .map((col) => ` ${c.bold(col.name.padEnd(col.width).slice(0, col.width))} `)
      .join("|") +
    "|";

  const body = rows.map((_, i) => {
    return (
      "|" +
      cols
        .map((col) => {
          const raw = col.values[i] ?? "";
          const clipped =
            raw.length > col.width ? raw.slice(0, col.width - 1) + "…" : raw;
          return ` ${clipped.padEnd(col.width)} `;
        })
        .join("|") +
      "|"
    );
  });

  return [sep, header, sep, ...body, sep].join("\n");
}

/**
 * Pick a readable layout:
 * - many columns / wide table → vertical cards
 * - few columns → horizontal table
 */
export function formatQueryRows(
  fields: string[],
  rows: Record<string, unknown>[],
): string {
  if (fields.length === 0) return "(no columns)";
  if (rows.length === 0) return c.dim("(0 rows)");

  const term = terminalWidth();
  // Rough width if we used a horizontal table
  const approxTableWidth = fields.reduce((sum, f) => {
    const maxVal = Math.max(
      f.length,
      ...rows.map((r) => Math.min(40, cellValue(r[f]).length)),
    );
    return sum + Math.min(40, maxVal) + 3;
  }, 1);

  const useVertical =
    fields.length >= 6 ||
    approxTableWidth > term ||
    (rows.length <= 3 && fields.length >= 4);

  if (useVertical) {
    return formatVerticalRows(fields, rows);
  }
  return formatAsciiTable(fields, rows);
}

/** Detect EXPLAIN QUERY PLAN column and format as a clean plan tree. */
export function formatExplainPlan(rows: Record<string, unknown>[]): string | null {
  if (rows.length === 0) return null;

  const keys = Object.keys(rows[0] ?? {});
  const planKey = keys.find(
    (k) => k.toLowerCase() === "query plan" || k.toLowerCase() === "queryplan",
  );
  if (!planKey) return null;

  const lines = rows.map((r) => String(r[planKey] ?? ""));
  return formatExplainLines(lines);
}

/**
 * Pretty-print a tool result string for the CLI.
 * Returns both a user-facing display and keeps the original for the LLM.
 */
export function formatToolResultForDisplay(
  _toolName: string,
  _sql: string,
  resultText: string,
): string {
  // Plain EXPLAIN plan text from db.executeReadonly
  if (/^QUERY PLAN\n/i.test(resultText)) {
    const lines = resultText.replace(/^QUERY PLAN\n/i, "").split("\n");
    return formatExplainLines(lines);
  }

  const payload = tryParsePayload(resultText);

  if (payload) {
    const explain = formatExplainPlan(payload.rows);
    if (explain) {
      return explain;
    }
    if (payload.rows.length === 0) {
      return c.dim(`(0 rows)`);
    }
    const table = formatQueryRows(payload.fields, payload.rows);
    const footer = c.dim(
      `(${payload.rowCount} row${payload.rowCount === 1 ? "" : "s"})`,
    );
    return `${table}\n${footer}`;
  }

  // Non-JSON (errors, index success, etc.)
  if (/^Error/i.test(resultText)) {
    return c.yellow(resultText);
  }
  if (/^Success/i.test(resultText)) {
    return c.green(resultText);
  }
  return resultText;
}

function formatExplainLines(lines: string[]): string {
  const header = c.cyan(c.bold("QUERY PLAN"));
  const maxLen = Math.min(
    72,
    Math.max(40, ...lines.map((l) => l.length), 40),
  );
  const border = c.dim("─".repeat(maxLen));

  const formatted = lines.map((line) => {
    let out = line;
    out = out.replace(
      /\b(Seq Scan|Index Scan|Index Only Scan|Bitmap Heap Scan|Bitmap Index Scan|Nested Loop|Hash Join|Merge Join|HashAggregate|GroupAggregate|Sort|Limit|Gather|Gather Merge|Parallel|Materialize|CTE Scan|Subquery Scan|Append|Unique|WindowAgg)\b/g,
      (m) => c.yellow(m),
    );
    out = out.replace(
      /\b(cost|rows|width|actual time|loops|Buffers|Planning Time|Execution Time)=?/g,
      (m) => c.dim(m),
    );
    return out;
  });

  return `${header}\n${border}\n${formatted.join("\n")}\n${border}`;
}

/** Render light markdown from the agent for the terminal. */
export function formatAgentAnswer(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      out.push(c.dim(inFence ? "┌── sql" : "└──────"));
      continue;
    }

    if (inFence) {
      out.push(c.cyan("│ ") + line);
      continue;
    }

    // Headings
    if (/^#{1,3}\s+/.test(line)) {
      out.push(c.bold(c.magenta(line.replace(/^#{1,3}\s+/, ""))));
      continue;
    }

    // Bullet lists
    let rendered = line.replace(/^(\s*)[-*]\s+/, (_, sp: string) => `${sp}${c.cyan("•")} `);

    // Numbered lists stay as-is but bold the number
    rendered = rendered.replace(/^(\s*)(\d+)\.\s+/, (_, sp: string, n: string) =>
      `${sp}${c.bold(n + ".")} `,
    );

    // Inline code
    rendered = rendered.replace(/`([^`]+)`/g, (_, code: string) => c.cyan(code));

    // Bold **text**
    rendered = rendered.replace(/\*\*([^*]+)\*\*/g, (_, t: string) => c.bold(t));

    // Italic *text* (simple)
    rendered = rendered.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_, t: string) => t);

    out.push(rendered);
  }

  return out.join("\n");
}

export function printToolCall(name: string, sql: string): void {
  console.log("");
  console.log(c.dim("─".repeat(60)));
  console.log(c.bold(c.magenta(`▸ ${name}`)));
  console.log(c.dim("SQL:"));
  for (const line of sql.trim().split("\n")) {
    console.log(c.cyan("  " + line));
  }
  console.log(c.dim("─".repeat(60)));
}

export function printToolResult(display: string): void {
  console.log(display);
  console.log("");
}

export function printAgentAnswer(text: string): void {
  console.log("");
  console.log(c.bold(c.green("Agent")));
  console.log(c.dim("─".repeat(40)));
  console.log(formatAgentAnswer(text));
  console.log("");
}

export function printThinking(step: number): void {
  const where =
    step === 0
      ? "deciding first step"
      : "reviewing results, choosing next step";
  console.log("");
  console.log(
    c.dim("⏳ ") +
      c.bold(c.yellow("THINKING")) +
      c.dim(`  ·  after ${step} tool step${step === 1 ? "" : "s"}  ·  ${where}...`),
  );
}

export function printStage(
  label: string,
  detail: string,
  step: number,
): void {
  console.log("");
  console.log(
    c.bold(c.cyan(`📍 STAGE: ${label}`)) + c.dim(`  ·  step ${step}`),
  );
  console.log(c.dim(`   ${detail}`));
}

/** One-line progress for quiet mode (no full SQL / tables). */
export function printQuietStep(
  step: number,
  label: string,
  sql: string,
  resultText: string,
): void {
  const sqlOne = sql.trim().replace(/\s+/g, " ");
  const shortSql =
    sqlOne.length > 64 ? sqlOne.slice(0, 63) + "…" : sqlOne;
  const summary = summarizeResult(resultText);
  console.log(
    c.dim(`  · step ${step}`) +
      `  ${c.cyan(label)}` +
      c.dim(`  ${shortSql}`) +
      `  →  ${summary}`,
  );
}

function summarizeResult(resultText: string): string {
  if (/^Error/i.test(resultText)) {
    const msg = resultText.replace(/^Error[^:]*:\s*/i, "").split("\n")[0] ?? "";
    return c.yellow(msg.slice(0, 80));
  }
  if (/^Success/i.test(resultText)) {
    return c.green("ok");
  }
  if (/^QUERY PLAN\n/i.test(resultText)) {
    const exec = resultText.match(/Execution Time:\s*([^\n]+)/i);
    const plan = resultText
      .split("\n")
      .find((l) => /Scan|Join|Aggregate|Sort|Limit/i.test(l));
    const bits = [
      plan ? plan.trim().slice(0, 50) : "plan",
      exec ? `time ${exec[1].trim()}` : null,
    ].filter(Boolean);
    return c.dim(bits.join(" · "));
  }
  try {
    const parsed = JSON.parse(resultText) as {
      rowCount?: number;
      rows?: Record<string, unknown>[];
    };
    const n = parsed.rowCount ?? parsed.rows?.length ?? 0;
    if (parsed.rows && parsed.rows.length === 1) {
      const row = parsed.rows[0]!;
      const keys = Object.keys(row);
      if (keys.length === 1) {
        const k = keys[0]!;
        return c.green(`${k}=${String(row[k])}`);
      }
      if (keys.length <= 3) {
        return c.green(
          keys.map((k) => `${k}=${String(row[k])}`).join(", "),
        );
      }
    }
    return c.dim(`${n} row${n === 1 ? "" : "s"}`);
  } catch {
    const line = resultText.split("\n")[0] ?? "";
    return c.dim(line.slice(0, 80));
  }
}

export function printLoopDone(): void {
  console.log(c.dim("✓ done — answer"));
}

/** Clear confirmation prompt before CREATE INDEX CONCURRENTLY. */
export function printIndexConfirmPrompt(sql: string): void {
  console.log("");
  console.log(c.bold(c.yellow("⚠  INDEX CONFIRMATION REQUIRED")));
  console.log(c.dim("─".repeat(60)));
  console.log(c.dim("The agent wants to create this index:"));
  console.log("");
  for (const line of sql.trim().split("\n")) {
    console.log(c.cyan("  " + line));
  }
  console.log("");
  console.log(c.dim("Nothing will be written until you confirm."));
  console.log(c.dim("─".repeat(60)));
}
