import type { LocalProjectionView } from "@tearleads/client-sdk";

type DiscoveryView = Pick<LocalProjectionView, "getSnapshot" | "subscribe">;

function identitySnapshot(view: DiscoveryView) {
  const { documentFolders, ready } = view.getSnapshot();
  const folders = new Set<string>();
  for (const [containerId, { identities }] of documentFolders ?? []) {
    folders.add(JSON.stringify([containerId, identities]));
  }
  return { folders, ready };
}

/** Discovery can bind a canonical stream before its kind/content is known. */
export function subscribeToSelfContactIdentityDiscovery(
  view: DiscoveryView,
  listener: () => void,
): () => void {
  let observed = identitySnapshot(view);
  return view.subscribe(() => {
    const current = identitySnapshot(view);
    if (
      current.ready === observed.ready &&
      current.folders.size === observed.folders.size &&
      [...current.folders].every((folder) => observed.folders.has(folder))
    )
      return;
    observed = current;
    listener();
  });
}
