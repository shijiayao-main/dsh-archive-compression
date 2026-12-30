# Appendix A: real AI call comparison record

> Docs: [README](../../README.md) · [English](appendix-a.md) · [简体中文](../zh-CN/appendix-a.md)

**Environment and sample**: development environment, the current default model route (lowest reasoning effort `off`), one real archived session of about 848 KB / 884 events / roughly 65,000 characters of extracted input; read-only comparison with a single additional call.

| Version | Characters sent | Calls | prompt tokens | completion | total | Duration | Cache hits |
|---|---|---|---|---|---|---|---|
| 0.1.4 old extraction | 64,936 | 1 | 26,394 | 1,421 (of which reasoning 436) | 27,815 | ~7.9 s | 25,600 tokens |
| 0.2.0 new extraction | 39,901 (64,192 candidates, within the default 40,000 budget) | 1 | 16,215 | 907 | 17,122 | ~4.5 s | 0 |

- The 0.2.0 total is about 38.4% lower than 0.1.4; `maxTokens` is 6,144 while the actual completion was 907, showing that it is only a safety cap.
- Quality: both digests retained the core root cause, key version identifiers, the time-window choice after log decoding failures, the issue attribution and external-supply conclusion, the fix direction, key files and open items; the new digest has facts 6/decisions 4/files 6/openItems 3. preferences went from 3 entries to 1: some process constraints no longer reappear as preferences (the related terms remain in the final replies and the selected evidence). This is a controlled comparison of one session with one new call, not a recall guarantee for all sessions.
- The new call used a read-only verification script to call the production `generateDigest`, with tokens reported by the script in the DSH `TokenUsage` shape; the full real-Host install/restart/UI chain was not re-run for 0.2.0. The earlier 0.1.4 isolated-Host end-to-end flow (scan → compress → write back → read, 848,850 B → 3,392 B) remains valid. The real Desktop profile and the real target session were not modified.
- L1 lossless repacking was measured on real sample copies: file bytes dropped by 33.90% / 44.22% / 44.42% (`aiCalls=0`, plaintext sha256 unchanged, official reader validation passes).
