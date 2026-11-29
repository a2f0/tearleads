import { useMemo } from "react";
import { useIsRootSession } from "../../../providers/crypto/CryptoSessionProvider";
import type { MiniAppId } from "../../types";
import { filterVisibleMiniAppItems } from "./miniAppVisibility";

/**
 * The launcher entries the current session may see. Root-only entries appear
 * once the server has reported the session as root; the API still enforces
 * root access on every request, so this is presentation, not authorization.
 */
export function useVisibleMiniAppItems<Item extends { appId: MiniAppId }>(
  items: ReadonlyArray<Item>,
): ReadonlyArray<Item> {
  const isRoot = useIsRootSession();
  return useMemo(
    () => filterVisibleMiniAppItems(items, { isRoot }),
    [isRoot, items],
  );
}
