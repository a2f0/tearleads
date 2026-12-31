import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyBundleResponse,
  PrincipalPolicyPageResponse,
} from "@tearleads/validators/response";
import type { StoredPrincipalState } from "../../../access/read/principalStateStore";
import { getVerifiedPrincipalPolicyForStateWithExecutor } from "./getCurrentPrincipalPolicy";
import { buildPrincipalPolicySnapshotPage } from "./principalPolicySnapshotPage";

/** Add authenticated current key artifacts to the bounded public history page. */
export async function buildPrincipalPolicyPage(
  executor: DatabaseSession,
  head: StoredPrincipalState,
  afterVersion: number,
  verifiedBundle?: Omit<PrincipalPolicyBundleResponse, "previousStates">,
): Promise<PrincipalPolicyPageResponse> {
  const page = await buildPrincipalPolicySnapshotPage(
    executor,
    head,
    afterVersion,
  );
  const bundle =
    verifiedBundle ??
    (await getVerifiedPrincipalPolicyForStateWithExecutor(executor, head))
      .bundle;
  return { ...bundle, ...page };
}
