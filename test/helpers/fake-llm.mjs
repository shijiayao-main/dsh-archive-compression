// Scriptable fake `llm` service for tests (design §5.1/§5.5).
//
// Shapes mirror @deepseek-ai/dsh-llm 0.4.0-rc.1:
//   llm.resolveModelInfo(provider, model, signal) -> { reasoning: { efforts: [...] }, ... }
//   llm.prepareCall(config, signal) -> { config, stream(options) }
//   call.stream(options) -> AsyncIterable<StreamChunk>
// StreamChunk kinds: block-start / text-delta / block-end / usage / finish.
// FinishReason kinds: stop / tool-calls / max-tokens / aborted / error.

export const DEFAULT_DIGEST_JSON = {
  summary: "测试摘要：完成了归档压缩的测试夹具搭建。",
  facts: ["事实一", "事实二"],
  decisions: ["决策一"],
  files: ["src/policy.ts"],
  preferences: ["偏好一"],
  openItems: ["待办一"],
};

export function digestResponse(overrides = {}) {
  return { json: { ...DEFAULT_DIGEST_JSON, ...overrides } };
}

export function mapResponse(text = "- 要点一\n- 要点二") {
  return { text };
}

export function createFakeLlm(options = {}) {
  const calls = [];
  const streamOptions = [];
  let streamIndex = 0;
  const selection = options.selection === undefined
    ? { provider: "test", model: "fake" }
    : options.selection;
  const modelInfo = options.modelInfo === undefined
    ? { reasoning: { efforts: [{ id: "low", name: "low" }, { id: "high", name: "high" }] } }
    : options.modelInfo;
  const defaultResponse = options.defaultResponse ?? digestResponse();

  function resolveResponse(index, streamOpts) {
    const responses = options.responses;
    if (typeof responses === "function") {
      const value = responses(index, streamOpts);
      return value === undefined ? defaultResponse : value;
    }
    if (Array.isArray(responses) && responses.length > 0) {
      return responses[Math.min(index, responses.length - 1)];
    }
    return defaultResponse;
  }

  function toError(spec) {
    const error = new Error(spec.message ?? spec.code ?? "fake llm error");
    if (spec.code !== undefined) error.code = spec.code;
    if (spec.name !== undefined) error.name = spec.name;
    return error;
  }

  async function* scripted(resp, signal) {
    if (resp.prepareThrow) throw toError(resp.prepareThrow);
    if (resp.throwInStream) throw toError(resp.throwInStream);
    if (resp.delayMs) await new Promise((resolveDelay) => setTimeout(resolveDelay, resp.delayMs));
    if (resp.hang || resp.abortOnSignal) {
      await new Promise((resolveHang) => {
        if (signal?.aborted) {
          resolveHang();
          return;
        }
        const guard = setTimeout(resolveHang, options.abortWaitMs ?? 2500);
        signal?.addEventListener("abort", () => {
          clearTimeout(guard);
          resolveHang();
        }, { once: true });
      });
      yield { type: "finish", reason: { kind: "aborted", failure: { code: "ABORTED", message: "aborted" } } };
      return;
    }
    if (resp.chunks) {
      for (const chunk of resp.chunks) yield chunk;
      return;
    }
    const text = resp.text ?? (resp.json !== undefined ? JSON.stringify(resp.json) : undefined);
    if (text !== undefined) {
      yield { type: "block-start", index: 0, blockType: "text" };
      if (Array.isArray(resp.deltaText)) {
        for (const part of resp.deltaText) yield { type: "text-delta", index: 0, text: part };
      } else {
        yield { type: "text-delta", index: 0, text };
      }
      yield { type: "block-end", index: 0, block: { type: "text", text } };
    }
    if (resp.usage) yield { type: "usage", usage: resp.usage };
    yield { type: "finish", reason: resp.finish ?? { kind: "stop" } };
  }

  function dispatch(streamOpts) {
    calls.push({ kind: "stream", options: streamOpts });
    const index = streamIndex;
    streamIndex += 1;
    streamOptions.push(streamOpts);
    const resp = resolveResponse(index, streamOpts);
    return scripted(resp, streamOpts?.signal);
  }

  const llm = {
    async resolveModelInfo(provider, model, signal) {
      calls.push({ kind: "resolveModelInfo", provider, model, signalPresent: signal !== undefined });
      if (typeof options.resolveModelInfo === "function") {
        return await options.resolveModelInfo(provider, model, signal);
      }
      if (options.resolveModelInfoHang === true) {
        // Simulates a provider whose route resolution hangs until the caller's signal aborts (F-09).
        await new Promise((resolveWait) => {
          if (signal?.aborted) {
            resolveWait();
            return;
          }
          const guard = setTimeout(resolveWait, options.resolveModelInfoHangMs ?? 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(guard);
            resolveWait();
          }, { once: true });
        });
        const error = new Error(signal?.aborted ? "resolveModelInfo aborted" : "resolveModelInfo hang timeout");
        error.name = "AbortError";
        throw error;
      }
      if (options.resolveModelInfoThrow) {
        throw toError(typeof options.resolveModelInfoThrow === "object"
          ? options.resolveModelInfoThrow
          : { code: "UNKNOWN_MODEL", message: "unknown model" });
      }
      return modelInfo;
    },
    async prepareCall(config, signal) {
      calls.push({
        kind: "prepareCall",
        config,
        signalPresent: signal !== undefined,
        signalIsAbortSignal: typeof AbortSignal !== "undefined" && signal instanceof AbortSignal,
      });
      if (options.prepareThrow) throw toError(options.prepareThrow);
      if (signal?.aborted) {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      return {
        config: {
          provider: config?.provider,
          model: config?.model,
          ...(config?.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
          ...(config?.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
        },
        stream: (streamOpts) => dispatch(streamOpts),
      };
    },
    stream(streamOpts) {
      return dispatch(streamOpts);
    },
  };

  const fake = {
    llm,
    selection,
    modelInfo,
    calls,
    streamOptions,
    get streamCallCount() {
      return calls.filter((call) => call.kind === "stream").length;
    },
    get prepareCallCount() {
      return calls.filter((call) => call.kind === "prepareCall").length;
    },
    get promptTexts() {
      return streamOptions.map((opts) => {
        const messages = opts?.messages ?? [];
        return messages.map((message) => {
          const content = message?.content;
          if (typeof content === "string") return content;
          if (Array.isArray(content)) {
            return content.map((block) => (block?.type === "text" ? block.text : "")).join("");
          }
          return "";
        }).join("\n");
      });
    },
    get systems() {
      return streamOptions.map((opts) => opts?.system);
    },
    reset() {
      calls.length = 0;
      streamOptions.length = 0;
      streamIndex = 0;
    },
    lastOptions() {
      return streamOptions[streamOptions.length - 1];
    },
  };
  return fake;
}

/** Build a fake `agentDefaultModel` service. */
export function agentDefaultModelFor(selection) {
  return { currentSelection: () => selection };
}
