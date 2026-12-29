// test/types/contracts.ts — compile-time contract assertions (compiled by
// `pnpm typecheck` via tsconfig include test/types/**/*.ts; NOT matched by the
// `test/*.test.mjs` glob). Verifies the src/contracts.ts LLM type augmentations:
//   - LlmRequestPurposeMap has "archive-compression"
//   - MessageSourceMap has "plugin:archive-compression"
//   - GenerateOptions["purpose"] accepts the literal and rejects undeclared keys
//   - createUserMessage source accepts { kind: "plugin:archive-compression" }
//   - undeclared purpose / source kind are rejected (negative assertions)
import type { GenerateOptions } from "@deepseek-ai/dsh-llm/types";
import type { LlmRequestPurposeMap, MessageSourceMap } from "@deepseek-ai/dsh-llm/types";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

// Positive: declared purpose key.
export const purposeLiteral: GenerateOptions["purpose"] = "archive-compression";
export const purposeInMap: keyof LlmRequestPurposeMap = "archive-compression";
export const purposeMapValue: LlmRequestPurposeMap["archive-compression"] = true;

// Positive: declared message source kind.
export const sourceInMap: keyof MessageSourceMap = "plugin:archive-compression";
export const sourceMapValue: MessageSourceMap["plugin:archive-compression"] = {
  kind: "plugin:archive-compression",
};

// Positive: createUserMessage accepts the plugin-owned source kind with text content.
export const pluginUserMessage = createUserMessage({
  content: [{ type: "text", text: "x" }],
  source: { kind: "plugin:archive-compression" },
});

// The exact call shape the host uses: purpose + plugin source together.
export const generateOptions: GenerateOptions = {
  provider: "test",
  model: "fake",
  purpose: "archive-compression",
  messages: [pluginUserMessage],
  system: "system prompt",
  maxTokens: 100,
  // ReasoningEffortId is a branded string supplied by the adapter's model info.
  reasoningEffort: "low" as unknown as GenerateOptions["reasoningEffort"],
};

// Negative: an undeclared purpose literal is rejected by GenerateOptions["purpose"].
// @ts-expect-error undeclared LLM request purpose must not typecheck
export const badPurpose: GenerateOptions["purpose"] = "not-a-declared-purpose";

// Negative: an undeclared message source kind is rejected by createUserMessage.
export const badUserMessage = createUserMessage({
  content: [{ type: "text", text: "x" }],
  // @ts-expect-error undeclared message source kind must not typecheck
  source: { kind: "not-a-declared-source" },
});

// The augmented purpose is assignable back to a plain string key of the map.
export const purposeString: string = purposeLiteral;
export const sourceKind: string = sourceMapValue.kind;
void badPurpose;
void badUserMessage;
void purposeString;
void sourceKind;
