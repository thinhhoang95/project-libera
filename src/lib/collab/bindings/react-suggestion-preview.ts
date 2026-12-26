"use client";

// What a shared document's editors show, for the React side: their controls,
// and the edited file while they show that: in the Suggestions tab's "edited"
// display, and in Visual while suggesting.

import { useSyncExternalStore } from "react";
import type { SharedDocSession } from "../client/registry";
import type { EditedText } from "../suggestions/edited-text";
import { editorControllerFor, type SharedEditorSnapshot } from "./react-codemirror";
import { SHARED_MIRROR_DELAY_MS } from "./react-shared-tabs";

const noopSubscribe = () => () => {};
const nothing = () => null;

/** The editor controls of a shared document (Suggesting, display mode, …), or null without one. */
export function useSharedEditorControls(session: SharedDocSession | null): SharedEditorSnapshot | null {
  const controller = session ? editorControllerFor(session.replica) : null;
  return useSyncExternalStore<SharedEditorSnapshot | null>(controller?.subscribe ?? noopSubscribe, controller?.getSnapshot ?? nothing, nothing);
}

interface Mirror {
  subscribe(listener: () => void): () => void;
  getSnapshot(): string;
}

const mirrors = new WeakMap<EditedText, Mirror>();

/** A copy of the edited file that follows it at the pace of the shared text's own mirror. */
function mirrorOf(text: EditedText): Mirror {
  const existing = mirrors.get(text);
  if (existing) return existing;
  const listeners = new Set<() => void>();
  let shown = text.text();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const update = () => {
    timer = null;
    shown = text.text();
    for (const listener of [...listeners]) listener();
  };
  const schedule = () => { timer ??= setTimeout(update, SHARED_MIRROR_DELAY_MS); };
  const mirror: Mirror = {
    subscribe(listener) {
      if (!listeners.size) {
        text.ytext.observe(schedule);
        if (shown !== text.text()) schedule();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        text.ytext.unobserve(schedule);
        if (timer) clearTimeout(timer);
        timer = null;
      };
    },
    getSnapshot: () => shown,
  };
  mirrors.set(text, mirror);
  return mirror;
}

/** The edited file while the document's editors show it, otherwise null. */
export function useEditedPreviewText(session: SharedDocSession | null): string | null {
  // Read for its updates: the controls change whenever what the editors show does.
  const controls = useSharedEditorControls(session);
  const text = session && controls ? editorControllerFor(session.replica).shown : null;
  const mirror = text ? mirrorOf(text) : null;
  return useSyncExternalStore<string | null>(mirror?.subscribe ?? noopSubscribe, mirror?.getSnapshot ?? nothing, nothing);
}
