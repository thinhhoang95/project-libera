import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/agent/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "../../src/lib/auth";
import { readAgentEvents } from "../../src/components/libera/chat-stream-client";
import { writeImageGenerationSettings } from "../../src/lib/image-generation-server";
import { getGalleryRoot } from "../../src/lib/storage/gallery";
import type { AgentEvent } from "../../src/lib/agent/types";

// A 1×1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ATTACHED = `data:image/png;base64,${PNG}`;

type Call = { id: string; name: string; args: unknown };

function reply({ text = "", calls = [] }: { text?: string; calls?: Call[] }) {
  const chunks: unknown[] = [];
  if (text) chunks.push({ choices: [{ delta: { content: text } }] });
  calls.forEach((call, index) => chunks.push({ choices: [{ delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] }));
  chunks.push({ choices: [{ delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] });
  chunks.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

const endpoints = () => Response.json({ data: { context_length: 200_000, endpoints: [{ tag: "test", supports_implicit_caching: true, context_length: 200_000, supported_parameters: ["tools", "reasoning"] }] } });
const imageModels = () => Response.json({ data: [{
  id: "test/image-model", name: "Test Image", architecture: { input_modalities: ["text", "image"] },
  supported_parameters: { aspect_ratio: { type: "enum", values: ["1:1", "16:9"] }, input_references: { type: "range", min: 0, max: 4 } },
}] });

async function withLibrary(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-agent-gallery-"));
  const saved = { data: process.env.LIBERA_DATA_DIR, key: process.env.OPENROUTER_API_KEY, model: process.env.LIBERA_OPENROUTER_MODEL };
  const originalFetch = globalThis.fetch;
  process.env.LIBERA_DATA_DIR = directory;
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.LIBERA_OPENROUTER_MODEL = "test/agent-model";
  try {
    await mkdir(path.join(directory, "users", "admin", "Research"), { recursive: true });
    await writeFile(path.join(directory, "users", "admin", "Research", "plan.md"), "# Plan\n");
    // The Image Generation panel's choices.
    await writeImageGenerationSettings({ model: "test/image-model", paramsByModel: { "test/image-model": { aspect_ratio: "16:9" } }, destination: { kind: "folder", path: "Research" } });
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries({ LIBERA_DATA_DIR: saved.data, OPENROUTER_API_KEY: saved.key, LIBERA_OPENROUTER_MODEL: saved.model })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

function request(body: unknown) {
  return new NextRequest("http://localhost/api/agent", { method: "POST", headers: { cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}` }, body: JSON.stringify(body) });
}

type ImageBody = { model?: string; aspect_ratio?: string; input_references?: Array<{ image_url: { url: string } }> };
type ChatBody = { tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> };

/** Answers OpenRouter: the agent model replies in turn, the image model returns one PNG per call. */
function stubOpenRouter(replies: Array<() => Response>) {
  const chatBodies: ChatBody[] = [];
  const imageBodies: ImageBody[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/endpoints")) return endpoints();
    if (url.endsWith("/images/models")) return imageModels();
    if (url.endsWith("/images")) { imageBodies.push(JSON.parse(String(init?.body))); return Response.json({ data: [{ b64_json: PNG, media_type: "image/png" }], usage: { cost: 0.01 } }); }
    chatBodies.push(JSON.parse(String(init?.body)));
    return replies.shift()!();
  };
  return { chatBodies, imageBodies };
}

const generate = (id: string, prompt: string, extra: Record<string, unknown> = {}) => () => reply({ calls: [{ id, name: "GenerateImage", args: { prompt, ...extra } }] });

async function run(body: unknown) {
  const response = await POST(request(body));
  assert.equal(response.status, 200);
  const events: AgentEvent[] = [];
  await readAgentEvents(response, new AbortController().signal, (event) => events.push(event));
  assert.deepEqual(events.filter((event) => event.type === "error"), []);
  return events;
}

const userText = (body: ChatBody) => JSON.stringify(body.messages.find((message) => message.role === "user")?.content);

test("in the gallery an attached photo is the one reference of every image, made with the panel's settings", async () => {
  await withLibrary(async () => {
    const { chatBodies, imageBodies } = stubOpenRouter([
      generate("call_1", "A red fox in a snowy forest, in the style of the reference"),
      generate("call_2", "A red fox by a frozen lake, in the style of the reference"),
      () => reply({ text: "Generated two fox paintings." }),
    ]);
    const events = await run({
      permission: "notebook", activeFile: "Research/plan.md", openFiles: ["Research/plan.md"],
      gallery: { album: null, reference: { photoId: "p" } },
      messages: [{ id: "1", role: "user", text: "Make two images of a fox like this one.", photos: [{ id: "p", name: "fox.png", dataUrl: ATTACHED }] }],
    });

    // The environment says where the user is and names the reference; the files behind the gallery are not context.
    assert.ok(chatBodies[0].tools.some((tool) => tool.function.name === "GenerateImage"));
    const user = userText(chatBodies[0]);
    assert.match(user, /photo gallery/);
    assert.match(user, /File the user is viewing: none/);
    assert.match(user, /Reference photo: \\"fox.png\\" \(attached by the user/);

    // Both generations use the panel's model and parameters, each grounded in the attached photo only.
    assert.equal(imageBodies.length, 2);
    for (const body of imageBodies) {
      assert.equal(body.model, "test/image-model");
      assert.equal(body.aspect_ratio, "16:9");
      assert.deepEqual(body.input_references?.map((entry) => entry.image_url.url), [ATTACHED]);
    }

    // Each photo went into the gallery (not the panel's notebook folder); the reference did not change.
    assert.equal(events.filter((event) => event.type === "photo_generated").length, 2);
    assert.equal(events.filter((event) => event.type === "gallery_reference").length, 0);
    assert.equal((await readdir(getGalleryRoot())).filter((name) => name.endsWith(".png")).length, 2);
  });
});

test("without a reference the first generated image becomes it, for this run and the next turn", async () => {
  await withLibrary(async () => {
    const { chatBodies, imageBodies } = stubOpenRouter([
      generate("call_1", "A lighthouse at dawn, paper-cut style"),
      generate("call_2", "The same lighthouse at night"),
      generate("call_3", "Something unrelated: a bowl of fruit", { use_reference: false }),
      () => reply({ text: "Done." }),
      generate("call_4", "The same lighthouse at noon"),
      () => reply({ text: "Done." }),
    ]);
    const events = await run({ permission: "read-only", gallery: { album: null }, messages: [{ id: "1", role: "user", text: "Make a lighthouse set." }] });
    assert.match(userText(chatBodies[0]), /Reference photo: none yet\. The first image you generate becomes the reference/);

    const announced = events.filter((event): event is Extract<AgentEvent, { type: "gallery_reference" }> => event.type === "gallery_reference");
    const generated = events.filter((event): event is Extract<AgentEvent, { type: "photo_generated" }> => event.type === "photo_generated");
    assert.equal(announced.length, 1);
    assert.equal(announced[0].id, generated[0].id);
    assert.equal(imageBodies[0].input_references, undefined);
    assert.equal(imageBodies[1].input_references?.length, 1);
    assert.equal(imageBodies[2].input_references, undefined);
    const firstImage = imageBodies[1].input_references![0].image_url.url;

    // The next turn sends the kept reference by gallery id; the server reads it from the gallery.
    await run({ permission: "read-only", gallery: { album: null, reference: { galleryId: announced[0].id } }, messages: [{ id: "2", role: "user", text: "One more at noon." }] });
    assert.match(userText(chatBodies[4]), /Reference photo: \\".*\\" \(kept from earlier in this conversation\)/);
    assert.deepEqual(imageBodies[3].input_references?.map((entry) => entry.image_url.url), [firstImage]);
  });
});

test("outside the gallery the agent has no image generation tool; a missing or invalid reference is reported", async () => {
  await withLibrary(async () => {
    const { chatBodies } = stubOpenRouter([() => reply({ text: "Hello." }), () => reply({ text: "Hello." })]);
    await run({ permission: "read-only", messages: [{ id: "1", role: "user", text: "Hi" }] });
    assert.ok(!chatBodies[0].tools.some((tool) => tool.function.name === "GenerateImage"));

    await run({ permission: "read-only", gallery: { album: null, reference: { galleryId: "deleted-photo" } }, messages: [{ id: "1", role: "user", text: "Hi" }] });
    assert.match(userText(chatBodies[1]), /none yet \(the one chosen is no longer in the gallery\)/);

    for (const gallery of [{ album: { id: 5 } }, { reference: { photoId: "a", galleryId: "b" } }, { reference: { photoId: "../x" } }]) {
      assert.equal((await POST(request({ permission: "read-only", gallery, messages: [{ id: "1", role: "user", text: "Hi" }] }))).status, 400);
    }
  });
});
