"use client";

// The strip above a shared tab's editor: the durability pill in place of the
// unsaved-changes dot (map §6), the people in the document with follow and
// quiet mode, and the banners for rejected edits, changed access and newer
// documents (plan M1.6, M1.8, M1.9), and the "Suggesting" toggle of the
// CodeMirror editors (plan M3.2; a commenter's is always on). Markdown tabs
// show the status controls in the document status bar (SharedTabStatus) and
// keep only the banners here.

import { Eye, Lock, MessageSquarePlus, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { AccessChangedBanner, CollabStatusPill, PresenceAvatars, RejectedEditBanner } from "@/components/libera/collab";
import { syncWording } from "../ui/wording";
import type { SyncStatus } from "../protocol/local";
import { getSharedDocRegistry, type SharedDocSession } from "../client/registry";
import type { ReplicaSnapshot } from "../client/replica";
import { editorControllerFor } from "./react-codemirror";
import { useSharedPresence } from "./react-shared-tabs";

const LOADING_STATUS: SyncStatus = { state: "loading", pending: 0, oldestPendingAgeMs: 0, lastAckAt: null, connected: false };
export const REVEAL_MS = 4000;

/** Saves `text` as a file outside the shared notebook (the Export of the access-changed banner). */
export function downloadText(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The read-only banner a shared tab needs, from its replica state (a rejection banner can show beside it). */
export function sharedBannerKind(snapshot: ReplicaSnapshot | null): "access-changed" | "update-required" | "deleted" | null {
  if (!snapshot) return null;
  if (snapshot.closed === "document-deleted" || snapshot.meta?.readOnlyReason === "document-deleted") return "deleted";
  if (snapshot.status?.state === "access-changed" || snapshot.meta?.readOnlyReason === "access-revoked") return "access-changed";
  if (snapshot.status?.state === "read-only" || snapshot.meta?.readOnlyReason === "schema-newer") return "update-required";
  return null;
}

export interface SharedTabChromeProps {
  tabId: string;
  fileName: string;
  session: SharedDocSession;
  snapshot: ReplicaSnapshot | null;
  /** Shown when the tab asked for an editor that shared notes cannot use yet. */
  notice?: string;
  /** The status controls are in the document status bar: show only the banners. */
  statusInStatusBar?: boolean;
}

export interface SharedTabStatusProps {
  tabId: string;
  session: SharedDocSession;
  snapshot: ReplicaSnapshot | null;
  notice?: string;
  /** "above" when the controls sit at the bottom of the window, in the status bar. */
  placement?: "below" | "above";
}

/** The sync pill, access note, Suggesting toggle and people of a shared tab. */
export function SharedTabStatus({ tabId, session, snapshot, notice, placement = "below" }: SharedTabStatusProps) {
  const { replica } = session;
  const controller = editorControllerFor(replica);
  const controls = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const users = useSharedPresence(session);
  const pillRef = useRef<HTMLDivElement>(null);
  const [revealedAt, setRevealedAt] = useState<number | null>(null);
  const [revealPosition, setRevealPosition] = useState<{ left: number; bottom: number } | null>(null);

  // Cmd/Ctrl+S on a shared tab: there is nothing to save, so say where the edits are.
  useEffect(() => getSharedDocRegistry().onRevealStatus((target) => {
    if (target === tabId) setRevealedAt(Date.now());
  }), [tabId]);
  useEffect(() => {
    if (revealedAt === null) return;
    // Above the pill, the popover is fixed so a scrolling status bar does not clip it.
    const bounds = placement === "above" ? pillRef.current?.getBoundingClientRect() : undefined;
    setRevealPosition(bounds ? { left: Math.max(8, Math.min(bounds.left, window.innerWidth - 296)), bottom: window.innerHeight - bounds.top + 4 } : null);
    const timer = setTimeout(() => setRevealedAt(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealedAt, placement]);

  const t = useTranslations("lib.collab.bindings.reactSharedChrome");
  const tWording = useTranslations("lib.collab.ui.wording");
  const status = snapshot?.status ?? LOADING_STATUS;
  const wording = syncWording(status, undefined, tWording);
  const banner = sharedBannerKind(snapshot);
  const role = snapshot?.meta?.role;
  const roleReadOnly = !!role && (role === "viewer" || role === "commenter") && banner === null;

  return (
    <>
      <div ref={pillRef} className="relative shrink-0" data-shared-doc={session.docId}>
        <CollabStatusPill status={status} tooltipPlacement={placement} />
        {revealedAt !== null ? (
          <div
            className={`libera-collab-popover z-50 w-72 max-w-[calc(100vw-16px)] whitespace-normal break-words rounded-md border border-border bg-card px-2.5 py-1.5 text-xs leading-relaxed shadow-lg ${revealPosition ? "fixed" : "absolute left-0 top-full mt-1"}`}
            role="status"
            style={revealPosition ?? undefined}
          >
            <span className="block font-semibold">{wording.label}</span>
            <span className="block text-muted-foreground">{t("savesAsYouType", { detail: wording.detail })}</span>
          </div>
        ) : null}
      </div>
      {roleReadOnly ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <Lock aria-hidden className="h-3.5 w-3.5" />
          {role === "commenter" ? t("commenterNote") : t("viewOnly")}
        </span>
      ) : null}
      {controls.display === "edited" ? (
        <button
          type="button"
          className="libera-collab-edited-preview inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium"
          title={t("previewingEditedTitle")}
          onClick={() => controller.setDisplay("changes")}
        >
          <Eye aria-hidden className="h-3.5 w-3.5" />
          {t("previewingEdited")}
          <X aria-hidden className="h-3 w-3" />
        </button>
      ) : null}
      {controls.canSuggest ? (
        <button
          type="button"
          className="libera-collab-suggesting-toggle inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs font-medium aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:opacity-80"
          aria-pressed={controls.suggesting}
          disabled={controls.suggestForced}
          title={controls.suggestForced ? t("suggestForcedTitle") : controls.suggesting ? t("suggestingOnTitle") : t("suggestingOffTitle")}
          onClick={() => controller.setSuggesting(!controls.suggesting)}
        >
          <MessageSquarePlus aria-hidden className="h-3.5 w-3.5" />
          {t("suggesting")}
        </button>
      ) : null}
      {notice ? <span className="truncate text-xs text-muted-foreground">{notice}</span> : null}
      <PresenceAvatars
        className={placement === "above" ? "shrink-0" : "ml-auto"}
        popoverPlacement={placement}
        users={users.map((user) => ({ clientId: user.clientId, name: user.name, color: user.color, section: user.section?.title }))}
        followingClientId={controls.followingClientId}
        onFollow={controls.views ? (clientId) => {
          if (controls.followingClientId === clientId) controller.stopFollowing();
          else controller.follow(Number(clientId));
        } : undefined}
        quiet={controls.views ? controls.quiet : undefined}
        onQuietChange={controls.views ? (quiet) => controller.setQuiet(quiet) : undefined}
      />
    </>
  );
}

export function SharedTabChrome({ tabId, fileName, session, snapshot, notice, statusInStatusBar = false }: SharedTabChromeProps) {
  const { replica } = session;
  const t = useTranslations("lib.collab.bindings.reactSharedChrome");
  const tWording = useTranslations("lib.collab.ui.wording");
  const [dismissedAccess, setDismissedAccess] = useState(false);
  const banner = sharedBannerKind(snapshot);
  const showAccessBanner = banner === "access-changed" && !dismissedAccess;

  if (statusInStatusBar && !showAccessBanner && banner !== "deleted" && banner !== "update-required" && !snapshot?.rejection) {
    return null;
  }

  return (
    <div className="libera-shared-tab-chrome flex shrink-0 flex-col gap-1.5 border-b border-border bg-card px-3 py-1.5" data-shared-doc={session.docId}>
      {statusInStatusBar ? null : (
        <div className="flex min-w-0 items-center gap-2">
          <SharedTabStatus tabId={tabId} session={session} snapshot={snapshot} notice={notice} />
        </div>
      )}
      {showAccessBanner ? (
        <AccessChangedBanner
          onExport={() => downloadText(fileName, replica.text())}
          onDismiss={() => setDismissedAccess(true)}
        />
      ) : null}
      {banner === "deleted" ? (
        <div className="libera-collab-tone flex items-center gap-2 rounded-lg px-3 py-2 text-sm" data-tone="warn" role="alert">
          <Lock aria-hidden className="h-4 w-4 shrink-0" />
          <p className="flex-1">{t("fileDeleted")}</p>
          <button type="button" className="shrink-0 underline" onClick={() => downloadText(fileName, replica.text())}>{t("exportText")}</button>
        </div>
      ) : null}
      {banner === "update-required" ? (
        <div className="libera-collab-tone flex items-start gap-2 rounded-lg px-3 py-2 text-sm" data-tone="danger" role="alert">
          <Lock aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">{t("updateRequired")}</p>
            <p className="text-xs opacity-80">{syncWording({ ...(snapshot?.status ?? LOADING_STATUS), state: "read-only" }, undefined, tWording).detail}</p>
          </div>
        </div>
      ) : null}
      {snapshot?.rejection ? (
        <RejectedEditBanner
          rejectedText={snapshot.rejection.rejectedText}
          reason={snapshot.rejection.reason}
          onDismiss={() => replica.dismissRejection()}
        />
      ) : null}
    </div>
  );
}
