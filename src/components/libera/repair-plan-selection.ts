import type { RepairMove, RepairPlan } from "@/lib/storage/repair";

// Which pairs of a repair plan Try to fix applies. A pair that rests on the
// file's name alone may be a different file of that name, so it is never
// selected for the person: it is applied only when confirmed pair by pair.
// Pure, so the dialog and the tests use the same rule.

/** Pairs that rest on the name alone. */
export const nameOnlyMoves = (plan: Pick<RepairPlan, "moves">): RepairMove[] => plan.moves.filter((move) => move.evidence === "name");

/** The pairs to apply: every identity match, and the name-only pairs the person confirmed. */
export const movesToApply = (plan: Pick<RepairPlan, "moves">, confirmed: ReadonlySet<string>): RepairMove[] =>
  plan.moves.filter((move) => move.evidence !== "name" || confirmed.has(move.from));
