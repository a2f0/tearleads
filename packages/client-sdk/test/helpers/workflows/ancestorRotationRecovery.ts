import {
  createTestExecSql,
  registerContainerManifestBundles,
} from "@tearleads/test-utils";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  buildMaterializedContainerCreatePlan,
  childContainerWriterProjectionFromCreatePlan,
} from "../../../src/workflows/containers/child/create";
import { buildMaterializedContainerRekeyPlan } from "../../../src/workflows/containers/child/rekey";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../data/containerFixtures";

export async function createRotatedAncestorFixture() {
  const root = await createParentProjection();
  const database = await createTestExecSql("ancestor-rotation-author");
  const input = {
    author: root.author,
    execSql: database.execSql,
    persistVerificationCheckpoints: false,
    resolveProjectionUserKey: createParentProjectionUserKeyResolver(root),
    targetSecretKey: root.secretKey,
  };
  const createChild = async (
    parentProjection: ContainerWriterProjectionResponse,
    containerId: string,
  ) => {
    const materializedPlan = await buildMaterializedContainerCreatePlan({
      ...input,
      containerId,
      parentProjection,
      parentSecretKey: root.secretKey,
    });
    return {
      key: materializedPlan.containerKey,
      epochId: materializedPlan.plan.containerKeyEpochId,
      projection: childContainerWriterProjectionFromCreatePlan({
        materializedPlan,
        parentProjection,
      }),
    };
  };
  try {
    const child = await createChild(root.projection, "child");
    const grandchild = await createChild(child.projection, "grandchild");
    const rotatedRoot = await buildMaterializedContainerRekeyPlan({
      ...input,
      previousProjection: root.projection,
    });
    const projection = {
      ...grandchild.projection,
      path: [
        ...rotatedRoot.writerProjection.path,
        ...grandchild.projection.path.slice(1),
      ],
      containerKeks: [
        ...rotatedRoot.writerProjection.containerKeks,
        ...grandchild.projection.containerKeks.slice(1),
      ],
    };
    registerContainerManifestBundles([
      ...projection.path,
      ...grandchild.projection.path,
    ]);
    return { child, grandchild, input, projection, root };
  } finally {
    database.close();
  }
}
