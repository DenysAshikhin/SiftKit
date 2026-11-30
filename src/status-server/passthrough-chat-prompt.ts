import { JsonObjectSchema, JsonValueSchema } from '../lib/json-types.ts';
import { z } from '../lib/zod.ts';

const ToolCallSchema = z.object({
  function: z.object({ name: z.string(), arguments: JsonValueSchema }).catchall(JsonValueSchema),
}).catchall(JsonValueSchema);

// Optional fields stay absent when the caller omitted them, so the engine sees the caller's message.
const ChatMessageSchema = z.object({
  role: z.string(),
  content: z.union([z.string(), z.array(JsonObjectSchema)]).nullish(),
  reasoning_content: z.string().nullish(),
  tool_calls: z.array(ToolCallSchema).nullish(),
}).catchall(JsonValueSchema);

/** The streaming fields the chat body schemas share; the usage opt-in rule reads exactly these. */
export const ChatStreamField = z.boolean().nullish();
export const ChatStreamOptionsField = z.object({ include_usage: z.boolean().nullish() }).loose().nullish();

/** An OpenAI chat body as the passthrough forwards it; unknown fields pass through untouched. */
export const PassthroughChatBodySchema = z.object({
  messages: z.array(ChatMessageSchema),
  tools: z.array(JsonObjectSchema).nullish(),
  stream: ChatStreamField,
  stream_options: ChatStreamOptionsField,
}).catchall(JsonValueSchema);
export type PassthroughChatBody = z.infer<typeof PassthroughChatBodySchema>;
