export function embedBundlePrefix(url: string | undefined, appUrl: string): string | null;
export function embedFrameNavigationAllowed(
  navigation: { frameUrl?: string; initiatorUrl?: string; targetUrl: string },
  appUrl: string,
): boolean;
export function embedPopupAction(popup: { url: string; referrerUrl?: string }, appUrl: string): "external" | "deny" | null;
