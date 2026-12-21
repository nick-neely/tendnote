import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";

/**
 * What placing and lifting the Service-Wide Hold touch (#634): its records and
 * the proxy's Redis copy of them (ADR 0271), nothing else. The hold takes
 * effect because the proxy reads that copy and the recovery cron and every
 * queue consumer read the open record, so no session, subscription, or account
 * is changed by placing it, and lifting it restores exactly what was.
 */
export type ServiceWideHoldDependencies = {
  /** Writes the record's current state to the proxy's copy. */
  publishHoldCopy: () => Promise<void>;
  findOpenServiceWideHold: () => Promise<ServiceWideHold | null>;
  recordServiceWideHold: (input: { reason: string; placedAt: Date }) => Promise<ServiceWideHold>;
  liftServiceWideHold: (input: { at: Date }) => Promise<ServiceWideHold | null>;
};

/**
 * Place the Service-Wide Hold. Once the record and the proxy's copy are
 * written, the product goes offline for every account within the proxy's
 * re-read interval, leaving only the Stripe webhook receiver, and export,
 * deletion, and background work wait. Running it again while a hold is open
 * changes nothing in the record and says so; the open hold keeps its original
 * reason and time.
 */
export async function placeServiceWideHold(
  deps: ServiceWideHoldDependencies,
  input: { reason: string; now?: Date },
): Promise<{ holdId: string; placedAt: Date; alreadyHeld: boolean }> {
  const reason = input.reason.trim();
  if (!reason) throw new Error("A Service-Wide Hold needs a reason.");

  const open = await deps.findOpenServiceWideHold();
  const result = open
    ? { holdId: open.id, placedAt: open.placedAt, alreadyHeld: true }
    : await deps
        .recordServiceWideHold({ reason, placedAt: input.now ?? new Date() })
        .then((hold) => ({ holdId: hold.id, placedAt: hold.placedAt, alreadyHeld: false }));
  await publishCopyOrExplain(deps);
  return result;
}

/**
 * Lift the Service-Wide Hold, the audited transition back to service. The
 * product returns within the proxy's re-read interval, the next cron pass
 * resumes the waiting work, and every waiting deletion intent's alert clock
 * starts from this lift. Refused when no hold is open.
 */
export async function liftServiceWideHold(
  deps: ServiceWideHoldDependencies,
  input: { now?: Date } = {},
): Promise<{ holdId: string; placedAt: Date; liftedAt: Date }> {
  const lifted = await deps.liftServiceWideHold({ at: input.now ?? new Date() });
  // Also when nothing was open: a copy left saying "held" is put right.
  await publishCopyOrExplain(deps);
  if (!lifted?.liftedAt) throw new Error("No Service-Wide Hold is in force.");
  return { holdId: lifted.id, placedAt: lifted.placedAt, liftedAt: lifted.liftedAt };
}

/**
 * The copy is written after the record, so a failure here leaves the record
 * right and the proxy behind it. The operator is sent to `sync`, not to the
 * same command again: by then another operator may have placed or lifted a
 * hold, and repeating a place or lift would undo that decision.
 */
async function publishCopyOrExplain(deps: ServiceWideHoldDependencies): Promise<void> {
  try {
    await deps.publishHoldCopy();
  } catch (error) {
    throw new Error(
      `The hold record is updated, but the proxy's copy in Redis is not (${
        error instanceof Error ? error.message : String(error)
      }). Run \`service-hold sync\` to rewrite the copy from the record.`,
    );
  }
}

/**
 * Rewrite the proxy's copy from the record, placing and lifting nothing: the
 * repair after a copy write failed or a command was interrupted, and the step
 * after a database restore. Only reads the record, so it also works on a
 * database that is read-only.
 */
async function syncServiceWideHoldCopy(
  deps: ServiceWideHoldDependencies,
): Promise<{ copy: "rewritten" }> {
  await publishCopyOrExplain(deps);
  return { copy: "rewritten" };
}

const SERVICE_HOLD_USAGE = `Usage:
  service-hold place <reason>
  service-hold lift
  service-hold sync`;

/** One hold command from the CLI's arguments; anything else is refused with the usage. */
export function runServiceHoldCommand(
  deps: ServiceWideHoldDependencies,
  [action, ...rest]: readonly string[],
): Promise<unknown> {
  if (action === "place" && rest.length > 0) {
    return placeServiceWideHold(deps, { reason: rest.join(" ") });
  }
  if (action === "lift" && rest.length === 0) return liftServiceWideHold(deps);
  if (action === "sync" && rest.length === 0) return syncServiceWideHoldCopy(deps);
  return Promise.reject(new Error(SERVICE_HOLD_USAGE));
}
