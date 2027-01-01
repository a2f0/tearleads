import { describe, expect, test } from "bun:test";
import type { TransparencyObjectTipState } from "@tearleads/api-shared/schema";
import {
  generateKemKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { signRootIdentityPop } from "@tearleads/crypto/transparency";
import { parseCanonicalTransparencyLeaf } from "./leafParser";
import type { CanonicalTransparencyLeaf } from "./leafTypes";
import {
  frameCanonicalTransparencyLeafJson,
  prepareCanonicalTransparencyLeaf,
} from "./leafValidate";
import { advanceObjectLineageTip, validatePostGenesisLineage } from "./lineage";

const h = (byte: string) => byte.repeat(32);
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

describe("canonical transparency leaves and lineage transitions", () => {
  test("matches Rust signRootIdentityPop leaf frame JSON and RFC 6962 hash byte-for-byte", async () => {
    const signing = generateSigningKeyPair(new Uint8Array(32).fill(0x21));
    const recovery = generateKemKeyPair(new Uint8Array(64).fill(0x22));
    const domain = "https://tearleads.com";

    const rustPop = await signRootIdentityPop({
      identityTrustDomain: domain,
      rootRecoveryPublicKey: recovery.publicKey,
      rootSigningPublicKey: signing.signingPublicKey,
      rootSigningSecretKey: signing.signingPrivateKey,
      signedAt: "2026-12-29T12:00:00.000Z",
      userId: USER_ID,
    });
    const parsedRustFrame = JSON.parse(rustPop.leafFrameJson) as {
      readonly payload: { readonly identityBundleFingerprint: string };
    };

    const prepared = await prepareCanonicalTransparencyLeaf({
      identityBundleFingerprint:
        parsedRustFrame.payload.identityBundleFingerprint,
      leafKind: "root_identity_pop",
      rootRecoveryKeyFingerprint: await toFingerprint(recovery.publicKey),
      rootSigningKeyFingerprint: await toFingerprint(signing.signingPublicKey),
      statementHash: rustPop.statementHash,
      userId: USER_ID,
    });

    expect(frameCanonicalTransparencyLeafJson(prepared.canonicalLeafJson)).toBe(
      rustPop.leafFrameJson,
    );
    expect(prepared.leafHash).toBe(rustPop.rfc6962LeafHash);
    expect(prepared.objectKey).toBe(`user:${USER_ID}`);
    expect(prepared.isTerminal).toBe(true);
    expect(parseCanonicalTransparencyLeaf(prepared.canonicalLeafJson)).toEqual({
      ok: true,
      value: prepared.leaf,
    });
  });

  test("round-trips all 8 canonical leaf kinds and rejects non-canonical JSON", async () => {
    const samples: readonly CanonicalTransparencyLeaf[] = [
      {
        identityBundleFingerprint: h("10"),
        leafKind: "root_identity_pop",
        rootRecoveryKeyFingerprint: h("11"),
        rootSigningKeyFingerprint: h("12"),
        statementHash: h("13"),
        userId: USER_ID,
      },
      {
        deviceStateVersion: 1,
        keyEpoch: 1,
        leafKind: "user_device_state_head",
        prevHash: null,
        stateHash: h("20"),
        userEncryptionKeyFingerprint: h("21"),
        userId: USER_ID,
      },
      {
        keyEpoch: 1,
        keyFingerprint: h("30"),
        leafKind: "principal_policy_head",
        organizationId: ORG_ID,
        policyVersion: 1,
        prevHash: null,
        principalId: ORG_ID,
        principalType: "organization",
        stateHash: h("31"),
      },
      {
        epoch: 1,
        leafKind: "access_manifest_head",
        manifestHash: h("40"),
        objectId: DOC_ID,
        objectKind: "document",
        organizationId: ORG_ID,
        prevHash: null,
      },
      {
        bundleHash: h("50"),
        contentKeyCommitment: h("51"),
        contentKeyEpoch: 1,
        documentId: DOC_ID,
        leafKind: "document_content_key_bundle",
        linkSetManifestHash: h("52"),
        organizationId: ORG_ID,
        prevHash: null,
      },
      {
        bindingId: "bind-1",
        blobId: "blob-1",
        documentId: DOC_ID,
        documentManifestHash: h("40"),
        eventHash: h("60"),
        eventType: "attachment.bind",
        leafKind: "attachment_binding_event",
        organizationId: ORG_ID,
        prevHash: null,
        previousBindingId: null,
        slotIdHash: h("61"),
      },
      {
        eventHash: h("70"),
        leafKind: "purge_proof",
        objectId: DOC_ID,
        objectKind: "document",
        organizationId: ORG_ID,
        prevHash: h("40"),
        sourceContainerId: null,
      },
      {
        committedVersionVectorHash: h("80"),
        documentId: DOC_ID,
        leafKind: "document_content_head",
        organizationId: ORG_ID,
        prevHash: null,
        sequence: 1,
        writeHeaderHash: h("81"),
      },
    ];

    for (const sample of samples) {
      const prepared = await prepareCanonicalTransparencyLeaf(sample);
      const reparsed = parseCanonicalTransparencyLeaf(
        prepared.canonicalLeafJson,
      );
      expect(reparsed).toEqual({ ok: true, value: sample });
      // Non-canonical pretty-printed JSON must be refused.
      const pretty = JSON.stringify(
        JSON.parse(prepared.canonicalLeafJson),
        null,
        2,
      );
      const nonCanonical = parseCanonicalTransparencyLeaf(pretty);
      expect(nonCanonical.ok).toBe(false);
    }
  });

  test("enforces keyed-counter epoch continuity and rejects key fingerprint reuse", () => {
    const v1: CanonicalTransparencyLeaf = {
      keyEpoch: 1,
      keyFingerprint: h("a1"),
      leafKind: "principal_policy_head",
      organizationId: ORG_ID,
      policyVersion: 1,
      prevHash: null,
      principalId: ORG_ID,
      principalType: "organization",
      stateHash: h("b1"),
    };
    expect(validatePostGenesisLineage(undefined, v1, false)).toEqual({
      ok: true,
    });
    let tip: TransparencyObjectTipState = advanceObjectLineageTip(
      undefined,
      v1,
    );

    // Same epoch with changed key fingerprint -> refused.
    const badSameEpoch: CanonicalTransparencyLeaf = {
      ...v1,
      keyFingerprint: h("a2"),
      policyVersion: 2,
      prevHash: h("b1"),
      stateHash: h("b2"),
    };
    expect(validatePostGenesisLineage(tip, badSameEpoch, false)).toMatchObject({
      code: "key_epoch_reuse",
      ok: false,
    });

    // Valid rotation to epoch 2 with new fingerprint a2.
    const v2: CanonicalTransparencyLeaf = {
      ...v1,
      keyEpoch: 2,
      keyFingerprint: h("a2"),
      policyVersion: 2,
      prevHash: h("b1"),
      stateHash: h("b2"),
    };
    expect(validatePostGenesisLineage(tip, v2, false)).toEqual({ ok: true });
    tip = advanceObjectLineageTip(tip, v2);

    // Advancing to epoch 3 reusing historical fingerprint a1 -> refused!
    const reuseHistorical: CanonicalTransparencyLeaf = {
      ...v1,
      keyEpoch: 3,
      keyFingerprint: h("a1"),
      policyVersion: 3,
      prevHash: h("b2"),
      stateHash: h("b3"),
    };
    expect(
      validatePostGenesisLineage(tip, reuseHistorical, false),
    ).toMatchObject({
      code: "key_epoch_reuse",
      ok: false,
    });
  });

  test("enforces attachment slot bind -> replace -> detach -> re-bind and rejects bindingId reuse", () => {
    const makeAttachmentEvent = (input: {
      readonly bindingId: string;
      readonly blobId: string;
      readonly eventHash: string;
      readonly eventType: "attachment.bind" | "attachment.detach";
      readonly prevHash: string | null;
      readonly previousBindingId?: string | null | undefined;
    }): Extract<
      CanonicalTransparencyLeaf,
      { readonly leafKind: "attachment_binding_event" }
    > => ({
      bindingId: input.bindingId,
      blobId: input.blobId,
      documentId: DOC_ID,
      documentManifestHash: h("40"),
      eventHash: input.eventHash,
      eventType: input.eventType,
      leafKind: "attachment_binding_event",
      organizationId: ORG_ID,
      prevHash: input.prevHash,
      previousBindingId: input.previousBindingId ?? null,
      slotIdHash: h("99"),
    });
    const bind1 = makeAttachmentEvent({
      bindingId: "bind-1",
      blobId: "blob-1",
      eventHash: h("c1"),
      eventType: "attachment.bind",
      prevHash: null,
    });
    expect(validatePostGenesisLineage(undefined, bind1, false)).toEqual({
      ok: true,
    });
    let tip = advanceObjectLineageTip(undefined, bind1);

    const expectRejectedThenAdvance = (
      currentTip: TransparencyObjectTipState,
      rejected: CanonicalTransparencyLeaf,
      expectedCode: string,
      accepted: CanonicalTransparencyLeaf,
    ): TransparencyObjectTipState => {
      expect(
        validatePostGenesisLineage(currentTip, rejected, false),
      ).toMatchObject({
        code: expectedCode,
        ok: false,
      });
      expect(validatePostGenesisLineage(currentTip, accepted, false)).toEqual({
        ok: true,
      });
      return advanceObjectLineageTip(currentTip, accepted);
    };

    // Replacement bind must cite active bindingId.
    const badReplace = makeAttachmentEvent({
      bindingId: "bind-2",
      blobId: "blob-2",
      eventHash: h("c2"),
      eventType: "attachment.bind",
      prevHash: h("c1"),
    });
    tip = expectRejectedThenAdvance(tip, badReplace, "stale_predecessor", {
      ...badReplace,
      previousBindingId: "bind-1",
    });

    // Detach with mismatched blobId -> refused.
    const badDetach = makeAttachmentEvent({
      bindingId: "bind-2",
      blobId: "blob-wrong",
      eventHash: h("c3"),
      eventType: "attachment.detach",
      prevHash: h("c2"),
    });
    const detach2 = { ...badDetach, blobId: "blob-2" };
    tip = expectRejectedThenAdvance(tip, badDetach, "object_mismatch", detach2);

    // Double detach -> refused.
    expect(
      validatePostGenesisLineage(
        tip,
        { ...detach2, eventHash: h("c4"), prevHash: h("c3") },
        false,
      ),
    ).toMatchObject({ code: "stale_predecessor", ok: false });

    // Post-detach re-bind reusing historical bind-1 -> refused!
    expect(
      validatePostGenesisLineage(
        tip,
        makeAttachmentEvent({
          bindingId: "bind-1",
          blobId: "blob-3",
          eventHash: h("c4"),
          eventType: "attachment.bind",
          prevHash: h("c3"),
        }),
        false,
      ),
    ).toMatchObject({ code: "equivocation", ok: false });

    // Fresh post-detach re-bind -> accepted!
    const rebind3 = makeAttachmentEvent({
      bindingId: "bind-3",
      blobId: "blob-3",
      eventHash: h("c4"),
      eventType: "attachment.bind",
      prevHash: h("c3"),
    });
    expect(validatePostGenesisLineage(tip, rebind3, false)).toEqual({
      ok: true,
    });
  });

  test("enforces terminal purge_proof and document purge sibling termination", () => {
    const manifest1: CanonicalTransparencyLeaf = {
      epoch: 1,
      leafKind: "access_manifest_head",
      manifestHash: h("d1"),
      objectId: DOC_ID,
      objectKind: "document",
      organizationId: ORG_ID,
      prevHash: null,
    };
    const purge: CanonicalTransparencyLeaf = {
      eventHash: h("d2"),
      leafKind: "purge_proof",
      objectId: DOC_ID,
      objectKind: "document",
      organizationId: ORG_ID,
      prevHash: h("d1"),
      sourceContainerId: null,
    };

    // First post-genesis purge_proof without prior manifest -> refused.
    expect(validatePostGenesisLineage(undefined, purge, false)).toMatchObject({
      code: "missing_dependency",
      ok: false,
    });

    const mTip = advanceObjectLineageTip(undefined, manifest1);
    expect(validatePostGenesisLineage(mTip, purge, false)).toEqual({
      ok: true,
    });
    const terminalTip = advanceObjectLineageTip(mTip, purge);
    expect(terminalTip).toEqual({
      commitmentHash: h("d2"),
      kind: "terminal",
      leafKind: "purge_proof",
    });

    // Any leaf after terminal tip -> unauthorized.
    expect(
      validatePostGenesisLineage(
        terminalTip,
        { ...manifest1, epoch: 2, manifestHash: h("d3"), prevHash: h("d2") },
        false,
      ),
    ).toMatchObject({ code: "unauthorized", ok: false });

    // Sibling DEK leaf on purged document -> unauthorized.
    const siblingDek: CanonicalTransparencyLeaf = {
      bundleHash: h("e1"),
      contentKeyCommitment: h("e2"),
      contentKeyEpoch: 1,
      documentId: DOC_ID,
      leafKind: "document_content_key_bundle",
      linkSetManifestHash: h("d1"),
      organizationId: ORG_ID,
      prevHash: null,
    };
    expect(
      validatePostGenesisLineage(undefined, siblingDek, true),
    ).toMatchObject({ code: "unauthorized", ok: false });
  });
});
