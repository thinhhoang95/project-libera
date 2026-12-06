import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/api";
import { getNotebookNode, getTree, toStorageError } from "@/lib/storage";
import { attachSharedFileIds } from "@/lib/collab/tree-file-ids";
import { listSharedEntries } from "@/lib/collab/shared-writes";
import { sharedNotebookMarker } from "@/lib/collab/shared-notebook";
import { applyPendingRootTransitions, type RootRebindOutcome } from "@/lib/storage/root-transitions";
import { drainSharedRecordTransitionsIfPending } from "@/lib/storage/shared-record-follow";

export const runtime = "nodejs";

const isShared = (notebook: string) => Boolean(sharedNotebookMarker(notebook)?.projectId);

/** A shared notebook's tree loaded: apply moves its records have not followed yet. Asks the host only when something may be pending, and never delays the tree. */
const followRecordsInBackground = (names: string[]) => {
  for (const name of names) if (isShared(name)) void drainSharedRecordTransitionsIfPending(name).catch(() => undefined);
};

/** What a rebind's address rewrites did, in the shape a notebook rename's response has (`links`, `unfinished`), so the client updates open drafts and undo baselines the same way. */
function rebindFields(outcome: RootRebindOutcome | undefined) {
  if (!outcome) return {};
  const { links, unfinished, moved } = outcome;
  return {
    ...(moved.length ? { rebindMoved: moved } : {}),
    ...(links.rewritten.length || links.skipped.length || links.unchecked.length ? { links } : {}),
    ...(unfinished.length ? { unfinished: [{ step: "links" as const, status: "failed" as const, message: unfinished.join("; ") }] } : {}),
  };
}

export async function GET(request: NextRequest) {
  const authError = requireAuth(request);

  if (authError) {
    return authError;
  }

  try {
    const includeArchive = request.nextUrl.searchParams.get("includeArchive") === "true";
    // One notebook, without the library-wide upkeep: what a shared edit refreshes.
    const notebookName = request.nextUrl.searchParams.get("notebook");
    if (notebookName) {
      // A rebind of a shared notebook's renamed folder is applied here too, as the unscoped tree does.
      const rebound = await applyPendingRootTransitions().catch(() => undefined);
      const notebook = await getNotebookNode(notebookName, { includeArchive });
      if (notebook) await attachSharedFileIds([notebook], listSharedEntries, isShared);
      followRecordsInBackground([notebookName]);
      return NextResponse.json({ notebook, ...rebindFields(rebound) });
    }
    // A shared notebook the host rebound to a renamed folder: its records follow before the tree is read.
    const rebound = await applyPendingRootTransitions().catch(() => undefined);
    const tree = await getTree({
      includeArchive,
      maintenance: request.nextUrl.searchParams.get("maintenance") === "throttled" ? "throttled" : "always",
    });
    await attachSharedFileIds(tree.notebooks, listSharedEntries, isShared);
    followRecordsInBackground(tree.notebooks.map((notebook) => notebook.name));
    return NextResponse.json({ ...tree, ...rebindFields(rebound) });
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json({ error: storageError.message }, { status: storageError.status });
  }
}
