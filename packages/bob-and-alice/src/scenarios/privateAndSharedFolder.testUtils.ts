import type { World } from "../harness/world";

/**
 * Alice, who keeps one folder to herself and shares another with a member of
 * her organization called `peerName`, with the first device of each.
 */
export async function openPrivateAndSharedFolder(
  world: World,
  names: {
    readonly peerName: string;
    readonly privateName: string;
    readonly sharedName: string;
  },
) {
  const alice = await world.register("alice");
  const peer = await world.register(names.peerName);
  await world.addToOrganization(alice, peer);
  const root = world.root(alice);
  const privateFolder = await world.createFolder(
    alice,
    root,
    names.privateName,
  );
  const sharedFolder = await world.createFolder(alice, root, names.sharedName);
  await world.shareWithUser(alice, sharedFolder, peer);
  const [aliceDevice] = alice.devices;
  const [peerDevice] = peer.devices;
  if (!aliceDevice || !peerDevice) throw new Error("Expected initial devices");
  return { alice, aliceDevice, peer, peerDevice, privateFolder, sharedFolder };
}
