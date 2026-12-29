// test/llm.test.mjs — fake adapter call shape (system/messages/purpose/maxTokens/
// reasoningEffort/signal/no sessionId), call counts (single <=12k vs map-reduce),
// finish branches, failure-code mapping, timeout, no service / no route, no cross-project prompt.
import test from "node:test";
import assert from "node:assert/strict";
import {
  llmStatus, peekLlmStatus, probeLlmStatus, resolveModelRoute, generateDigest, mapFailureCode, systemForCall, ArchiveModelError,
} from "../src/llm.ts";
import {
  JSON_SYSTEM, MAP_SYSTEM, LEVEL_SPECS, MAP_MAX_TOKENS, buildReduceInput, canonicalDigestJson,
  parseDigestOutput, sha256Hex, splitIntoChunks,
} from "../src/digest.ts";
import { createFakeLlm, digestResponse, mapResponse } from "./helpers/fake-llm.mjs";

const ACTIVITY_AT = Date.parse("2026-11-20T10:10:23.608Z");
const SELECTION = { provider: "test", model: "fake" };

function ctxFor(options = {}) {
  // Distinguish "selection omitted" (use SELECTION) from an explicit undefined/null.
  const selection = Object.prototype.hasOwnProperty.call(options, "selection") ? options.selection : SELECTION;
  const services = { agentDefaultModel: { currentSelection: () => selection } };
  if (options.llm) services.llm = options.llm;
  return { get(name) { return services[name]; } };
}

function makeFake(options = {}) {
  const selection = options.selection === undefined ? SELECTION : options.selection;
  return createFakeLlm({ ...options, selection });
}

const params = (overrides = {}) => ({
  level: 3, projectTitle: "example-project", title: "归档任务", activityAt: ACTIVITY_AT,
  extractedText: "#0 user/message hello", ...overrides,
});

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ArchiveModelError, `expected ArchiveModelError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("systemForCall: json -> JSON_SYSTEM, map -> MAP_SYSTEM (no JSON rule in map system)", () => {
  assert.equal(systemForCall("json"), JSON_SYSTEM);
  assert.equal(systemForCall("map"), MAP_SYSTEM);
  assert.ok(!systemForCall("map").includes("只输出一个 JSON 对象"));
});

test("llmStatus: available route, missing llm, missing selection, empty/non-string provider or model", () => {
  const fake = makeFake();
  assert.deepEqual(llmStatus(ctxFor({ llm: fake.llm })), { available: true, provider: "test", model: "fake", routeResolved: false, callVerified: false });
  assert.deepEqual(llmStatus({ get: () => undefined }), { available: false, reason: "NO_LLM_SERVICE", routeResolved: false, callVerified: false });
  assert.deepEqual(llmStatus(ctxFor({ llm: fake.llm, selection: undefined })), { available: false, reason: "NO_MODEL_ROUTE", routeResolved: false, callVerified: false });
  assert.deepEqual(llmStatus({ get: (name) => (name === "llm" ? fake.llm : undefined) }), { available: false, reason: "NO_MODEL_ROUTE", routeResolved: false, callVerified: false });
  for (const selection of [
    { provider: "", model: "fake" },
    { provider: "test", model: "   " },
    { provider: "   ", model: "fake" },
    { provider: 42, model: "fake" },
    { provider: "test", model: 7 },
    { provider: "test" },
    null,
  ]) {
    assert.deepEqual(
      llmStatus(ctxFor({ llm: fake.llm, selection })),
      { available: false, reason: "NO_MODEL_ROUTE", routeResolved: false, callVerified: false },
      `selection=${JSON.stringify(selection)}`,
    );
  }
});

test("resolveModelRoute: lowest effort id from info.reasoning.efforts[0]; missing reasoning omits effort", async () => {
  const fake = makeFake();
  const route = await resolveModelRoute(ctxFor({ llm: fake.llm }));
  assert.equal(route.provider, "test");
  assert.equal(route.model, "fake");
  assert.equal(route.effort, "low");
  assert.equal(route.contextWindow, undefined);
  const fakeContext = makeFake({ modelInfo: { reasoning: { efforts: [{ id: "off", name: "Off" }] }, context: { contextWindow: 500_000 } } });
  const routeContext = await resolveModelRoute(ctxFor({ llm: fakeContext.llm }));
  assert.equal(routeContext.contextWindow, 500_000);
  const fakeNoReasoning = makeFake({ modelInfo: {} });
  const route2 = await resolveModelRoute(ctxFor({ llm: fakeNoReasoning.llm }));
  assert.equal(route2.effort, undefined);
  assert.equal(route2.contextWindow, undefined);
  await expectCode(resolveModelRoute({ get: () => undefined }), "NO_LLM_SERVICE");
  await expectCode(resolveModelRoute(ctxFor({ llm: fake.llm, selection: null })), "NO_MODEL_ROUTE");
  const fakeThrow = makeFake({ resolveModelInfoThrow: { code: "UNKNOWN_MODEL", message: "unknown" } });
  await expectCode(resolveModelRoute(ctxFor({ llm: fakeThrow.llm })), "NO_MODEL_ROUTE");
});

test("generateDigest single small input: exactly 1 call with frozen call shape", async () => {
  const fake = makeFake();
  const result = await generateDigest(ctxFor({ llm: fake.llm }), params());
  assert.equal(result.aiCalls, 1);
  assert.equal(result.chunks, 1);
  assert.equal(fake.streamCallCount, 1);
  assert.equal(fake.prepareCallCount, 1);
  assert.equal(result.model.provider, "test");
  assert.equal(result.model.model, "fake");
  assert.equal(result.model.effort, "low");
  assert.equal(result.inputHash, sha256Hex("#0 user/message hello"));
  assert.deepEqual(result.digest, parseDigestOutput(JSON.stringify(digestResponse().json), 3, "归档任务"));
  assert.equal(result.digest.title, "归档任务");
  assert.equal(result.usage, null, "providers that omit usage keep usage null instead of inventing zeroes");

  const callOptions = fake.streamOptions[0];
  const prepare = fake.calls.find((call) => call.kind === "prepareCall");
  assert.deepEqual(prepare.config.provider, "test");
  assert.deepEqual(prepare.config.model, "fake");
  assert.equal(prepare.config.reasoningEffort, "low");
  assert.equal(prepare.config.maxTokens, LEVEL_SPECS[3].maxTokens);
  assert.equal(prepare.signalPresent, true);
  assert.equal(prepare.signalIsAbortSignal, true);
  // options: exact purpose/system/model route; no sessionId.
  assert.equal(callOptions.purpose, "archive-compression");
  assert.equal(callOptions.system, JSON_SYSTEM);
  assert.equal(callOptions.provider, "test");
  assert.equal(callOptions.model, "fake");
  assert.equal(callOptions.reasoningEffort, "low");
  assert.equal(callOptions.maxTokens, LEVEL_SPECS[3].maxTokens);
  assert.ok(callOptions.signal instanceof AbortSignal);
  assert.equal("sessionId" in callOptions, false, "must not pass sessionId");
  // messages: single plugin:archive-compression user message with the reduce prompt.
  assert.equal(callOptions.messages.length, 1);
  const message = callOptions.messages[0];
  assert.equal(message.role, "user");
  assert.equal(message.source.kind, "plugin:archive-compression");
  const userText = message.content[0].text;
  assert.equal(message.content[0].type, "text");
  assert.ok(userText.startsWith(LEVEL_SPECS[3].instruction));
  assert.ok(userText.includes("【会话元数据】"));
  assert.ok(userText.includes("项目：example-project"));
  assert.ok(userText.includes("会话标题：归档任务"));
  assert.ok(userText.includes("归档时间：2026-11-20T10:10:23.608Z"));
  assert.ok(userText.includes("当前级别：L3（month）"));
  assert.ok(userText.includes("【会话内容】\n#0 user/message hello"));
  assert.ok(!userText.includes("【上一级摘要】"));
  // Level budgets flow into maxTokens.
  const fakeL2 = makeFake();
  await generateDigest(ctxFor({ llm: fakeL2.llm }), params({ level: 2 }));
  assert.equal(fakeL2.streamOptions[0].maxTokens, 8192);
  assert.equal(fakeL2.streamOptions[0].system, JSON_SYSTEM);
});

test("generateDigest >12k input: chunks+1 calls (map x N with MAP_SYSTEM/MAP_MAX_TOKENS, then reduce with JSON_SYSTEM)", async () => {
  const extractedText = Array.from({ length: 30 }, (_, i) => `${i}:${"x".repeat(1000)}`).join("\n"); // 30,000+ cp -> 3 chunks
  const chunks = splitIntoChunks(extractedText, 12_000);
  assert.ok(chunks.length >= 2, `chunks=${chunks.length}`);
  const responses = chunks.map((_, i) => mapResponse(`- 要点${i + 1}`));
  responses.push(digestResponse());
  const fake = makeFake({ responses });
  const result = await generateDigest(ctxFor({ llm: fake.llm }), params({ extractedText }));
  assert.equal(result.chunks, chunks.length);
  assert.equal(result.aiCalls, chunks.length + 1);
  assert.equal(fake.streamCallCount, chunks.length + 1);
  assert.equal(fake.streamOptions.length, chunks.length + 1);
  for (let i = 0; i < chunks.length; i += 1) {
    const options = fake.streamOptions[i];
    assert.equal(options.system, MAP_SYSTEM);
    assert.equal(options.maxTokens, MAP_MAX_TOKENS);
    assert.equal(options.purpose, "archive-compression");
    const text = options.messages[0].content[0].text;
    assert.ok(text.startsWith(`下面是同一会话的第 ${i + 1}/${chunks.length} 段内容。`));
    assert.ok(text.includes(`【会话片段】（第 ${i + 1}/${chunks.length} 段）`));
    assert.ok(text.includes(chunks[i]));
  }
  const reduce = fake.streamOptions[chunks.length];
  assert.equal(reduce.system, JSON_SYSTEM);
  assert.equal(reduce.maxTokens, LEVEL_SPECS[3].maxTokens);
  const reduceText = reduce.messages[0].content[0].text;
  assert.ok(reduceText.includes("【会话内容】"));
  assert.ok(reduceText.includes(chunks.map((_, i) => `- 要点${i + 1}`).join("\n---\n")));
  assert.equal(result.inputHash, sha256Hex(chunks.join("\n---\n")));
});

test("context-aware one-shot: fits -> 1 JSON call with full extracted text; too large -> map-reduce fallback", async () => {
  const extractedText = Array.from({ length: 30 }, (_, i) => `${i}:${"x".repeat(1000)}`).join("\n"); // 30,000+ cp
  const modelInfo = (contextWindow) => ({ reasoning: { efforts: [{ id: "off", name: "Off" }] }, context: { contextWindow } });
  const oneShot = makeFake({ modelInfo: modelInfo(500_000), responses: [digestResponse()] });
  const oneResult = await generateDigest(ctxFor({ llm: oneShot.llm }), params({ extractedText }));
  assert.equal(oneResult.chunks, 1);
  assert.equal(oneResult.aiCalls, 1);
  assert.equal(oneShot.streamCallCount, 1);
  assert.equal(oneShot.streamOptions[0].system, JSON_SYSTEM);
  assert.equal(oneShot.streamOptions[0].maxTokens, LEVEL_SPECS[3].maxTokens);
  const fullPrompt = oneShot.streamOptions[0].messages[0].content[0].text;
  assert.ok(fullPrompt.includes("【会话内容】"));
  assert.ok(fullPrompt.includes(extractedText));
  assert.ok(!fullPrompt.includes("【会话片段】"));
  assert.equal(oneResult.inputHash, sha256Hex(extractedText));

  const chunks = splitIntoChunks(extractedText, 12_000);
  const mapReduceResponses = chunks.map((_, i) => mapResponse(`- 要点${i + 1}`));
  mapReduceResponses.push(digestResponse());
  const fallback = makeFake({ modelInfo: modelInfo(16_000), responses: mapReduceResponses });
  const fallbackResult = await generateDigest(ctxFor({ llm: fallback.llm }), params({ extractedText }));
  assert.equal(fallbackResult.chunks, chunks.length);
  assert.equal(fallbackResult.aiCalls, chunks.length + 1);
  assert.equal(fallback.streamCallCount, chunks.length + 1);
  assert.equal(fallback.streamOptions[0].system, MAP_SYSTEM);
  assert.equal(fallback.streamOptions[0].maxTokens, MAP_MAX_TOKENS);
  assert.equal(fallback.streamOptions[chunks.length].system, JSON_SYSTEM);
  assert.equal(fallback.streamOptions[chunks.length].maxTokens, LEVEL_SPECS[3].maxTokens);
  assert.equal(fallbackResult.inputHash, sha256Hex(chunks.join("\n---\n")));
});

test("TRUNCATED message identifies the failed call stage and token cap", async () => {
  const single = makeFake({ responses: [{ text: "{}", finish: { kind: "max-tokens" } }] });
  await assert.rejects(
    generateDigest(ctxFor({ llm: single.llm }), params()),
    (error) => {
      assert.equal(error.code, "TRUNCATED");
      assert.ok(error.message.includes("最终摘要"), error.message);
      assert.ok(error.message.includes(`maxTokens=${LEVEL_SPECS[3].maxTokens}`), error.message);
      return true;
    },
  );
  const extractedText = Array.from({ length: 30 }, (_, i) => `${i}:${"x".repeat(1000)}`).join("\n");
  const chunks = splitIntoChunks(extractedText, 12_000);
  assert.ok(chunks.length >= 2, `chunks=${chunks.length}`);
  const mapFail = makeFake({ responses: chunks.map(() => ({ text: "{}", finish: { kind: "max-tokens" } })) });
  await assert.rejects(
    generateDigest(ctxFor({ llm: mapFail.llm }), params({ extractedText })),
    (error) => {
      assert.equal(error.code, "TRUNCATED");
      assert.ok(error.message.includes(`map 第 1/${chunks.length} 段`), error.message);
      assert.ok(error.message.includes(`maxTokens=${MAP_MAX_TOKENS}`), error.message);
      return true;
    },
  );
  assert.equal(mapFail.streamCallCount, 1, "a truncated map call stops the digest before later chunks/reduce");
});

test("generateDigest chained digestInput: 1 call with previous digest canonical JSON under 【上一级摘要】 (raw text not sent)", async () => {
  const previousDigest = {
    title: "旧标题", summary: "旧摘要内容", facts: ["旧事实"], decisions: [], files: [], preferences: [], openItems: [],
  };
  const digestInput = canonicalDigestJson(previousDigest);
  const fake = makeFake();
  const result = await generateDigest(
    ctxFor({ llm: fake.llm }),
    params({ digestInput, extractedText: "RAW-SHOULD-NOT-APPEAR" }),
  );
  assert.equal(fake.streamCallCount, 1);
  assert.equal(result.chunks, 1);
  assert.equal(result.inputHash, sha256Hex(digestInput));
  const userText = fake.streamOptions[0].messages[0].content[0].text;
  assert.ok(userText.includes("【上一级摘要】"));
  assert.ok(userText.includes(digestInput));
  assert.ok(userText.includes("请在此基础上按当前级别进一步压缩，不要编造新信息"));
  assert.ok(!userText.includes("RAW-SHOULD-NOT-APPEAR"));
  assert.ok(!userText.includes("#0 user/message hello"));
});

test("finish branches: max-tokens -> TRUNCATED, tool-calls -> INVALID_OUTPUT, empty text -> EMPTY_RESPONSE, bad JSON -> INVALID_OUTPUT", async () => {
  const make = (response) => makeFake({ responses: [response] });
  await expectCode(generateDigest(ctxFor({ llm: make({ text: "{}", finish: { kind: "max-tokens" } }).llm }), params()), "TRUNCATED");
  await expectCode(generateDigest(ctxFor({ llm: make({ chunks: [{ type: "finish", reason: { kind: "tool-calls" } }] }).llm }), params()), "INVALID_OUTPUT");
  await expectCode(generateDigest(ctxFor({ llm: make({ text: "   \n  " }).llm }), params()), "EMPTY_RESPONSE");
  await expectCode(generateDigest(ctxFor({ llm: make({ text: "not json at all" }).llm }), params()), "INVALID_OUTPUT");
  await expectCode(generateDigest(ctxFor({ llm: make({ text: "[1,2,3]" }).llm }), params()), "INVALID_OUTPUT");
  await expectCode(generateDigest(ctxFor({ llm: make({ text: '{"facts":["no summary"]}' }).llm }), params()), "INVALID_OUTPUT");
});

test("finish.kind=error maps failure.code per the frozen table", async () => {
  const cases = [
    ["MISSING_CREDENTIAL", "AUTH"], ["INVALID_CREDENTIAL", "AUTH"], ["AUTH", "AUTH"], ["HTTP_401", "AUTH"], ["HTTP_403", "AUTH"],
    ["RATE_LIMIT", "RATE_LIMIT"], ["QUOTA", "RATE_LIMIT"], ["HTTP_429", "RATE_LIMIT"],
    ["TIMEOUT", "TIMEOUT"],
    ["CONTEXT_WINDOW_EXCEEDED", "CONTEXT_LIMIT"],
    ["NO_ADAPTER", "NO_MODEL_ROUTE"], ["UNKNOWN_MODEL", "NO_MODEL_ROUTE"], ["UNSUPPORTED_REASONING_EFFORT", "NO_MODEL_ROUTE"], ["MODEL_UNSUPPORTED", "NO_MODEL_ROUTE"],
    ["EMPTY_RESPONSE", "EMPTY_RESPONSE"],
    ["STREAM_CLOSED", "NETWORK"], ["TRANSPORT", "NETWORK"], ["HTTP_500", "NETWORK"], ["SOMETHING_UNKNOWN", "NETWORK"],
  ];
  for (const [code, expected] of cases) {
    assert.equal(mapFailureCode(code), expected, `mapFailureCode(${code})`);
    const fake = makeFake({ responses: [{ finish: { kind: "error", failure: { code, message: `boom ${code}` } } }] });
    await expectCode(generateDigest(ctxFor({ llm: fake.llm }), params()), expected);
  }
});

test("aborted finish vs signal timeout: un-aborted -> ABORTED, signal aborted -> TIMEOUT", async () => {
  const fakeAborted = makeFake({ responses: [{ finish: { kind: "aborted", failure: { code: "ABORTED", message: "aborted" } } }] });
  await expectCode(generateDigest(ctxFor({ llm: fakeAborted.llm }), params()), "ABORTED");
  const fakeHang = makeFake({ responses: [{ hang: true, abortWaitMs: 2000 }] });
  await expectCode(generateDigest(ctxFor({ llm: fakeHang.llm }), params({ timeoutMs: 40 })), "TIMEOUT");
});

test("thrown errors from prepareCall/stream map to TIMEOUT / coded failure / NETWORK", async () => {
  const streamThrows = (spec) => makeFake({ responses: [{ throwInStream: spec }] });
  await expectCode(generateDigest(ctxFor({ llm: streamThrows({ code: "RATE_LIMIT", message: "slow down" }).llm }), params()), "RATE_LIMIT");
  await expectCode(generateDigest(ctxFor({ llm: streamThrows({ name: "AbortError", message: "aborted" }).llm }), params()), "TIMEOUT");
  await expectCode(generateDigest(ctxFor({ llm: streamThrows({ name: "TimeoutError", message: "timed out" }).llm }), params()), "TIMEOUT");
  await expectCode(generateDigest(ctxFor({ llm: streamThrows({ message: "socket hang up" }).llm }), params()), "NETWORK");
  const prepareThrows = makeFake({ prepareThrow: { code: "MODEL_UNSUPPORTED", message: "nope" } });
  await expectCode(generateDigest(ctxFor({ llm: prepareThrows.llm }), params()), "NO_MODEL_ROUTE");
  const prepareAbort = makeFake({ prepareThrow: { name: "AbortError", message: "aborted" } });
  await expectCode(generateDigest(ctxFor({ llm: prepareAbort.llm }), params()), "TIMEOUT");
});

test("probeLlmStatus caches/in-flight coalesces; peekLlmStatus returns immediately and resolves in the background", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fake = createFakeLlm({
    resolveModelInfo: async () => {
      await gate;
      return { reasoning: { efforts: [{ id: "low", name: "low" }] } };
    },
  });
  const ctx = ctxFor({ llm: fake.llm });
  const resolveCount = () => fake.calls.filter((call) => call.kind === "resolveModelInfo").length;
  const immediate = peekLlmStatus(ctx);
  assert.equal(immediate.available, true, "configured route is available immediately");
  assert.equal(immediate.routeResolved, false, "peek does not await route resolution");
  assert.equal(peekLlmStatus(ctx).routeResolved, false);
  await new Promise((resolveTick) => setImmediate(resolveTick));
  assert.equal(resolveCount(), 1, "the background probe is started once, not once per peek");
  release();
  const resolved = await probeLlmStatus(ctx);
  assert.equal(resolved.routeResolved, true);
  assert.equal(resolved.provider, "test");
  assert.equal(resolved.model, "fake");
  assert.equal(resolveCount(), 1, "the in-flight probe is shared, not repeated");
  assert.equal(peekLlmStatus(ctx).routeResolved, true, "cached route is served immediately");
  const again = await probeLlmStatus(ctx);
  assert.equal(again.routeResolved, true);
  assert.equal(resolveCount(), 1, "a fresh cache entry avoids another resolveModelInfo call");
});

test("no llm service / no model route: NO_LLM_SERVICE, NO_MODEL_ROUTE (missing selection, resolveModelInfo throws)", async () => {
  await expectCode(generateDigest(ctxFor({}), params()), "NO_LLM_SERVICE");
  const fake = makeFake();
  await expectCode(generateDigest(ctxFor({ llm: fake.llm, selection: null }), params()), "NO_MODEL_ROUTE");
  await expectCode(generateDigest({ get: (name) => (name === "llm" ? fake.llm : undefined) }, params()), "NO_MODEL_ROUTE");
  const throwing = makeFake({ resolveModelInfoThrow: { code: "UNKNOWN_MODEL", message: "unknown" } });
  await expectCode(generateDigest(ctxFor({ llm: throwing.llm }), params()), "NO_MODEL_ROUTE");
  assert.equal(fake.streamCallCount, 0, "no AI call when route resolution fails");
  assert.equal(throwing.streamCallCount, 0);
});

test("F-09 resolveModelInfo timeout: route resolution is covered by the digest timeout -> TIMEOUT (not NO_MODEL_ROUTE), stream/prepareCall not called", async () => {
  const fake = makeFake({ resolveModelInfoHang: true });
  const started = Date.now();
  await expectCode(generateDigest(ctxFor({ llm: fake.llm }), params({ timeoutMs: 30 })), "TIMEOUT");
  const elapsed = Date.now() - started;
  assert.equal(fake.streamCallCount, 0, "stream must not be called when resolveModelInfo times out");
  assert.equal(fake.prepareCallCount, 0, "prepareCall must not be called when resolveModelInfo times out");
  const resolveCall = fake.calls.find((call) => call.kind === "resolveModelInfo");
  assert.ok(resolveCall, "resolveModelInfo was called");
  assert.equal(resolveCall.signalPresent, true, "resolveModelInfo receives the digest-timeout signal");
  assert.ok(elapsed < 1000, `timeout must be driven by timeoutMs, not the fake's 5000ms guard (elapsed=${elapsed}ms)`);
});

test("prompt contains only this session's project title and content (never another project's marker)", async () => {
  const fake = makeFake();
  await generateDigest(
    ctxFor({ llm: fake.llm }),
    params({ projectTitle: "proj-alpha", title: "Alpha 会话", extractedText: "ALPHA-ONLY-MARKER content" }),
  );
  const prompt = fake.streamOptions[0].messages[0].content[0].text;
  assert.ok(prompt.includes("项目：proj-alpha"));
  assert.ok(prompt.includes("ALPHA-ONLY-MARKER"));
  assert.ok(!prompt.includes("BETA-ONLY-MARKER"));
  assert.ok(!prompt.includes("proj-beta"));
});


test("generateDigest collects one-shot usage and aggregates multi-call usage", async () => {
  const singleUsage = { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163 };
  const contextInfo = { reasoning: { efforts: [{ id: "off", name: "Off" }] }, context: { contextWindow: 500_000 } };
  const extractedText = Array.from({ length: 30 }, (_, i) => `${i}:${"x".repeat(1000)}`).join("\n");
  const oneShot = makeFake({ modelInfo: contextInfo, responses: [{ ...digestResponse(), usage: singleUsage }] });
  const oneResult = await generateDigest(ctxFor({ llm: oneShot.llm }), params({ extractedText }));
  assert.equal(oneResult.chunks, 1);
  assert.equal(oneResult.aiCalls, 1);
  assert.deepEqual(oneResult.usage, {
    calls: 1, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163,
  });

  const chunks = splitIntoChunks(extractedText, 12_000);
  assert.ok(chunks.length >= 2);
  const mapUsage = { inputTokens: 10, cacheReadTokens: 2, outputTokens: 5, totalTokens: 17 };
  const finalUsage = { inputTokens: 30, cacheWriteTokens: 4, outputTokens: 9, reasoningTokens: 1, totalTokens: 43 };
  const responses = chunks.map((_, i) => ({ ...mapResponse(`- 要点${i + 1}`), usage: mapUsage }));
  responses.push({ ...digestResponse(), usage: finalUsage });
  const fake = makeFake({ responses });
  const result = await generateDigest(ctxFor({ llm: fake.llm }), params({ extractedText }));
  assert.equal(result.chunks, chunks.length);
  assert.equal(result.aiCalls, chunks.length + 1);
  assert.deepEqual(result.usage, {
    calls: chunks.length + 1,
    inputTokens: mapUsage.inputTokens * chunks.length + finalUsage.inputTokens,
    cacheReadTokens: mapUsage.cacheReadTokens * chunks.length,
    cacheWriteTokens: finalUsage.cacheWriteTokens,
    outputTokens: mapUsage.outputTokens * chunks.length + finalUsage.outputTokens,
    reasoningTokens: finalUsage.reasoningTokens,
    totalTokens: mapUsage.totalTokens * chunks.length + finalUsage.totalTokens,
  });
});

test("a failing/truncated model call still exposes usage already reported for that call", async () => {
  const usage = { inputTokens: 12, cacheReadTokens: 3, outputTokens: 7, reasoningTokens: 2, totalTokens: 22 };
  const fake = makeFake({
    responses: [{ ...digestResponse(), usage, finish: { kind: "max-tokens" } }],
  });
  await assert.rejects(
    generateDigest(ctxFor({ llm: fake.llm }), params()),
    (error) => {
      assert.ok(error instanceof ArchiveModelError);
      assert.equal(error.code, "TRUNCATED");
      assert.deepEqual(error.usage, {
        calls: 1, inputTokens: 12, cacheReadTokens: 3, cacheWriteTokens: 0, outputTokens: 7, reasoningTokens: 2, totalTokens: 22,
      });
      return true;
    },
  );
});
