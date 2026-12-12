import { MAX_REFERENCE_IMAGE_BYTES, REFERENCE_IMAGE_TYPES } from "@/lib/image-generation";
import { generateImages, generatedImageName, getImageGenerationModels, readImageGenerationSettings } from "@/lib/image-generation-server";
import { getGalleryPhotoDetails, readGalleryPhoto, writeGalleryPhoto } from "@/lib/storage/gallery";
import { agentT, ok, quoted, requireString, ToolError, type AgentTool, type ToolContext } from "./tools";

// The gallery's agent tool. It is offered only while the photo gallery is on
// screen, and it generates with what the Image Generation panel has chosen
// (model and parameters), so the agent writes prompts only.
//
// One reference photo grounds every image of a run, chosen by rule, not by
// the model: the photo the user attached, else the chat's reference from an
// earlier turn, else the first image this run generates. The panel shows it
// as a chip the user can remove.

export const GENERATE_IMAGE_TOOL = "GenerateImage";
const MAX_PROMPT_CHARS = 32_000;

/** The run's reference photo. `galleryId` is set when it is a gallery photo. */
export type GalleryReference = { name: string; dataUrl: string; origin: "attached" | "earlier" | "generated"; galleryId?: string };

export type GalleryRunState = {
  /** The album new photos go into, or null for the top of the gallery. */
  album: { id: string; name: string } | null;
  /** The photo every image is grounded in; null until one is attached or generated. */
  reference: GalleryReference | null;
  /** The image model takes reference photos (false: never pass one; null: unknown, so try). */
  takesReferences: boolean | null;
};

/** The model the panel generates with, and how many reference photos it takes; null when OpenRouter does not answer. */
export async function galleryImageModel(signal?: AbortSignal) {
  const settings = await readImageGenerationSettings();
  try {
    const model = (await getImageGenerationModels(signal)).find((entry) => entry.id === settings.model);
    return { id: settings.model, name: model?.name ?? settings.model, references: model ? model.references ?? { min: 0, max: 0 } : null };
  } catch {
    return { id: settings.model, name: settings.model, references: null };
  }
}

function dataUrl(body: Buffer, mediaType: string) {
  return REFERENCE_IMAGE_TYPES.includes(mediaType) && body.byteLength <= MAX_REFERENCE_IMAGE_BYTES ? `data:${mediaType};base64,${body.toString("base64")}` : null;
}

/** A gallery photo as a reference, or null when it is gone or cannot be one (type or size). */
export async function galleryReference(id: string): Promise<GalleryReference | null> {
  try {
    const details = await getGalleryPhotoDetails(id);
    const photo = details.photos[0];
    const file = await readGalleryPhoto(photo.path);
    const url = dataUrl(file.body, file.contentType);
    return url ? { name: photo.name, dataUrl: url, origin: "earlier", galleryId: id } : null;
  } catch {
    return null;
  }
}

function galleryState(context: ToolContext) {
  if (!context.gallery) throw new ToolError("Image generation is only available while the user has the photo gallery open.");
  return context.gallery;
}

export const generateImageTool: AgentTool = {
  name: GENERATE_IMAGE_TOOL,
  // Not "read": calls run one at a time, so the first image can become the reference of the next.
  kind: "write",
  description: `Generate an image from a prompt and add it to the user's photo gallery. The model and its settings (aspect ratio, resolution, quality and so on) are the ones chosen in the Image Generation panel; you write the prompt. One call makes one image (or the number the panel's settings ask for), so for several images make one call per image, one after another, each with its own prompt. Every call is grounded in the conversation's one reference photo, which the environment names: the photo the user attached, else the reference from earlier, else the first image you generate in this run. Say in the prompt what to keep from the reference (style, subject, composition). Set use_reference to false only for an image that should not look like it.`,
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "A complete, self-contained description of the image: subject, setting, composition, style, lighting, colors, and what to take from the reference photo." },
      use_reference: { type: "boolean", description: "Ground the image in the reference photo (default true). False makes an image unrelated to it." },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
  describe: (args, t) => t("generateImage.describe", { prompt: quoted(args.prompt).slice(1, -1) }),
  async run(args, context) {
    const state = galleryState(context);
    const prompt = requireString(args, "prompt").trim();
    if (!prompt) throw new ToolError("The prompt is empty.");
    if (prompt.length > MAX_PROMPT_CHARS) throw new ToolError(`The prompt is too long (at most ${MAX_PROMPT_CHARS.toLocaleString("en")} characters).`);
    if (args.use_reference !== undefined && typeof args.use_reference !== "boolean") throw new ToolError("use_reference must be true or false.");
    const useReference = args.use_reference !== false && state.takesReferences !== false;
    const reference = useReference ? state.reference : null;

    const settings = await readImageGenerationSettings();
    const model = settings.model;
    let generated;
    try {
      generated = await generateImages({ model, prompt, params: settings.paramsByModel[model] ?? {}, references: reference ? [reference.dataUrl] : [] }, context.signal);
    } catch (error) {
      if (context.signal.aborted) throw error;
      throw new ToolError(`Image generation failed: ${error instanceof Error ? error.message : "the request failed"}`);
    }

    const createdAt = new Date();
    const saved: { id: string; name: string }[] = [];
    for (const [index, image] of generated.images.entries()) {
      const name = generatedImageName(prompt, image.mediaType, index, createdAt);
      const photo = await writeGalleryPhoto(state.album?.id ?? "", name, image.body, { prompt, model, createdAt: createdAt.toISOString() });
      const fileName = photo.path.split("/").at(-1) ?? name;
      saved.push({ id: photo.id, name: fileName });
      context.emit({ type: "photo_generated", id: photo.id, name: fileName, prompt: prompt.slice(0, 500) });
      // With no reference yet, the first image of the run becomes it; the panel shows it as a chip.
      if (!state.reference && state.takesReferences !== false && useReference) {
        const url = dataUrl(image.body, image.mediaType);
        if (url) {
          state.reference = { name: fileName, dataUrl: url, origin: "generated", galleryId: photo.id };
          context.emit({ type: "gallery_reference", id: photo.id, name: fileName });
        }
      }
    }
    const where = state.album ? `the album "${state.album.name}"` : "the gallery";
    const text = [
      `Generated ${saved.length} ${saved.length === 1 ? "image" : "images"} with ${model} and added ${saved.length === 1 ? "it" : "them"} to ${where}:`,
      ...saved.map((photo) => `- ${photo.name}`),
      reference ? `Grounded in the reference photo "${reference.name}".`
        : state.reference?.origin === "generated" && saved.some((photo) => photo.id === state.reference?.galleryId) ? `"${state.reference.name}" is now the reference photo: later images in this run are grounded in it.`
        : "No reference photo was used.",
      ...(typeof generated.cost === "number" ? [`Cost: $${generated.cost.toFixed(4)}`] : []),
    ].join("\n");
    const t = agentT(context);
    return ok(text, t("generateImage.saved", { count: saved.length }), prompt);
  },
};
