// AI 管线：默认模型路由、类型声明增强调用、finish 检查与错误映射（§5.1）。
import { BlockAssembler, createUserMessage } from "@deepseek-ai/dsh-llm";
import { AI_TIMEOUT_MS, MAP_MAX_TOKENS, type AiFailureCode, type AiUsage, type Digest, type Level, type LlmStatus, type ModelRef } from "./contracts.js";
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
  systemForCall,
} from "./digest.js";

export { systemForCall };

export class ArchiveModelError extends Error {
  readonly code: AiFailureCode;
  /** 失败前已经产生的调用用量（若上游有回报）。 */
  usage?: AiUsage;
  constructor(code: AiFailureCode, message: string) {
    super(message);
    this.name = "ArchiveModelError";
    this.code = code;
  }
}

function service(ctx: any, name: string): any {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return undefined;
  }
}

function validSelection(selection: any): selection is { provider: string; model: string } {
  return Boolean(selection)
    && typeof selection.provider === "string" && selection.provider.trim() !== ""
    && typeof selection.model === "string" && selection.model.trim() !== "";
}

export function llmStatus(ctx: any): LlmStatus {
  const llm = service(ctx, "llm");
  if (!llm) return { available: false, reason: "NO_LLM_SERVICE", routeResolved: false, callVerified: false };
  const defaultModel = service(ctx, "agentDefaultModel");
  let selection: any;
  try {
    selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : undefined;
  } catch {
    selection = undefined;
  }
  if (!validSelection(selection)) return { available: false, reason: "NO_MODEL_ROUTE", routeResolved: false, callVerified: false };
  return {
    available: true,
    provider: selection.provider,
    model: selection.model,
    routeResolved: false,
    callVerified: false,
  };
}

/** 路由探测结果缓存时长；状态页轮询不会每次都调用 resolveModelInfo。 */
export const LLM_STATUS_TTL_MS = 60_000;

interface LlmStatusCacheEntry {
  readonly selectionKey: string;
  readonly status: LlmStatus;
  readonly expiresAt: number;
}

interface LlmStatusInflightEntry {
  readonly selectionKey: string;
  readonly promise: Promise<LlmStatus>;
}

const llmStatusCache = new WeakMap<object, LlmStatusCacheEntry>();
const llmStatusInflight = new WeakMap<object, LlmStatusInflightEntry>();

function cacheTarget(ctx: any): object | null {
  return ctx !== null && typeof ctx === "object" ? ctx : null;
}

function selectionKeyOf(status: LlmStatus): string {
  return `${status.provider ?? ""}\u0000${status.model ?? ""}`;
}

async function runLlmProbe(ctx: any, timeoutMs: number): Promise<LlmStatus> {
  const base = llmStatus(ctx);
  try {
    const route = await resolveModelRoute(ctx, AbortSignal.timeout(timeoutMs));
    return {
      available: true,
      provider: route.provider,
      model: route.model,
      routeResolved: true,
      callVerified: false,
    };
  } catch (error) {
    const reason = error instanceof ArchiveModelError ? error.message : String((error as any)?.message ?? error);
    return {
      available: false,
      provider: base.provider,
      model: base.model,
      reason: "NO_MODEL_ROUTE",
      routeResolved: false,
      callVerified: false,
      routeError: reason,
    };
  }
}

/**
 * 验证默认模型路由能被适配器解析（不是仅检查字符串），但不会发起模型调用。
 * 结果只说明路由存在；凭证/额度/真实输出质量仍需在压缩时验证。
 * 同一 ctx 内缓存 60 秒，并合并并发探测；扫描/运行使用它避免重复等待 5 秒。
 */
export async function probeLlmStatus(ctx: any, timeoutMs = 5_000): Promise<LlmStatus> {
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
        expiresAt: Date.now() + LLM_STATUS_TTL_MS,
      });
    }
    return status;
  });
  if (target) {
    const entry = { selectionKey, promise };
    llmStatusInflight.set(target, entry);
    const clear = (): void => {
      if (llmStatusInflight.get(target) === entry) llmStatusInflight.delete(target);
    };
    void promise.then(clear, clear);
  }
  return promise;
}

/**
 * 状态页用的非阻塞读取：有缓存（即使已过期）立即返回并在后台刷新；
 * 没有缓存时立即返回配置态（available 仅表示已配置路由），后台再探测 routeResolved。
 * 绝不让 GET /status 等待 resolveModelInfo 的 5 秒超时。
 */
export function peekLlmStatus(ctx: any): LlmStatus {
  const base = llmStatus(ctx);
  if (!base.available) return base;
  const target = cacheTarget(ctx);
  const selectionKey = selectionKeyOf(base);
  if (target) {
    const cached = llmStatusCache.get(target);
    if (cached && cached.selectionKey === selectionKey) {
      if (Date.now() >= cached.expiresAt) void probeLlmStatus(ctx).catch(() => {});
      return cached.status;
    }
  }
  void probeLlmStatus(ctx).catch(() => {});
  return base;
}

export interface ModelRoute {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  /** 路由声明的上下文窗口；缺失或非法时不启用一次性摘要。 */
  readonly contextWindow?: number;
  readonly info: any;
  readonly llm: any;
}

export async function resolveModelRoute(ctx: any, signal?: AbortSignal): Promise<ModelRoute> {
  const llm = service(ctx, "llm");
  if (!llm) throw new ArchiveModelError("NO_LLM_SERVICE", "LLM 服务不可用");
  const defaultModel = service(ctx, "agentDefaultModel");
  let selection: any;
  try {
    selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : undefined;
  } catch {
    selection = undefined;
  }
  if (!validSelection(selection)) throw new ArchiveModelError("NO_MODEL_ROUTE", "未配置默认模型路由");
  let info: any;
  try {
    info = await llm.resolveModelInfo(selection.provider, selection.model, signal);
  } catch (error) {
    if (signal?.aborted || isAbortLike(error)) throw new ArchiveModelError("TIMEOUT", "模型路由解析超时");
    throw new ArchiveModelError("NO_MODEL_ROUTE", `无法解析模型路由：${errorMessage(error)}`);
  }
  if (signal?.aborted) throw new ArchiveModelError("TIMEOUT", "模型路由解析超时");
  const effortRaw = info?.reasoning?.efforts?.[0]?.id;
  const effort = typeof effortRaw === "string" && effortRaw.length > 0 ? effortRaw : undefined;
  const contextWindowRaw = info?.context?.contextWindow;
  const contextWindow = typeof contextWindowRaw === "number" && Number.isFinite(contextWindowRaw) && contextWindowRaw > 0
    ? contextWindowRaw
    : undefined;
  return {
    provider: selection.provider,
    model: selection.model,
    ...(effort ? { effort } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    info,
    llm,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isAbortLike(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

const AUTH_CODES = new Set(["MISSING_CREDENTIAL", "INVALID_CREDENTIAL", "AUTH", "HTTP_401", "HTTP_403", "ACCOUNT_TOKEN_INVALID", "ACCOUNT_SIGN_IN_REQUIRED"]);
const RATE_LIMIT_CODES = new Set(["RATE_LIMIT", "QUOTA", "ACCOUNT_QUOTA", "HTTP_429"]);
const NO_MODEL_ROUTE_CODES = new Set(["NO_ADAPTER", "UNKNOWN_MODEL", "UNSUPPORTED_REASONING_EFFORT", "MODEL_UNSUPPORTED"]);

export function mapFailureCode(code: string | undefined | null): AiFailureCode {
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

function mapThrown(error: unknown): ArchiveModelError {
  if (error instanceof ArchiveModelError) return error;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  const message = typeof candidate?.message === "string" ? candidate.message : String(error);
  if (candidate?.name === "AbortError" || candidate?.name === "TimeoutError") {
    return new ArchiveModelError("TIMEOUT", message || "模型调用超时");
  }
  if (typeof candidate?.code === "string") {
    return new ArchiveModelError(mapFailureCode(candidate.code), message);
  }
  return new ArchiveModelError("NETWORK", message || "模型调用失败");
}

export interface GenerateDigestParams {
  readonly level: Level;
  readonly projectTitle: string;
  readonly title: string;
  readonly activityAt: number;
  readonly digestInput?: string | null;
  readonly extractedText?: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GenerateDigestResult {
  readonly digest: Digest;
  readonly model: ModelRef;
  readonly inputHash: string;
  readonly aiCalls: number;
  readonly chunks: number;
  readonly usage: AiUsage | null;
}

export async function generateDigest(ctx: any, params: GenerateDigestParams): Promise<GenerateDigestResult> {
  const spec = levelSpec(params.level);
  if (!spec) throw new ArchiveModelError("INVALID_OUTPUT", `级别 L${params.level} 不需要 AI 摘要`);
  // 每次模型调用单独计时（路由解析、每个 map、reduce 不共用同一总超时）。
  const timeoutMs = params.timeoutMs ?? AI_TIMEOUT_MS;
  const newCallSignal = (): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  };
  const route = await resolveModelRoute(ctx, newCallSignal());
  const llm = route.llm;
  const usages: AiUsage[] = [];

  const callModel = async (callKind: "json" | "map", userText: string, maxTokens: number, stage: string): Promise<string> => {
    const signal = newCallSignal();
    let call: any;
    try {
      const config: any = { provider: route.provider, model: route.model, maxTokens };
      if (route.effort) config.reasoningEffort = route.effort;
      call = await llm.prepareCall(config, signal);
    } catch (error) {
      throw mapThrown(error);
    }
    const options: any = {
      ...call.config,
      provider: route.provider,
      model: route.model,
      system: systemForCall(callKind),
      messages: [createUserMessage({ content: [{ type: "text", text: userText }], source: { kind: "plugin:archive-compression" } })],
      purpose: "archive-compression",
      signal,
    };
    const assembler = new BlockAssembler();
    try {
      for await (const chunk of call.stream(options)) assembler.push(chunk);
    } catch (error) {
      throw mapThrown(error);
    } finally {
      // 失败/截断的调用也可能已经回报 usage，必须保留；否则会低估真实消耗。
      const callUsage = usageFromProvider(assembler.usage);
      if (callUsage) usages.push(callUsage);
    }
    const finish: any = assembler.finish;
    if (finish?.kind === "stop") {
      const text = assembler.blocks()
        .filter((block: any) => block?.type === "text")
        .map((block: any) => (typeof block.text === "string" ? block.text : ""))
        .join("")
        .trim();
      if (!text) throw new ArchiveModelError("EMPTY_RESPONSE", "模型返回空文本");
      return text;
    }
    if (finish?.kind === "max-tokens") {
      throw new ArchiveModelError("TRUNCATED", `模型输出达到 maxTokens 上限（${stage}，maxTokens=${maxTokens}）`);
    }
    if (finish?.kind === "aborted") {
      if (signal.aborted) throw new ArchiveModelError("TIMEOUT", "模型调用超时或被中止");
      throw new ArchiveModelError("ABORTED", "模型调用被中止");
    }
    if (finish?.kind === "error") {
      const failure = finish.failure ?? {};
      const code = mapFailureCode(failure.code);
      throw new ArchiveModelError(code, typeof failure.message === "string" && failure.message ? failure.message : `模型调用失败：${String(failure.code ?? "UNKNOWN")}`);
    }
    throw new ArchiveModelError("INVALID_OUTPUT", `模型返回了不支持的结束原因：${String(finish?.kind)}`);
  };

  const parse = (text: string): Digest => {
    try {
      return parseDigestOutput(text, params.level, params.title);
    } catch (error) {
      if (error instanceof DigestOutputError) throw new ArchiveModelError("INVALID_OUTPUT", error.message);
      throw error;
    }
  };

  try {
    const digestInput = typeof params.digestInput === "string" && params.digestInput.length > 0 ? params.digestInput : null;
    let chunks: string[];
    let inputHash: string;
    if (digestInput) {
      chunks = [digestInput];
      inputHash = sha256Hex(digestInput);
    } else {
      const extracted = typeof params.extractedText === "string" ? params.extractedText : "";
      chunks = splitIntoChunks(extracted);
      if (chunks.length === 0) throw new ArchiveModelError("INVALID_OUTPUT", "无可压缩内容");
      if (chunks.length > 1 && canUseSingleCall({
        extractedChars: Array.from(extracted).length,
        contextWindow: route.contextWindow,
        maxOutputTokens: spec.maxTokens,
      })) {
        // 上下文装得下时，把整段抽取文本一次性交给最终 JSON 调用：少 N 次串行 map，
        // 也避免某一段 map 被模型推理 token 顶到 maxTokens。装不下时退回原有 map-reduce。
        chunks = [extracted];
      }
      inputHash = sha256Hex(chunks.length === 1 ? extracted : chunks.join("\n---\n"));
    }
    let text: string;
    let aiCalls = 0;
    if (chunks.length === 1) {
      const userText = buildReduceInput({
        level: params.level,
        projectTitle: params.projectTitle,
        title: params.title,
        activityAt: params.activityAt,
        digestInput,
        chunk: chunks[0],
      });
      text = await callModel("json", userText, spec.maxTokens, "最终摘要");
      aiCalls = 1;
    } else {
      const summaries: string[] = [];
      for (let index = 0; index < chunks.length; index += 1) {
        const mapText = buildMapInput({
          level: params.level,
          projectTitle: params.projectTitle,
          title: params.title,
          activityAt: params.activityAt,
          chunk: chunks[index]!,
          index: index + 1,
          count: chunks.length,
        });
        summaries.push(await callModel("map", mapText, MAP_MAX_TOKENS, `map 第 ${index + 1}/${chunks.length} 段`));
        aiCalls += 1;
      }
      const reduceText = buildReduceInput({
        level: params.level,
        projectTitle: params.projectTitle,
        title: params.title,
        activityAt: params.activityAt,
        digestInput,
        mapSummaries: summaries.join("\n---\n"),
      });
      text = await callModel("json", reduceText, spec.maxTokens, "最终摘要");
      aiCalls += 1;
    }
    const digest = parse(text);
    return { digest, model: route.effort ? { provider: route.provider, model: route.model, effort: route.effort } : { provider: route.provider, model: route.model }, inputHash, aiCalls, chunks: chunks.length, usage: sumUsage(usages) };
  } catch (error) {
    const mapped = error instanceof ArchiveModelError
      ? error
      : error instanceof DigestOutputError
        ? new ArchiveModelError("INVALID_OUTPUT", error.message)
        : mapThrown(error);
    const usage = sumUsage(usages);
    if (usage && mapped.usage === undefined) mapped.usage = usage;
    throw mapped;
  }
}
