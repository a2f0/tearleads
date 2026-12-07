import { mock } from "bun:test";
import type { PqcServiceClient } from "@tearleads/core";
import { pqcClient as realPqcClient } from "../primitives/pqcClient";
import { fastMlDsa87 } from "./fastMlDsa87.testFixtures";

// Opt-in for local iteration: with TEARLEADS_TEST_FAST_SIGNATURES=1, importing
// this module replaces ML-DSA-87 in this process with the stand-in from
// fastMlDsa87.testFixtures.ts. Unset, which is the default and what CI runs,
// it changes nothing. ML-KEM stays real.
const { TEARLEADS_TEST_FAST_SIGNATURES } = process.env;

if (TEARLEADS_TEST_FAST_SIGNATURES === "1") {
  const fastPqcClient: PqcServiceClient = {
    ...realPqcClient,
    mlDsa87Keygen(request) {
      const { publicKey, secretKey } = fastMlDsa87.keygen(request?.seed);
      return {
        $typeName: "tearleads.core.v1.MlDsa87KeygenResponse",
        publicKey,
        secretKey,
      };
    },
    mlDsa87Sign(request) {
      const signature = fastMlDsa87.sign(
        request?.message ?? new Uint8Array(),
        request?.secretKey ?? new Uint8Array(),
      );
      return {
        $typeName: "tearleads.core.v1.MlDsa87SignResponse",
        signature,
      };
    },
    mlDsa87Verify(request) {
      const valid = fastMlDsa87.verify(
        request?.signature ?? new Uint8Array(),
        request?.message ?? new Uint8Array(),
        request?.publicKey ?? new Uint8Array(),
      );
      return {
        $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
        valid,
      };
    },
    mlDsa87VerifyBatch(request) {
      const items = request?.items ?? [];
      // The core refuses an empty batch; so does its stand-in.
      if (items.length === 0) {
        throw new Error("ML-DSA-87 batch verification requires an item");
      }
      const results = items.map((item) =>
        fastMlDsa87.verify(
          item.signature ?? new Uint8Array(),
          item.message ?? new Uint8Array(),
          item.publicKey ?? new Uint8Array(),
        ),
      );
      return {
        $typeName: "tearleads.core.v1.MlDsa87VerifyBatchResponse",
        allValid: results.every(Boolean),
        results,
      };
    },
  };
  mock.module("../primitives/pqcClient", () => ({
    pqcClient: fastPqcClient,
  }));
}
