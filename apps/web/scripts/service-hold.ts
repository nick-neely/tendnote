import {
  findOpenServiceWideHold,
  liftServiceWideHold,
  recordServiceWideHold,
} from "@tendnote/db/queries/service-wide-hold";
import { runServiceHoldCommand } from "@/lib/access/service-wide-hold";
import { serviceHoldCopy } from "@/lib/access/service-wide-hold-copy-redis";
import { printOutcome } from "./print-outcome";

/**
 * The Service-Wide Hold (#634), placed and lifted by the operator from
 * `docs/operations/service-wide-hold.md` against the production environment:
 *
 *   pnpm --filter @tendnote/web service-hold place <reason>
 *   pnpm --filter @tendnote/web service-hold lift
 *   pnpm --filter @tendnote/web service-hold sync
 *
 * Place and lift write the audited record, then the proxy's Redis copy of it
 * (ADR 0271); sync rewrites only the copy from the record. Each prints the
 * outcome. Nothing else is touched: the proxy reads the copy,
 * and the cron and the queue consumers read the record.
 */
printOutcome(
  runServiceHoldCommand(
    {
      findOpenServiceWideHold,
      recordServiceWideHold,
      liftServiceWideHold,
      publishHoldCopy: serviceHoldCopy.publish,
    },
    process.argv.slice(2),
  ),
);
