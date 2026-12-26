// Two people typing in one suggestion at the same moment.
//
// A suggestion is one value in the annotations map, so of two versions written
// without knowledge of each other Yjs keeps one, the same for everyone. The
// window whose version went puts its changes into the one that stayed: every
// version names the one it was made from (`Item.origin`), which tells an edit
// made at the same time from one made on top of this one.

import * as Y from "yjs";
import type { SuggestionRecord } from "../protocol/schema";
import { applyTextOps, diffText, rebaseOps } from "../bindings/tiptap-text-diff";

/** Versions remembered per suggestion: enough for the edits still on their way. */
const KEPT_VERSIONS = 200;

interface Version {
  id: Y.ID;
  text: string;
  local: boolean;
}

const sameId = (a: Y.ID | null | undefined, b: Y.ID | null | undefined) => !!a && !!b && a.client === b.client && a.clock === b.clock;

/** Index in `list` of the version `item` was made from, directly or through versions that arrived with it and were never seen here; -1 when unknown. */
function baseOf(doc: Y.Doc, list: readonly Version[], item: Y.Item): number {
  for (let id = item.origin; id;) {
    const { client, clock } = id;
    const struct: Y.Item | Y.GC = Y.getItem(doc.store, id);
    // Replaced versions typed in a row are kept as one run of ids.
    const known = list.findLastIndex((version) => version.id.client === client && version.id.clock <= clock && version.id.clock >= struct.id.clock);
    if (known >= 0) return known;
    id = struct instanceof Y.Item ? struct.origin : null;
  }
  return -1;
}

const textOf = (value: unknown) => {
  const text = (value as SuggestionRecord | undefined)?.replacement;
  return typeof text === "string" ? text : null;
};

/**
 * Watches `map` and calls `merge` with the text that holds both edits when
 * another window's version replaced this window's. Returns the stop function.
 */
export function mergeConcurrentEdits(map: Y.Map<SuggestionRecord>, merge: (id: string, theirs: SuggestionRecord, text: string) => void): () => void {
  const versions = new Map<string, Version[]>();
  const remember = (key: string, local: boolean) => {
    const item = map._map.get(key), text = item && !item.deleted ? textOf(map.get(key)) : null;
    if (!item || text === null) { versions.delete(key); return; }
    const list = versions.get(key) ?? [];
    if (!sameId(list.at(-1)?.id, item.id)) list.push({ id: item.id, text, local });
    if (list.length > KEPT_VERSIONS) list.shift();
    versions.set(key, list);
  };
  for (const key of map.keys()) remember(key, false);
  const observe = (event: Y.YMapEvent<SuggestionRecord>, transaction: Y.Transaction) => {
    const conflicts: { key: string; text: string }[] = [];
    for (const key of event.keysChanged as Set<string>) {
      const list = versions.get(key), mine = list?.at(-1);
      remember(key, transaction.local);
      const item = map._map.get(key), theirs = item && !item.deleted ? textOf(map.get(key)) : null;
      if (transaction.local || !item || theirs === null || !mine?.local) continue;
      const base = baseOf(transaction.doc, list!, item);
      // Made on top of this window's version, or on one that is not known any more.
      if (base < 0 || list![base] === mine) continue;
      const from = list![base].text;
      // Only what this window wrote since then was lost.
      if (!list!.slice(base + 1).some((version) => version.local) || mine.text === from || mine.text === theirs) continue;
      const text = applyTextOps(theirs, rebaseOps(diffText(from, mine.text), diffText(from, theirs)));
      if (text !== theirs) conflicts.push({ key, text });
    }
    if (!conflicts.length) return;
    // After the update being applied: this writes to the same document.
    queueMicrotask(() => {
      for (const { key, text } of conflicts) {
        const theirs = map.get(key);
        if (theirs) merge(key, theirs, text);
      }
    });
  };
  map.observe(observe);
  return () => map.unobserve(observe);
}
