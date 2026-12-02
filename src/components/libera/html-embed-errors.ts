// The embed routes' stable refusal codes (storage/html-embeds.ts, htmlEmbedError)
// and the `htmlEmbed` messages that word them. api-client.ts puts the route's
// `code` on the error as `clientCode`, and its `params` as `clientParams`.

const EMBED_ERROR_KEYS: Record<string, string> = {
  htmlEmbedTooManyFiles: "errorTooManyFiles",
  htmlEmbedTooLarge: "errorTooLarge",
  htmlEmbedNoPage: "errorNoPage",
  htmlEmbedUntitled: "errorUntitled",
  htmlEmbedShared: "errorShared",
  htmlEmbedPageMissing: "errorPageMissing",
  htmlEmbedInvalidAddress: "errorInvalidAddress",
  htmlEmbedCaseClash: "errorCaseClash",
  // A page pasted into a shared notebook from elsewhere (the clipboard copy is refused there as a drop is).
  htmlEmbedSharedCopy: "errorShared",
};

/** The `htmlEmbed` message key and values for an embed route's refusal, or null for any other error (its own message is shown). */
export function htmlEmbedErrorInfo(error: unknown): { key: string; values: Record<string, string | number> } | null {
  const { clientCode, clientParams } = (error ?? {}) as { clientCode?: unknown; clientParams?: unknown };
  const key = typeof clientCode === "string" ? EMBED_ERROR_KEYS[clientCode] : undefined;
  if (!key) return null;
  return { key, values: clientParams && typeof clientParams === "object" ? (clientParams as Record<string, string | number>) : {} };
}
