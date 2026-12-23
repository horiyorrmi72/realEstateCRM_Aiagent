import OpenAI from "openai";
import { z } from "zod";
import { env } from "../config/env";
import { serviceUnavailable } from "../lib/errors";

/**
 * The only place the app talks to an LLM provider. Callers describe the
 * output they need as a Zod schema and get back validated, typed data, so the
 * provider can be swapped without touching the feature modules.
 */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface StructuredRequest<S extends z.ZodType> {
  system: string;
  messages: ChatTurn[];
  schema: S;
  schemaName: string;
  temperature?: number;
  maxTokens?: number;
}

export interface StructuredResult<T> {
  data: T;
  model: string;
  latencyMs: number;
}

let client: OpenAI | undefined;
const getClient = () => {
  if (!env.OPENAI_API_KEY) throw serviceUnavailable("AI provider is not configured (OPENAI_API_KEY)");
  client ??= new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: 30_000, maxRetries: 2 });
  return client;
};

export const isLlmConfigured = () => Boolean(env.OPENAI_API_KEY);

export const completeStructured = async <S extends z.ZodType>(
  req: StructuredRequest<S>
): Promise<StructuredResult<z.infer<S>>> => {
  const started = Date.now();
  const response = await getClient().chat.completions.create({
    model: env.OPENAI_MODEL,
    temperature: req.temperature ?? 0.3,
    max_completion_tokens: req.maxTokens ?? 800,
    messages: [{ role: "system", content: req.system }, ...req.messages],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: req.schemaName,
        schema: z.toJSONSchema(req.schema, { target: "draft-7" }) as Record<string, unknown>,
        strict: false,
      },
    },
  });

  const content = response.choices[0]?.message?.content;
  if (!content) throw new Error("LLM returned an empty response");
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    throw new Error("LLM returned malformed JSON");
  }
  // Never trust the model's output shape: validate it like any external input.
  const data = req.schema.parse(json);
  return { data, model: response.model, latencyMs: Date.now() - started };
};
