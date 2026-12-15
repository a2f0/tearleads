import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { PrincipalPolicyBundleResponseSchema } from "@tearleads/validators/response";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { createSignedPrincipalState } from "../../../test/helpers/principalPolicy";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import {
  signPrincipalStateBundle,
  storePrincipalState,
} from "../../../test/helpers/principalState";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "../../access/write/principalMemberEnvelopes";
import { parseOrganizationAuthorityDescriptor } from "../../workflows/organizations/organizationAuthorityDescriptor";

// Exercise the actual loader at substantially more than the app's two-group
// fixture. Byte/count bounds are stable; timings are diagnostic only.
test("historical proofs scale across 64 groups and 128 directory successors", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const organizationId = Reflect.get(root.bundle.manifest, "organizationId");
  if (typeof organizationId !== "string")
    throw new Error("Missing organization");
  const organization = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "organization", organizationId)).json(),
  );
  const descriptor = parseOrganizationAuthorityDescriptor(
    organization.currentPayload.ciphertext,
  );
  if (!descriptor) throw new Error("Missing signed directory");
  const groupHeads = [...descriptor.groupHeads];
  for (let index = 0; index < 64; index += 1) {
    const bundle = await createSignedPrincipalState({
      principalType: "group",
      principalId: crypto.randomUUID(),
      members: [],
      signerUserId: owner.userId,
      signerUserKeyFingerprint: owner.fingerprint,
      signingPrivateKey: owner.signing.signingPrivateKey,
    });
    const state = await storePrincipalState(bundle, db);
    groupHeads.push({
      principalType: "group",
      principalId: state.principalId,
      version: state.version,
      keyEpoch: state.keyEpoch,
      stateHash: state.stateHash,
      keyFingerprint: state.keyFingerprint,
    });
  }
  const payloadCiphertext = bytesToBase64(
    new TextEncoder().encode(JSON.stringify({ ...descriptor, groupHeads })),
  );
  let previous = organization.currentState;
  let halfBytes = 0;
  const samples: object[] = [];
  for (let index = 1; index <= 128; index += 1) {
    const successor = await signPrincipalStateBundle({
      ...previous,
      version: previous.version + 1,
      prevStateHash: previous.stateHash,
      payloadCiphertext,
      members: organization.currentProjection.map(({ userId }) => ({ userId })),
      projection: organization.currentProjection,
      grants: organization.currentGrants,
      memberEnvelopes: organization.currentMemberEnvelopes.envelopes,
      signingPrivateKey: owner.signing.signingPrivateKey,
    });
    const stored = await storePrincipalState(successor, db);
    await db.transaction((tx) =>
      replaceCurrentPrincipalMemberEnvelopesInTransaction(
        {
          principalType: "organization",
          principalId: organizationId,
          stateHash: stored.stateHash,
          envelopes: organization.currentMemberEnvelopes.envelopes,
        },
        tx,
      ),
    );
    previous = { ...previous, ...successor.state, stateHash: stored.stateHash };
    if (index !== 64 && index !== 128) continue;
    const start = performance.now();
    let firstRes = await queryContainerWriterProjectionRequest(
      root.kekState.containerId,
      owner.token,
    );
    while (firstRes.status === 202) {
      firstRes = await queryContainerWriterProjectionRequest(
        root.kekState.containerId,
        owner.token,
      );
    }
    expect(firstRes.status).toBe(200);
    const projection = decodeServedContainerProjection(await firstRes.json());
    const servedAt = performance.now();
    const bytes = new TextEncoder().encode(
      JSON.stringify(projection.policyEvidence),
    ).byteLength;
    expect(projection.policyEvidence.organizationPayloads).toHaveLength(1);
    expect(projection.policyEvidence.organization?.head.version).toBe(
      organization.currentState.version + index,
    );
    expect(projection.policyEvidence.groups).toHaveLength(1); // Only cited Admins, not all 66 groups.
    expect(bytes).toBeLessThan(40_000);
    if (index === 64) halfBytes = bytes;
    else expect(bytes).toBeLessThan(halfBytes * 1.05);
    const repeatRes = await queryContainerWriterProjectionRequest(
      root.kekState.containerId,
      owner.token,
    );
    expect(repeatRes.status).toBe(200);
    const repeated = decodeServedContainerProjection(await repeatRes.json());
    expect(repeated.policyEvidence).toEqual(projection.policyEvidence);
    samples.push({
      successors: index,
      groups: groupHeads.length,
      bytes,
      apiMs: Math.round(servedAt - start),
      warmApiMs: Math.round(performance.now() - servedAt),
    });
  }
  console.info("historical-policy-projection-load", JSON.stringify(samples));
}, 120_000);
