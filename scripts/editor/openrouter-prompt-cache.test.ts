import assert from "node:assert/strict";
import test from "node:test";
import { createOpenRouterCompletion, streamOpenRouterCompletion, type OpenRouterMessage } from "../../src/lib/openrouter";
import { getAiFunctionOptions, getAiTaskOptions } from "../../src/lib/ai-preferences";

test("prompt caching restricts providers, preserves models, handles explicit caching and fails closed", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key";
  const requests: { model: string; provider?: { only: string[] }; stream?: boolean; stream_options?: { include_usage: boolean }; messages: { content: { cache_control?: { type: string } }[] }[] }[] = [];
  let lookups = 0;
  let endpoints: unknown[] = [
    { tag: "deepseek", supports_implicit_caching: true },
    { tag: "uncached", supports_implicit_caching: false },
    { tag: "unknown" },
    { tag: "invalid", pricing: { input_cache_read: null } },
    { tag: "read-price-only", supports_implicit_caching: false, pricing: { input_cache_read: "0.000000006" } },
    { tag: "mixed", supports_implicit_caching: true },
    { tag: "mixed/turbo", supports_implicit_caching: false },
    { tag: "regional/eu", supports_implicit_caching: true },
  ];
  let lookupStatus = 200;
  const messages: OpenRouterMessage[] = [
    { role: "system", content: "Stable instructions" },
    { role: "user", content: [{ type: "text", text: "Document context" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
    { role: "assistant", content: "Previous answer" },
    { role: "user", content: "Follow-up question" },
  ];
  const originalMessages = structuredClone(messages);
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/endpoints")) {
      lookups++;
      assert.equal(init?.cache, "no-store");
      assert.ok(init?.signal);
      return Response.json({ data: { endpoints } }, { status: lookupStatus });
    }
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return body.stream
      ? new Response('data: {"choices":[{"delta":{"content":"Answer"}}]}\n\ndata: {"usage":{"prompt_tokens":5000,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":4096}},"choices":[]}\n\ndata: [DONE]\n\n')
      : Response.json({ choices: [{ message: { content: "Answer" } }] });
  };
  try {
    const model = "deepseek/deepseek-v4.1-flash";
    await createOpenRouterCompletion(messages, { model, promptCaching: true });
    assert.equal(requests[0].model, model);
    assert.deepEqual(requests[0].provider, { only: ["deepseek", "regional/eu"], sort: "price" });
    assert.deepEqual(requests[0].messages, messages);
    let answer = "";
    const reportedUsage: unknown[] = [];
    for await (const text of streamOpenRouterCompletion(messages, { model, promptCaching: true, onUsage: (usage) => reportedUsage.push(usage) })) answer += text;
    assert.equal(answer, "Answer");
    assert.deepEqual(requests[1].stream_options, { include_usage: true });
    assert.deepEqual(reportedUsage, [{ inputTokens: 5000, outputTokens: 20, cachedTokens: 4096 }]);
    assert.deepEqual(requests[1].provider, requests[0].provider);
    assert.equal(lookups, 1, "reuse provider metadata for follow-up requests");

    await createOpenRouterCompletion(messages, { model, promptCaching: false });
    assert.deepEqual(requests[2].provider, { sort: "price" });
    assert.deepEqual(requests[2].messages, messages);
    assert.equal(lookups, 1, "disabled caching does not discover providers");
    const automaticUsage: unknown[] = [];
    for await (const _ of streamOpenRouterCompletion(messages, { model, promptCaching: false, onUsage: (usage) => automaticUsage.push(usage) })) { /* consume response */ }
    assert.deepEqual(requests[3].provider, { sort: "price" });
    assert.deepEqual(automaticUsage, [{ inputTokens: 5000, outputTokens: 20, cachedTokens: 4096 }], "automatic cache reads are reported when the preference is disabled");

    endpoints = [
      { tag: "explicit", supported_parameters: ["cache_control"] },
      { tag: "free-cache", pricing: { input_cache_read: "0", input_cache_write: "0" } },
      { tag: "no-cache", pricing: { input_cache_read: "" } },
    ];
    await createOpenRouterCompletion(messages, { model: "test/explicit-cache", promptCaching: true });
    const explicit = requests.at(-1)!;
    assert.deepEqual(explicit.provider?.only, ["explicit", "free-cache"]);
    assert.deepEqual(explicit.messages[0].content[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(explicit.messages[1], messages[1], "retain multimodal context");
    assert.deepEqual(explicit.messages[2].content[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(explicit.messages[3].content[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(messages, originalMessages, "do not mutate caller messages");

    endpoints = [{ tag: "google-vertex/global", supports_implicit_caching: true, pricing: { input_cache_read: "0.000000075", input_cache_write: "0.000000041" } }];
    await createOpenRouterCompletion(messages, { model: "google/gemini-3.8-flash", promptCaching: true });
    const gemini = requests.at(-1)!;
    assert.deepEqual(gemini.provider?.only, ["google-vertex/global"]);
    assert.deepEqual(gemini.messages, messages, "Gemini uses implicit caching even when explicit cache-write pricing is advertised");

    endpoints.push({ tag: "google-ai-studio", supports_implicit_caching: false, pricing: { input_cache_read: "0.000000075", input_cache_write: "0.000000041" } });
    await createOpenRouterCompletion(messages, { model: "google/gemini-mixed-cache-test", promptCaching: true });
    assert.deepEqual(requests.at(-1)!.provider?.only, ["google-vertex/global"], "prefer verified implicit Gemini endpoints over explicit-only endpoints");
    assert.deepEqual(requests.at(-1)!.messages, messages);

    endpoints = [
      { tag: "google-ai-studio", supports_implicit_caching: true },
      { tag: "google-ai-studio/explicit", supports_implicit_caching: false, supported_parameters: ["cache_control"] },
      { tag: "google-vertex/global", supports_implicit_caching: true },
    ];
    await createOpenRouterCompletion(messages, { model: "google/gemini-mixed-variants-test", promptCaching: true });
    assert.deepEqual(requests.at(-1)!.provider?.only, ["google-vertex/global"], "exclude root tags that also match explicit-only variants");
    assert.deepEqual(requests.at(-1)!.messages, messages);

    endpoints = [{ tag: "google-vertex/global", supports_implicit_caching: false, pricing: { input_cache_read: "0.000000075", input_cache_write: "0.000000041" } }];
    await createOpenRouterCompletion(messages, { model: "google/gemini-explicit-only-test", promptCaching: true });
    const explicitGemini = requests.at(-1)!;
    assert.deepEqual(explicitGemini.provider?.only, ["google-vertex/global"]);
    assert.deepEqual(explicitGemini.messages[0], messages[0], "Gemini keeps system instructions unchanged");
    assert.deepEqual(explicitGemini.messages[1].content[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(explicitGemini.messages[2], messages[2]);
    assert.deepEqual(explicitGemini.messages[3], messages[3], "explicit-only Gemini leaves the changing question after the stable breakpoint");

    endpoints = [{ tag: "unsupported" }];
    const completionCount = requests.length;
    await assert.rejects(createOpenRouterCompletion(messages, { model: "test/no-cache", promptCaching: true }), /No verified prompt caching providers/);
    lookupStatus = 503;
    await assert.rejects(createOpenRouterCompletion(messages, { model: "test/unavailable", promptCaching: true }), /Cannot verify prompt caching providers/);
    assert.equal(requests.length, completionCount, "never silently send unrestricted requests");
    const cancellation = new AbortController();
    cancellation.abort();
    await assert.rejects(createOpenRouterCompletion(messages, { model, promptCaching: true, signal: cancellation.signal }), { name: "AbortError" });
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = oldKey;
  }
});

test("prompt caching follows the model, whichever function uses it", () => {
  const environment = {
    LIBERA_CONFIG_PATH: "",
    LIBERA_AI_FORMATTING_MODEL: "shared/model",
    LIBERA_AI_LATEX_MODEL: "shared/model",
    LIBERA_AI_REWRITE_MODEL: "own/rewrite",
    LIBERA_AI_CHAT_MODEL: "own/chat",
    LIBERA_AI_MODEL_POOL: JSON.stringify(["shared/model", "own/rewrite", "own/chat"]),
    LIBERA_AI_CACHED_MODELS: "",
  };
  const original = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const caching = () => (["formatting", "latex", "rewrite", "chat"] as const).map((name) => getAiFunctionOptions(name).promptCaching);
  try {
    process.env.LIBERA_AI_CACHED_MODELS = JSON.stringify(["shared/model"]);
    assert.deepEqual(caching(), [true, true, false, false]);
    // A menu's choice of another model brings that model's setting along.
    assert.equal(getAiTaskOptions("rewrite", { model: "shared/model" }).promptCaching, true);
    assert.equal(getAiTaskOptions("formatting", { model: "own/chat" }).promptCaching, false);
    process.env.LIBERA_AI_CACHED_MODELS = "[]";
    assert.deepEqual(caching(), [false, false, false, false]);
    for (const unset of ["", "invalid"]) {
      process.env.LIBERA_AI_CACHED_MODELS = unset;
      assert.deepEqual(caching(), [false, false, true, true]);
    }
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
