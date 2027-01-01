import type { PrincipalStateExternalAuthority } from "../../principalState/principalStateTypes";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import type { KeyingVerificationResult } from "../core/verificationError";
import { accepted } from "./principalPolicyTestFixtures";
import type {
  VerifiedPrincipalPolicy,
  VerifiedPrincipalPolicySnapshot,
} from "./principalPolicyTypes";
import {
  type AskedPolicySignature,
  member,
  NO_SIGNATURE,
  SIGNATURE,
  type VectorEntry,
  type VectorSignerKey,
  type VectorStateInput,
  vectorEntry,
  vectorSigner,
  withPolicySignaturesSaidTo,
} from "./principalPolicyVectors.testFixtures";

/*
 * The policy chains the vector tests record: who signs them, how each is
 * built, and how a verified policy is written into a vector's line.
 */

export const GRANT_READ = {
  containerId: "container-1",
  accessLevel: "read",
} as const;
export const GRANT_WRITE = {
  containerId: "container-1",
  accessLevel: "write",
} as const;
export const GRANT_TWO = {
  containerId: "container-2",
  accessLevel: "read",
} as const;

export const ADMIN = member("user-admin", "admin");
export const MEMBER_B = member("user-b");
export const ADMIN_B = member("user-b", "admin");

export interface PolicyWorld {
  /** The first signer: `user-admin`. */
  readonly admin: Awaited<ReturnType<typeof vectorSigner>>;
  /** A second signer: `user-b`. */
  readonly second: Awaited<ReturnType<typeof vectorSigner>>;
  /**
   * A chain: each step follows the one before it, and is the admin's group
   * with the admin as its one member unless the step says otherwise.
   */
  readonly chain: (
    ...steps: readonly ChainStep[]
  ) => Promise<readonly VectorEntry[]>;
  /** The chain with every state signed by text that is a signature. */
  readonly signed: (
    ...steps: readonly ChainStep[]
  ) => Promise<readonly VectorEntry[]>;
}

export type ChainStep = Partial<VectorStateInput>;

export async function policyWorld(): Promise<PolicyWorld> {
  const admin = await vectorSigner("user-admin", 9);
  const second = await vectorSigner("user-b", 8);
  const build = async (
    steps: readonly ChainStep[],
    signature: string,
  ): Promise<readonly VectorEntry[]> => {
    const entries: VectorEntry[] = [];
    for (const [index, step] of steps.entries()) {
      const previous = entries.at(-1);
      entries.push(
        await vectorEntry(
          {
            version: index + 1,
            prevStateHash: previous ? previous.state.stateHash : null,
            projection: [ADMIN],
            signature,
            ...step,
          },
          admin,
        ),
      );
    }
    return entries;
  };
  return {
    admin,
    second,
    chain: (...steps) => build(steps, NO_SIGNATURE),
    signed: (...steps) => build(steps, SIGNATURE),
  };
}

/** `entry` beside another projection or other grants than its state's. */
export function beside(
  entry: VectorEntry | undefined,
  parts: {
    readonly projection?: readonly unknown[];
    readonly grants?: readonly unknown[];
  },
): VectorEntry {
  if (!entry) throw new Error("missing entry");
  return { ...entry, ...(parts as Partial<VectorEntry>) };
}

/** `entry` with `fields` of its state replaced by values of any type. */
export function withState(
  entry: VectorEntry,
  fields: Record<string, unknown>,
): VectorEntry {
  return { ...entry, state: { ...entry.state, ...fields } as never };
}

/** An external authority whose history is `heads`, the last one current. */
export function authorityOf(
  heads: readonly PrincipalStateExternalAuthority[],
  admins: readonly string[],
) {
  const currentHead = heads.at(-1);
  if (!currentHead) throw new Error("an authority has a current head");
  return {
    currentHead,
    states: heads.map((head) => ({
      head,
      projection: admins.map((userId) => member(userId, "admin")),
    })),
  };
}

/** The head of an authority group at `version`. */
export function authorityHead(
  version: number,
  principalId = "admins-1",
): PrincipalStateExternalAuthority {
  return {
    principalType: "group",
    principalId,
    version,
    keyEpoch: 1,
    stateHash: String(version).padStart(2, "0").repeat(32),
    keyFingerprint: "34".repeat(32),
  };
}

/** A verified policy as a vector records it: what a caller reads of it. */
function recorded(
  policy: Omit<VerifiedPrincipalPolicySnapshot, symbol>,
  asked: readonly AskedPolicySignature[],
) {
  return {
    principalType: policy.principalType,
    principalId: policy.principalId,
    version: policy.version,
    keyEpoch: policy.keyEpoch,
    stateHash: policy.stateHash,
    checkpoint: policy.checkpoint,
    projection: policy.projection,
    grants: policy.grants,
    history: policy.history.map((entry) => ({
      stateHash: entry.state.stateHash,
      projection: entry.projection,
      grants: entry.grants,
    })),
    asked,
  };
}

/** What `verify` answers with every signature said to verify, or not to. */
export async function recordedAnswer(
  signaturesVerify: boolean,
  verify: () => Promise<
    KeyingVerificationResult<
      VerifiedPrincipalPolicy | VerifiedPrincipalPolicySnapshot
    >
  >,
) {
  const { value: result, asked } = await withPolicySignaturesSaidTo(
    signaturesVerify,
    verify,
  );
  const { history, ...policy } = accepted(result);
  if (!history) {
    throw new Error("a verified policy holds its history");
  }
  return recorded({ ...policy, history }, asked);
}

/** The opening lines of a vector file of the policy verifier `name`. */
export function policyVectorHeader(name: string): string[] {
  return [
    `${name}, with every signature said to verify and`,
    "(signatureRefused) with every one said not to. A signer's key is spelled",
    "as its length and the byte it is filled with.",
    "Recorded from packages/crypto/src/keying/principalPolicy at df0f5b51e,",
    "before the core replaced it, under Bun 1.4.3.",
  ];
}

export interface NamedArgs {
  readonly name: string;
  readonly args: Record<string, unknown>;
  /** Whether the chain reaches a signature, so a refused one is recorded too. */
  readonly reachesSignatures?: boolean | undefined;
}

/** The cases of `named` for `op`, and for its refused form where one applies. */
export function casesOf(
  op: string,
  named: readonly NamedArgs[],
): KeyingVectorCase[] {
  return [
    ...named.map(({ name, args }) => ({ name: `${op} of ${name}`, op, args })),
    ...named
      .filter(({ reachesSignatures }) => reachesSignatures)
      .map(({ name, args }) => ({
        name: `${op}.signatureRefused of ${name}`,
        op: `${op}.signatureRefused`,
        args,
      })),
  ];
}

export type { VectorSignerKey };
