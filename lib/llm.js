import { BlockAssembler, createUserMessage } from "@deepseek-ai/dsh-llm";
import { AI_TIMEOUT_MS, MAP_MAX_TOKENS } from "./contracts.js";
import { sumUsage, usageFromProvider } from "./usage.js";
import {
  DigestOutputError,
  buildMapInput,
  buildReduceInput,
  canUseSingleCall,
  levelSpec,
  parseDigestOutput,
  sha256Hex,
  splitIntoChunks,
  systemForCall
} from "./digest.js";
class ArchiveModelError extends Error {
  code;
  /** 失败前已经产生的调用用量（若上游有回报）。 */
  usage;
  constructor(code, message) {
    super(message);
    this.name = "ArchiveModelError";
    this.code = code;
  }
}
function service(ctx, name) {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return void 0;
  }
}
function validSelection(selection) {
  return Boolean(selection) && typeof selection.provider === "string" && selection.provider.trim() !== "" && typeof selection.model === "string" && selection.model.trim() !== "";
}
function llmStatus(ctx) {
  const llm = service(ctx, "llm");
  if (!llm) return { available: false, reason: "NO_LLM_SERVICE", routeResolved: false, callVerified: false };
  const defaultModel = service(ctx, "agentDefaultModel");
  let selection;
  try {
    selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : void 0;
  } catch {
    selection = void 0;
  }
  if (!validSelection(selection)) return { available: false, reason: "NO_MODEL_ROUTE", routeResolved: false, callVerified: false };
  return {
    available: true,
    provider: selection.provider,
    model: selection.model,
    routeResolved: false,
    callVerified: false
  };
}
const LLM_STATUS_TTL_MS = 6e4;
const llmStatusCache = /* @__PURE__ */ new WeakMap();
const llmStatusInflight = /* @__PURE__ */ new WeakMap();
function cacheTarget(ctx) {
  return ctx !== null && typeof ctx === "object" ? ctx : null;
}
function selectionKeyOf(status) {
  return `${status.provider ?? ""}\0${status.model ?? ""}`;
}
async function runLlmProbe(ctx, timeoutMs) {
  const base = llmStatus(ctx);
  try {
    const route = await resolveModelRoute(ctx, AbortSignal.timeout(timeoutMs));
    return {
      available: true,
      provider: route.provider,
      model: route.model,
      routeResolved: true,
      callVerified: false
    };
  } catch (error) {
    const reason = error instanceof ArchiveModelError ? error.message : String(error?.message ?? error);
    return {
      available: false,
      provider: base.provider,
      model: base.model,
      reason: "NO_MODEL_ROUTE",
      routeResolved: false,
      callVerified: false,
      routeError: reason
    };
  }
}
async function probeLlmStatus(ctx, timeoutMs = 5e3) {
  const base = llmStatus(ctx);
  if (!base.available) return base;
  const target = cacheTarget(ctx);
  const selectionKey = selectionKeyOf(base);
  if (target) {
    const cached = llmStatusCache.get(target);
    if (cached && cached.selectionKey === selectionKey && Date.now() < cached.expiresAt) return cached.status;
    const pending = llmStatusInflight.get(target);
    if (pending && pending.selectionKey === selectionKey) return pending.promise;
  }
  const promise = runLlmProbe(ctx, timeoutMs).then((status) => {
    if (target) {
      llmStatusCache.set(target, {
        selectionKey,
        status,
        expiresAt: Date.now() + LLM_STATUS_TTL_MS
      });
    }
    return status;
  });
  if (target) {
    const entry = { selectionKey, promise };
    llmStatusInflight.set(target, entry);
    const clear = () => {
      if (llmStatusInflight.get(target) === entry) llmStatusInflight.delete(target);
    };
    void promise.then(clear, clear);
  }
  return promise;
}
function peekLlmStatus(ctx) {
  const base = llmStatus(ctx);
  if (!base.available) return base;
  const target = cacheTarget(ctx);
  const selectionKey = selectionKeyOf(base);
  if (target) {
    const cached = llmStatusCache.get(target);
    if (cached && cached.selectionKey === selectionKey) {
      if (Date.now() >= cached.expiresAt) void probeLlmStatus(ctx).catch(() => {
      });
      return cached.status;
    }
  }
  void probeLlmStatus(ctx).catch(() => {
  });
  return base;
}
async function resolveModelRoute(ctx, signal) {
  const llm = service(ctx, "llm");
  if (!llm) throw new ArchiveModelError("NO_LLM_SERVICE", "LLM \u670D\u52A1\u4E0D\u53EF\u7528");
  const defaultModel = service(ctx, "agentDefaultModel");
  let selection;
  try {
    selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : void 0;
  } catch {
    selection = void 0;
  }
  if (!validSelection(selection)) throw new ArchiveModelError("NO_MODEL_ROUTE", "\u672A\u914D\u7F6E\u9ED8\u8BA4\u6A21\u578B\u8DEF\u7531");
  let info;
  try {
    info = await llm.resolveModelInfo(selection.provider, selection.model, signal);
  } catch (error) {
    if (signal?.aborted || isAbortLike(error)) throw new ArchiveModelError("TIMEOUT", "\u6A21\u578B\u8DEF\u7531\u89E3\u6790\u8D85\u65F6");
    throw new ArchiveModelError("NO_MODEL_ROUTE", `\u65E0\u6CD5\u89E3\u6790\u6A21\u578B\u8DEF\u7531\uFF1A${errorMessage(error)}`);
  }
  if (signal?.aborted) throw new ArchiveModelError("TIMEOUT", "\u6A21\u578B\u8DEF\u7531\u89E3\u6790\u8D85\u65F6");
  const effortRaw = info?.reasoning?.efforts?.[0]?.id;
  const effort = typeof effortRaw === "string" && effortRaw.length > 0 ? effortRaw : void 0;
  const contextWindowRaw = info?.context?.contextWindow;
  const contextWindow = typeof contextWindowRaw === "number" && Number.isFinite(contextWindowRaw) && contextWindowRaw > 0 ? contextWindowRaw : void 0;
  return {
    provider: selection.provider,
    model: selection.model,
    ...effort ? { effort } : {},
    ...contextWindow !== void 0 ? { contextWindow } : {},
    info,
    llm
  };
}
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}
function isAbortLike(error) {
  const name = error?.name;
  return name === "AbortError" || name === "TimeoutError";
}
const AUTH_CODES = /* @__PURE__ */ new Set(["MISSING_CREDENTIAL", "INVALID_CREDENTIAL", "AUTH", "HTTP_401", "HTTP_403", "ACCOUNT_TOKEN_INVALID", "ACCOUNT_SIGN_IN_REQUIRED"]);
const RATE_LIMIT_CODES = /* @__PURE__ */ new Set(["RATE_LIMIT", "QUOTA", "ACCOUNT_QUOTA", "HTTP_429"]);
const NO_MODEL_ROUTE_CODES = /* @__PURE__ */ new Set(["NO_ADAPTER", "UNKNOWN_MODEL", "UNSUPPORTED_REASONING_EFFORT", "MODEL_UNSUPPORTED"]);
function mapFailureCode(code) {
  const value = typeof code === "string" ? code : "";
  if (AUTH_CODES.has(value)) return "AUTH";
  if (RATE_LIMIT_CODES.has(value)) return "RATE_LIMIT";
  if (value === "TIMEOUT") return "TIMEOUT";
  if (value === "CONTEXT_WINDOW_EXCEEDED") return "CONTEXT_LIMIT";
  if (NO_MODEL_ROUTE_CODES.has(value)) return "NO_MODEL_ROUTE";
  if (value === "EMPTY_RESPONSE") return "EMPTY_RESPONSE";
  if (value === "ABORTED") return "ABORTED";
  return "NETWORK";
}
function mapThrown(error) {
  if (error instanceof ArchiveModelError) return error;
  const candidate = error;
  const message = typeof candidate?.message === "string" ? candidate.message : String(error);
  if (candidate?.name === "AbortError" || candidate?.name === "TimeoutError") {
    return new ArchiveModelError("TIMEOUT", message || "\u6A21\u578B\u8C03\u7528\u8D85\u65F6");
  }
  if (typeof candidate?.code === "string") {
    return new ArchiveModelError(mapFailureCode(candidate.code), message);
  }
  return new ArchiveModelError("NETWORK", message || "\u6A21\u578B\u8C03\u7528\u5931\u8D25");
}
async function generateDigest(ctx, params) {
  const spec = levelSpec(params.level);
  if (!spec) throw new ArchiveModelError("INVALID_OUTPUT", `\u7EA7\u522B L${params.level} \u4E0D\u9700\u8981 AI \u6458\u8981`);
  const timeoutMs = params.timeoutMs ?? AI_TIMEOUT_MS;
  const newCallSignal = () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  };
  const route = await resolveModelRoute(ctx, newCallSignal());
  const llm = route.llm;
  const usages = [];
  const callModel = async (callKind, userText, maxTokens, stage) => {
    const signal = newCallSignal();
    let call;
    try {
      const config = { provider: route.provider, model: route.model, maxTokens };
      if (route.effort) config.reasoningEffort = route.effort;
      call = await llm.prepareCall(config, signal);
    } catch (error) {
      throw mapThrown(error);
    }
    const options = {
      ...call.config,
      provider: route.provider,
      model: route.model,
      system: systemForCall(callKind),
      messages: [createUserMessage({ content: [{ type: "text", text: userText }], source: { kind: "plugin:archive-compression" } })],
      purpose: "archive-compression",
      signal
    };
    const assembler = new BlockAssembler();
    try {
      for await (const chunk of call.stream(options)) assembler.push(chunk);
    } catch (error) {
      throw mapThrown(error);
    } finally {
      const callUsage = usageFromProvider(assembler.usage);
      if (callUsage) usages.push(callUsage);
    }
    const finish = assembler.finish;
    if (finish?.kind === "stop") {
      const text = assembler.blocks().filter((block) => block?.type === "text").map((block) => typeof block.text === "string" ? block.text : "").join("").trim();
      if (!text) throw new ArchiveModelError("EMPTY_RESPONSE", "\u6A21\u578B\u8FD4\u56DE\u7A7A\u6587\u672C");
      return text;
    }
    if (finish?.kind === "max-tokens") {
      throw new ArchiveModelError("TRUNCATED", `\u6A21\u578B\u8F93\u51FA\u8FBE\u5230 maxTokens \u4E0A\u9650\uFF08${stage}\uFF0CmaxTokens=${maxTokens}\uFF09`);
    }
    if (finish?.kind === "aborted") {
      if (signal.aborted) throw new ArchiveModelError("TIMEOUT", "\u6A21\u578B\u8C03\u7528\u8D85\u65F6\u6216\u88AB\u4E2D\u6B62");
      throw new ArchiveModelError("ABORTED", "\u6A21\u578B\u8C03\u7528\u88AB\u4E2D\u6B62");
    }
    if (finish?.kind === "error") {
      const failure = finish.failure ?? {};
      const code = mapFailureCode(failure.code);
      throw new ArchiveModelError(code, typeof failure.message === "string" && failure.message ? failure.message : `\u6A21\u578B\u8C03\u7528\u5931\u8D25\uFF1A${String(failure.code ?? "UNKNOWN")}`);
    }
    throw new ArchiveModelError("INVALID_OUTPUT", `\u6A21\u578B\u8FD4\u56DE\u4E86\u4E0D\u652F\u6301\u7684\u7ED3\u675F\u539F\u56E0\uFF1A${String(finish?.kind)}`);
  };
  const parse = (text) => {
    try {
      return parseDigestOutput(text, params.level, params.title);
    } catch (error) {
      if (error instanceof DigestOutputError) throw new ArchiveModelError("INVALID_OUTPUT", error.message);
      throw error;
    }
  };
  try {
    const digestInput = typeof params.digestInput === "string" && params.digestInput.length > 0 ? params.digestInput : null;
    let chunks;
    let inputHash;
    if (digestInput) {
      chunks = [digestInput];
      inputHash = sha256Hex(digestInput);
    } else {
      const extracted = typeof params.extractedText === "string" ? params.extractedText : "";
      chunks = splitIntoChunks(extracted);
      if (chunks.length === 0) throw new ArchiveModelError("INVALID_OUTPUT", "\u65E0\u53EF\u538B\u7F29\u5185\u5BB9");
      if (chunks.length > 1 && canUseSingleCall({
        extractedChars: Array.from(extracted).length,
        contextWindow: route.contextWindow,
        maxOutputTokens: spec.maxTokens
      })) {
        chunks = [extracted];
      }
      inputHash = sha256Hex(chunks.length === 1 ? extracted : chunks.join("\n---\n"));
    }
    let text;
    let aiCalls = 0;
    if (chunks.length === 1) {
      const userText = buildReduceInput({
        level: params.level,
        projectTitle: params.projectTitle,
        title: params.title,
        activityAt: params.activityAt,
        digestInput,
        chunk: chunks[0]
      });
      text = await callModel("json", userText, spec.maxTokens, "\u6700\u7EC8\u6458\u8981");
      aiCalls = 1;
    } else {
      const summaries = [];
      for (let index = 0; index < chunks.length; index += 1) {
        const mapText = buildMapInput({
          level: params.level,
          projectTitle: params.projectTitle,
          title: params.title,
          activityAt: params.activityAt,
          chunk: chunks[index],
          index: index + 1,
          count: chunks.length
        });
        summaries.push(await callModel("map", mapText, MAP_MAX_TOKENS, `map \u7B2C ${index + 1}/${chunks.length} \u6BB5`));
        aiCalls += 1;
      }
      const reduceText = buildReduceInput({
        level: params.level,
        projectTitle: params.projectTitle,
        title: params.title,
        activityAt: params.activityAt,
        digestInput,
        mapSummaries: summaries.join("\n---\n")
      });
      text = await callModel("json", reduceText, spec.maxTokens, "\u6700\u7EC8\u6458\u8981");
      aiCalls += 1;
    }
    const digest = parse(text);
    return { digest, model: route.effort ? { provider: route.provider, model: route.model, effort: route.effort } : { provider: route.provider, model: route.model }, inputHash, aiCalls, chunks: chunks.length, usage: sumUsage(usages) };
  } catch (error) {
    const mapped = error instanceof ArchiveModelError ? error : error instanceof DigestOutputError ? new ArchiveModelError("INVALID_OUTPUT", error.message) : mapThrown(error);
    const usage = sumUsage(usages);
    if (usage && mapped.usage === void 0) mapped.usage = usage;
    throw mapped;
  }
}
export {
  ArchiveModelError,
  LLM_STATUS_TTL_MS,
  generateDigest,
  llmStatus,
  mapFailureCode,
  peekLlmStatus,
  probeLlmStatus,
  resolveModelRoute,
  systemForCall
};
