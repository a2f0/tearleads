import { test } from "bun:test";
import type { RegistrationRequest } from "@tearleads/validators/request";
import {
  buildRegistrationRequest,
  expectRegistrationRejected,
} from "../../../test/helpers/auth/registrationFixtures";
import {
  createTestContainerKekKeyring,
  createTestContainerKekMaterial,
  createTestContainerKekPredecessorBridge,
} from "../../../test/helpers/containers/containerKekMaterial";

function initialRootKeyEpochId(body: RegistrationRequest): string {
  return String(Reflect.get(body.initialRootContainer.keyEpoch, "id"));
}

async function createRegistrationWithEpoch2Successor() {
  const { body } = await buildRegistrationRequest();
  const successor = await createTestContainerKekMaterial({
    containerId: body.rootContainerId,
    keyEpoch: 2,
  });
  return {
    body,
    initialKeyEpochId: initialRootKeyEpochId(body),
    successorKeyEpochId: successor.containerKeyEpochId,
  };
}

test("an initial root container cannot attach a predecessor bridge", async () => {
  const { body, initialKeyEpochId, successorKeyEpochId } =
    await createRegistrationWithEpoch2Successor();
  body.initialRootContainer.predecessorBridge =
    (await createTestContainerKekPredecessorBridge({
      containerId: body.rootContainerId,
      predecessorContainerKeyEpochId: initialKeyEpochId,
      successorContainerKeyEpochId: successorKeyEpochId,
    })) as unknown as Record<string, unknown>;

  await expectRegistrationRejected(body, 400, {
    error: "Initial root container KEK cannot have a predecessor bridge",
  });
});

test("an initial root container cannot attach a keyring", async () => {
  const { body, initialKeyEpochId, successorKeyEpochId } =
    await createRegistrationWithEpoch2Successor();
  body.initialRootContainer.keyring = (await createTestContainerKekKeyring({
    containerId: body.rootContainerId,
    keyEpoch: 2,
    retiringContainerKey: crypto.getRandomValues(new Uint8Array(32)),
    retiringContainerKeyEpochId: initialKeyEpochId,
    successorContainerKey: crypto.getRandomValues(new Uint8Array(32)),
    successorContainerKeyEpochId: successorKeyEpochId,
  })) as unknown as Record<string, unknown>;

  await expectRegistrationRejected(body, 400, {
    error: "Initial root container KEK cannot have a keyring",
  });
});

test("an initial root container KEK must start at epoch 1", async () => {
  const { body } = await buildRegistrationRequest();
  body.initialRootContainer.keyEpoch = {
    ...body.initialRootContainer.keyEpoch,
    keyEpoch: 7,
  };

  await expectRegistrationRejected(body, 400, {
    error: "Initial root container KEK must start at epoch 1",
  });
});
