import Anthropic from "@anthropic-ai/sdk";
import { wrapAnthropic } from "langsmith/wrappers/anthropic";
import { wrapOpenAI } from "langsmith/wrappers/openai";
import OpenAI from "openai";
import { toClaudeTools, toOpenAITools } from "./tools.js";

export type LlmProvider = "openai" | "claude";

export type ToolCall = {
  id: string;
  name: string;
  args: { sql: string };
};

export type LlmResponse =
  | { type: "text"; text: string }
  | { type: "tool_calls"; toolCalls: ToolCall[]; rawAssistantMessage: unknown };

/** Provider-agnostic message used in the agent loop. */
export type AgentMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  | {
      role: "assistant_tool_calls";
      toolCalls: ToolCall[];
      /** Provider-specific raw assistant message for history replay */
      raw: unknown;
    }
  | {
      role: "tool_results";
      results: Array<{ toolCallId: string; content: string }>;
    };

export type LlmClient = {
  provider: LlmProvider;
  call: (messages: AgentMessage[]) => Promise<LlmResponse>;
};

const DEFAULT_OPENAI_MODEL = "gpt-4o";
const DEFAULT_CLAUDE_MODEL = "claude-sonnet-4-6";

export function getLlmProvider(
  provider: LlmProvider,
  options?: { model?: string },
): LlmClient {
  if (provider === "openai") {
    return createOpenAIClient(options?.model ?? DEFAULT_OPENAI_MODEL);
  }
  return createClaudeClient(options?.model ?? DEFAULT_CLAUDE_MODEL);
}

function createOpenAIClient(model: string): LlmClient {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set in the environment.");
  }
  const client = wrapOpenAI(new OpenAI({ apiKey }), {
    name: "openai_chat",
    metadata: { ls_provider: "openai", ls_model_name: model },
  });
  const tools = toOpenAITools();

  return {
    provider: "openai",
    async call(messages: AgentMessage[]): Promise<LlmResponse> {
      const openaiMessages = toOpenAIMessages(messages);
      const response = await client.chat.completions.create({
        model,
        messages: openaiMessages,
        tools,
      });

      const choice = response.choices[0];
      if (!choice) {
        return { type: "text", text: "(no response from model)" };
      }

      const msg = choice.message;
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        const toolCalls: ToolCall[] = msg.tool_calls
          .filter((tc) => tc.type === "function")
          .map((tc) => {
            let args: { sql: string } = { sql: "" };
            try {
              args = JSON.parse(tc.function.arguments) as { sql: string };
            } catch {
              args = { sql: "" };
            }
            return {
              id: tc.id,
              name: tc.function.name,
              args,
            };
          });
        return {
          type: "tool_calls",
          toolCalls,
          rawAssistantMessage: msg,
        };
      }

      return { type: "text", text: msg.content ?? "" };
    },
  };
}

function toOpenAIMessages(
  messages: AgentMessage[],
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: m.content });
    } else if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      out.push({ role: "assistant", content: m.content });
    } else if (m.role === "assistant_tool_calls") {
      const raw = m.raw as OpenAI.Chat.Completions.ChatCompletionMessage;
      out.push({
        role: "assistant",
        content: raw.content ?? null,
        tool_calls: raw.tool_calls,
      });
    } else if (m.role === "tool_results") {
      for (const r of m.results) {
        out.push({
          role: "tool",
          tool_call_id: r.toolCallId,
          content: r.content,
        });
      }
    }
  }

  return out;
}

function createClaudeClient(model: string): LlmClient {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not set in the environment.");
  }
  const client = wrapAnthropic(new Anthropic({ apiKey }), {
    name: "claude_chat",
    metadata: { ls_provider: "anthropic", ls_model_name: model },
  });
  const tools = toClaudeTools();

  return {
    provider: "claude",
    async call(messages: AgentMessage[]): Promise<LlmResponse> {
      const { system, claudeMessages } = toClaudeMessages(messages);

      const response = await client.messages.create({
        model,
        max_tokens: 4096,
        system,
        tools,
        messages: claudeMessages,
      });

      const toolUseBlocks = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      if (toolUseBlocks.length > 0) {
        const toolCalls: ToolCall[] = toolUseBlocks.map((b) => {
          const input = b.input as { sql?: string };
          return {
            id: b.id,
            name: b.name,
            args: { sql: input.sql ?? "" },
          };
        });
        return {
          type: "tool_calls",
          toolCalls,
          rawAssistantMessage: response.content,
        };
      }

      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");

      return { type: "text", text };
    },
  };
}

function toClaudeMessages(messages: AgentMessage[]): {
  system: string;
  claudeMessages: Anthropic.MessageParam[];
} {
  let system = "";
  const claudeMessages: Anthropic.MessageParam[] = [];

  for (const m of messages) {
    if (m.role === "system") {
      system = m.content;
    } else if (m.role === "user") {
      claudeMessages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      claudeMessages.push({ role: "assistant", content: m.content });
    } else if (m.role === "assistant_tool_calls") {
      claudeMessages.push({
        role: "assistant",
        content: m.raw as Anthropic.ContentBlock[],
      });
    } else if (m.role === "tool_results") {
      claudeMessages.push({
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.toolCallId,
          content: r.content,
        })),
      });
    }
  }

  return { system, claudeMessages };
}
