// The renderer replica of one shared document (map §7.1, plan M1.4).
//
// A replica holds one Y.Doc per sub-document (content, annotations, meta) and
// speaks protocol/local.ts with the host's DocHub over a MessagePort:
//
//   attach{stateVectors} → state × N, meta, status, [rejected…], [awareness]
//   then both sides send `update`s.
//
// Updates from the hub are applied with ReplicaOrigin.hub and never echoed.
// Local updates are queued with the provenance the bindings stored on their
// Y transaction and sent once per animation frame, so typing a word costs one
// message, not one per keystroke. The hub commits each update to SQLite
// before it acknowledges it with a status, so the queue is the only window in
// which an edit exists only in this window's memory; `flush()` closes it on
// pagehide.

import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import type { Provenance } from "../protocol/actor";
import { ReplicaOrigin, type DocMetaState, type HubToReplica, type ReplicaToHub, type SyncStatus } from "../protocol/local";
import { canWriteSubdoc, type Subdoc } from "../protocol/roles";
import { ContentKeys } from "../protocol/schema";
import { provenanceForTransaction } from "../bindings/codemirror";
import { provenanceOfOrigin } from "../bindings/tiptap-ytext";
import { getCollabBridge } from "../ui/bridge";

/** The sub-documents a file replica holds (the manifest has its own client). */
export const FILE_SUBDOCS: readonly Subdoc[] = ["content", "annotations", "meta"];

/**
 * The shape of a browser MessagePort this replica needs. Electron's renderer
 * MessagePort matches it; tests adapt the host's in-memory pair to it.
 */
export interface ReplicaMessagePort {
  postMessage(message: ReplicaToHub): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  /** Ports from `MessageChannel` deliver nothing until started. */
  start?(): void;
  close(): void;
}

export interface ReplicaRejection {
  subdoc: Subdoc;
  reason: string;
  /** The local text the server refused, for "Copy my unsynced text". */
  rejectedText: string;
}

export interface ReplicaSnapshot {
  /** The hub answered the attach (its first `status` arrived). */
  attached: boolean;
  meta: DocMetaState | null;
  status: SyncStatus | null;
  /** The latest rejection, until the user dismisses it. */
  rejection: ReplicaRejection | null;
  /** Set when the hub closed the document (deleted, hub shut down). */
  closed: string | null;
  error: string | null;
  /** Increases each time the content sub-document is rebuilt; editors rebind on change. */
  generation: number;
  /**
   * False from the moment the host process was lost until a replacement host
   * answered the re-attach and this window's edits were handed over again.
   * Edits made meanwhile stay in this window (see `hasUnconfirmedWork`).
   */
  hostConnected: boolean;
}

const LOCKED_STATES = new Set(["read-only", "access-changed"]);

/** True when only the sync status changed in a way that is not attachment or a lock. */
function statusOnlyChange(before: ReplicaSnapshot, after: ReplicaSnapshot): boolean {
  if (before.status === after.status) return false;
  if (before.attached !== after.attached || before.meta !== after.meta || before.rejection !== after.rejection ||
      before.closed !== after.closed || before.error !== after.error || before.generation !== after.generation ||
      before.hostConnected !== after.hostConnected) return false;
  return LOCKED_STATES.has(before.status?.state ?? "") === LOCKED_STATES.has(after.status?.state ?? "");
}

export interface ReplicaOptions {
  /** Schedules a flush of queued local updates. Defaults to the next animation frame (with a timer fallback). */
  schedule?: (flush: () => void) => void;
  /** Provenance for local updates whose transaction carries none. */
  defaultProvenance?: Provenance;
}

/** Origin for awareness updates applied from the hub, so they are not relayed back. */
const HUB_AWARENESS = "libera-collab:hub-awareness";
const FRAME_FALLBACK_MS = 50;

function defaultSchedule(flush: () => void) {
  // Hidden windows throttle animation frames to nothing; AI results and
  // background panes must still reach the hub promptly.
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    flush();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  setTimeout(run, FRAME_FALLBACK_MS);
}

function sameProvenance(left: Provenance | undefined, right: Provenance | undefined) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function isHubMessage(value: unknown): value is HubToReplica {
  return typeof value === "object" && value !== null && typeof (value as { t?: unknown }).t === "string";
}

interface QueuedUpdate {
  subdoc: Subdoc;
  update: Uint8Array;
  provenance?: Provenance;
}

export class CollabReplica {
  readonly awareness: Awareness;
  private readonly docs = new Map<Subdoc, Y.Doc>();
  private readonly docListeners = new Map<Subdoc, () => void>();
  private queue: QueuedUpdate[] = [];
  private flushScheduled = false;
  private sentAt = 0;
  private readonly schedule: (flush: () => void) => void;
  private readonly defaultProvenance: Provenance;
  private snapshot: ReplicaSnapshot = { attached: false, meta: null, status: null, rejection: null, closed: null, error: null, generation: 0, hostConnected: true };
  // Updates carry a per-port sequence number; the hub acknowledges it once the
  // update is in SQLite. Anything sent but not acknowledged may exist only in
  // this window's memory, so it counts as unconfirmed work.
  private sentSeq = 0;
  private ackedSeq = 0;
  // The port was replaced while work was unconfirmed (or edits were made while
  // detached): once the new hub answers the attach, this window's whole state
  // is sent as one update per sub-document. Yjs makes repeating that safe.
  private needsResync = false;
  private resyncPending = false;
  private readonly listeners = new Set<() => void>();
  /** Heard on every snapshot change, but not on acknowledgements (which change no snapshot field). */
  private readonly changeListeners = new Set<() => void>();
  private readonly durabilityListeners = new Set<() => void>();
  private readonly rebuildListeners = new Set<(subdoc: Subdoc) => void>();
  private readonly attachedWaiters: Array<() => void> = [];
  // Rejections already acted on: the hub repeats stored rejections on every
  // attach, and rebuilding again for those would loop.
  private readonly handledRejections = new Set<string>();
  private destroyed = false;
  private readonly onPortMessage = (event: { data: unknown }) => {
    if (isHubMessage(event.data)) this.receive(event.data);
  };

  constructor(readonly docId: string, private port: ReplicaMessagePort, options: ReplicaOptions = {}) {
    this.schedule = options.schedule ?? defaultSchedule;
    this.defaultProvenance = options.defaultProvenance ?? { source: "typing" };
    for (const subdoc of FILE_SUBDOCS) this.installDoc(subdoc, new Y.Doc());
    // Presence has its own Y.Doc: awareness takes its client id from it, and
    // that id must outlive a rebuilt content document.
    this.awareness = new Awareness(new Y.Doc());
    this.awareness.on("update", this.onAwarenessUpdate);
    port.addEventListener("message", this.onPortMessage);
    port.start?.();
    this.attach();
  }

  /* ---- Documents ------------------------------------------------------------ */

  doc(subdoc: Subdoc): Y.Doc {
    const doc = this.docs.get(subdoc);
    if (!doc) throw new Error(`A file replica has no ${subdoc} sub-document.`);
    return doc;
  }

  get content(): Y.Doc { return this.doc("content"); }
  get annotations(): Y.Doc { return this.doc("annotations"); }
  get meta(): Y.Doc { return this.doc("meta"); }
  /** The shared source text. Re-read after a rebuild: it is a new Y.Text then. */
  get ytext(): Y.Text { return this.content.getText(ContentKeys.source); }
  text(): string { return this.ytext.toString(); }

  getSnapshot = (): ReplicaSnapshot => this.snapshot;

  /** Preserve the last frame batch locally before making a deleted document read-only. */
  markDeleted(): void {
    if (this.snapshot.closed === "document-deleted") return;
    this.flush();
    this.publish({ closed: "document-deleted" });
  }

  /** Whether local content edits are allowed (role, schema and access permitting). */
  canEditContent(): boolean {
    const { meta, status, closed } = this.snapshot;
    if (this.destroyed || closed || !meta) return false;
    if (meta.readOnly || !canWriteSubdoc(meta.role, "content")) return false;
    return status?.state !== "read-only" && status?.state !== "access-changed";
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Like `subscribe`, without the wake-up for acknowledgements: only real snapshot changes. */
  subscribeChanges = (listener: () => void): (() => void) => {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  };

  /** Fires when everything sent so far has been acknowledged (the unconfirmed count may have dropped). */
  subscribeDurability = (listener: () => void): (() => void) => {
    this.durabilityListeners.add(listener);
    return () => { this.durabilityListeners.delete(listener); };
  };

  /** Called after a sub-document was replaced; bindings must rebind to the new Y.Doc. */
  onRebuild(listener: (subdoc: Subdoc) => void): () => void {
    this.rebuildListeners.add(listener);
    return () => { this.rebuildListeners.delete(listener); };
  }

  /** Resolves once the hub has answered the attach. */
  whenAttached(): Promise<void> {
    if (this.snapshot.attached) return Promise.resolve();
    return new Promise((resolve) => this.attachedWaiters.push(resolve));
  }

  dismissRejection(): void {
    if (this.snapshot.rejection) this.publish({ rejection: null });
  }

  /** Offers text this window could not record (the right to change the document was lost as it was typed) like text the server refused. */
  keepRefused(text: string): void {
    const kept = this.snapshot.rejection?.rejectedText;
    this.publish({ rejection: { subdoc: "annotations", reason: this.snapshot.rejection?.reason ?? "", rejectedText: kept ? `${kept}\n${text}` : text } });
  }

  /** The host is gone: what was typed since is only in this window. */
  get awaitsHost(): boolean { return this.resyncPending; }

  private publish(patch: Partial<ReplicaSnapshot>) {
    const before = this.snapshot;
    this.snapshot = { ...before, ...patch };
    for (const listener of [...this.listeners]) listener();
    // The registry turns change listeners into a window-wide re-render, so they
    // only hear what binding, attachment and document replacement depend on.
    // Sync status (phase, pending count, server ack) goes to `subscribe` only.
    if (!statusOnlyChange(before, this.snapshot)) for (const listener of [...this.changeListeners]) listener();
  }

  private installDoc(subdoc: Subdoc, doc: Y.Doc) {
    const onUpdate = (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
      if (origin === ReplicaOrigin.hub || this.destroyed) return;
      // Read now: the CodeMirror binding reuses one origin object, but `meta`
      // is fixed per transaction. The Visual bridge carries its provenance on
      // its origin instead.
      const provenance = provenanceForTransaction(transaction) ?? provenanceOfOrigin(origin) ?? (subdoc === "content" ? this.defaultProvenance : undefined);
      this.enqueue({ subdoc, update, ...(provenance ? { provenance } : {}) });
    };
    doc.on("update", onUpdate);
    this.docs.set(subdoc, doc);
    this.docListeners.set(subdoc, () => doc.off("update", onUpdate));
  }

  /* ---- Outgoing --------------------------------------------------------------- */

  private post(message: ReplicaToHub) {
    if (this.destroyed && message.t !== "detach") return;
    try {
      this.port.postMessage(message);
    } catch (error) {
      this.publish({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  private attach() {
    const stateVectors: Partial<Record<Subdoc, Uint8Array>> = {};
    for (const [subdoc, doc] of this.docs) stateVectors[subdoc] = Y.encodeStateVector(doc);
    this.post({ t: "attach", docId: this.docId, stateVectors });
  }

  private enqueue(entry: QueuedUpdate) {
    this.queue.push(entry);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.schedule(() => this.flush());
  }

  /**
   * When this replica last sent the hub a local update (0: never). A status
   * whose last server acknowledgement is older may predate that update: the
   * hub's "nothing pending" can still be in flight from before it.
   */
  get lastSentAt(): number {
    return this.sentAt;
  }

  /**
   * The hub has nothing pending, and the server acknowledged something after
   * this replica's last update: what this window sent has reached the server.
   */
  syncedSinceLastSend(): boolean {
    const status = this.snapshot.status;
    return status?.pending === 0 && (this.sentAt === 0 || (status.lastAckAt ?? 0) >= this.sentAt);
  }

  /** Sends every queued local update now (also called on pagehide and before detach). */
  flush(): void {
    this.flushScheduled = false;
    if (!this.queue.length || this.snapshot.closed) {
      this.queue = [];
      return;
    }
    // The port belongs to a dead host: keep the edits queued; the resync after
    // re-attaching sends them.
    if (this.resyncPending) return;
    const queued = this.queue;
    this.queue = [];
    // Consecutive updates of one sub-document with the same provenance merge
    // into one message; a change of provenance starts a new one, so the hub
    // records an AI edit apart from the typing around it.
    let index = 0;
    while (index < queued.length) {
      const first = queued[index];
      const group = [first.update];
      let next = index + 1;
      while (next < queued.length && queued[next].subdoc === first.subdoc && sameProvenance(queued[next].provenance, first.provenance)) {
        group.push(queued[next].update);
        next += 1;
      }
      const update = group.length === 1 ? group[0] : Y.mergeUpdates(group);
      this.sentAt = Date.now();
      this.post({ t: "update", docId: this.docId, subdoc: first.subdoc, update, ...(first.provenance ? { provenance: first.provenance } : {}), seq: ++this.sentSeq });
      index = next;
    }
  }

  private onAwarenessUpdate = (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === HUB_AWARENESS) return;
    const clients = [...change.added, ...change.updated, ...change.removed];
    if (!clients.length) return;
    this.post({ t: "awareness", docId: this.docId, update: encodeAwarenessUpdate(this.awareness, clients) });
  };

  /* ---- Incoming --------------------------------------------------------------- */

  private receive(message: HubToReplica) {
    if (this.destroyed || message.docId !== this.docId) return;
    switch (message.t) {
      case "state":
      case "update": {
        const doc = this.docs.get(message.subdoc);
        if (!doc) return;
        try {
          Y.applyUpdate(doc, message.update, ReplicaOrigin.hub);
        } catch (error) {
          this.publish({ error: `Invalid update from the host: ${String(error)}` });
        }
        return;
      }
      case "awareness":
        try {
          applyAwarenessUpdate(this.awareness, message.update, HUB_AWARENESS);
        } catch {
          // Presence is best effort; a malformed state is dropped.
        }
        return;
      case "meta":
        this.publish({ meta: message.meta });
        return;
      case "status": {
        const firstStatus = !this.snapshot.attached;
        this.publish({ status: message.status, attached: true });
        if (firstStatus) for (const resolve of this.attachedWaiters.splice(0)) resolve();
        if (this.resyncPending) this.completeReattach();
        return;
      }
      case "ack":
        // Until the resync completes, the unsaved state stays: an ack for an
        // update sent after a dropped one would otherwise cover it.
        if (this.resyncPending) return;
        if (message.seq > this.ackedSeq) this.ackedSeq = Math.min(message.seq, this.sentSeq);
        // Observers of the unsaved count learn that everything is confirmed now.
        // No snapshot field changed, so the snapshot keeps its identity and the
        // registry version is not bumped.
        if (this.ackedSeq >= this.sentSeq && !this.queue.length) {
          for (const listener of [...this.listeners]) listener();
          for (const listener of [...this.durabilityListeners]) listener();
        }
        return;
      case "resync":
        // The hub dropped part of an update: keep the unsaved state, attach
        // again and send back what the hub lacks (completeReattach).
        this.needsResync = true;
        if (!this.resyncPending) {
          this.resyncPending = true;
          this.attach();
        }
        return;
      case "rejected":
        this.handleRejected(message.subdoc, message.reason, message.rejectedText ?? "");
        return;
      case "closed":
        if (message.reason === "document-deleted") {
          this.markDeleted();
          return;
        }
        this.queue = [];
        this.publish({ closed: message.reason });
        return;
      case "error":
        this.publish({ error: message.message });
        return;
    }
  }

  /**
   * The server refused an update and the hub rolled the sub-document back
   * (plan M1.8). Local state for it is now garbage: replace the Y.Doc, drop
   * its queued updates, tell bindings to rebind, and attach again so the hub
   * sends its (reloaded) state. The refused text stays for the banner.
   */
  private handleRejected(subdoc: Subdoc, reason: string, rejectedText: string) {
    const rejection: ReplicaRejection = { subdoc, reason, rejectedText };
    const key = JSON.stringify(rejection);
    if (this.handledRejections.has(key) || !this.docs.has(subdoc)) {
      this.publish({ rejection });
      return;
    }
    this.handledRejections.add(key);
    this.queue = this.queue.filter((entry) => entry.subdoc !== subdoc);
    this.docListeners.get(subdoc)?.();
    const old = this.docs.get(subdoc);
    this.installDoc(subdoc, new Y.Doc());
    old?.destroy();
    this.publish({ rejection, generation: subdoc === "content" ? this.snapshot.generation + 1 : this.snapshot.generation });
    for (const listener of [...this.rebuildListeners]) listener(subdoc);
    this.attach();
  }

  /* ---- Lifecycle ---------------------------------------------------------------- */

  get isDestroyed(): boolean { return this.destroyed; }

  /**
   * Edits that the host has not confirmed as saved: queued, sent but not yet
   * acknowledged, or waiting for a lost host to be replaced. A window must not
   * close or update while this is true.
   */
  hasUnconfirmedWork(): boolean {
    if (this.destroyed || this.snapshot.closed) return false;
    return this.queue.length > 0 || this.ackedSeq < this.sentSeq || this.needsResync || this.resyncPending;
  }

  /** The host process died: stop posting to its port and count the tab as unsaved until `rebind`. */
  hostLost(): void {
    if (this.destroyed || this.resyncPending) return;
    this.resyncPending = true;
    this.needsResync = this.needsResync || this.ackedSeq < this.sentSeq;
    this.publish({ hostConnected: false });
  }

  /**
   * Re-attaches to a replacement host over a fresh `port` (the old one belongs
   * to a dead process). The hub answers with what this window lacks; once its
   * status arrives, everything this window holds that the hub may lack is sent
   * back (completeReattach).
   */
  rebind(port: ReplicaMessagePort): void {
    if (this.destroyed) {
      try { port.close(); } catch { /* already closed */ }
      return;
    }
    this.port.removeEventListener("message", this.onPortMessage);
    try { this.port.close(); } catch { /* the old process is gone */ }
    this.port = port;
    this.needsResync = this.needsResync || this.ackedSeq < this.sentSeq;
    this.resyncPending = true;
    // Sequence numbers are per port.
    this.sentSeq = 0;
    this.ackedSeq = 0;
    if (this.snapshot.hostConnected) this.publish({ hostConnected: false });
    port.addEventListener("message", this.onPortMessage);
    port.start?.();
    this.attach();
  }

  private completeReattach() {
    this.resyncPending = false;
    const resync = this.needsResync || this.queue.length > 0;
    this.needsResync = false;
    // Queued edits first, so they keep their provenance; the full state after
    // them carries whatever else the old host never persisted.
    this.flush();
    if (resync) {
      for (const [subdoc, doc] of this.docs) {
        this.sentAt = Date.now();
        this.post({ t: "update", docId: this.docId, subdoc, update: Y.encodeStateAsUpdate(doc), seq: ++this.sentSeq });
      }
    }
    // The new hub has not heard this window's presence.
    if (this.awareness.getLocalState() !== null) this.post({ t: "awareness", docId: this.docId, update: encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]) });
    this.publish({ hostConnected: true });
  }

  /** Sends what is queued, withdraws this window's presence, detaches and closes the port. */
  destroy(): void {
    if (this.destroyed) return;
    this.flush();
    if (this.awareness.getLocalState() !== null) removeAwarenessStates(this.awareness, [this.awareness.clientID], "local");
    this.destroyed = true;
    this.post({ t: "detach", docId: this.docId });
    this.port.removeEventListener("message", this.onPortMessage);
    try { this.port.close(); } catch { /* already closed */ }
    this.awareness.off("update", this.onAwarenessUpdate);
    this.awareness.destroy();
    for (const unsubscribe of this.docListeners.values()) unsubscribe();
    for (const doc of this.docs.values()) doc.destroy();
    this.listeners.clear();
    this.changeListeners.clear();
    this.durabilityListeners.clear();
    this.rebuildListeners.clear();
  }
}

/** Opens a replica of `docId` over `port` and attaches it to the hub. */
export function openReplica(docId: string, port: ReplicaMessagePort, options?: ReplicaOptions): CollabReplica {
  return new CollabReplica(docId, port, options);
}

/** Whether live documents can be attached in this window (`window.liberaCollab` exists unless collaboration is turned off with LIBERA_COLLAB=0). */
export function isLiveCollabAvailable(): boolean {
  return getCollabBridge() !== null;
}

/**
 * Opens a replica through `window.liberaCollab.attach` (Electron's preload).
 * Resolves to null when the bridge is missing: collaboration is off in this
 * window and the file behaves like any other.
 */
export async function attachShared(docId: string, options?: ReplicaOptions): Promise<CollabReplica | null> {
  const bridge = getCollabBridge();
  if (!bridge) return null;
  const port = await bridge.attach(docId);
  return openReplica(docId, port as unknown as ReplicaMessagePort, options);
}
