import type { NextRequest } from "next/server";
import { regionBlockResponse } from "@/lib/access/region-block";
import { serviceHoldCopy } from "@/lib/access/service-wide-hold-copy-redis";
import { createServiceHoldCheck, serviceHoldResponse } from "@/lib/access/service-wide-hold-gate";

// The hold is read from its Redis copy, not Postgres (ADR 0271): most requests
// that reach the proxy are crawlers and scanners, and a database read for each
// would wake the suspended database.
const isServiceHeld = createServiceHoldCheck({ read: serviceHoldCopy.isHeld, logger: console });

export async function proxy(request: NextRequest) {
  return (
    (await serviceHoldResponse(request, isServiceHeld)) ?? regionBlockResponse(request) ?? undefined
  );
}

export const config = {
  // Static assets and the PWA files are never refused, so the region page and
  // any cached shell still load their styles, scripts, and icons. The static
  // robots.txt skips the proxy too (ADR 0270): crawlers fetch it on their own
  // schedule, and the hold lookup would wake the database for each fetch.
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|icons/|sw\\.js|offline-v2\\.html|manifest\\.webmanifest|robots\\.txt$).*)",
  ],
};
