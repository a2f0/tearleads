import { DurableObject } from "cloudflare:workers";
import { signC2spCosignatureV1Line } from "./c2spProtocol";
import {
  parseWitnessWorkerConfig,
  type WitnessEnvRecord,
  type WitnessSlotConfig,
} from "./config";
import {
  RFC6962_EMPTY_TREE_HASH_HEX,
  verifyRfc9162ConsistencyProof,
} from "./rfc9162Consistency";

interface StoredLogHeadRow {
  readonly last_cosigned_at: number;
  readonly origin: string;
  readonly root_hash_hex: string;
  readonly tree_size: number;
}

export interface CosignCheckpointRpcInput {
  readonly expectedPublicKeyHex: string;
  readonly noteBody: string;
  readonly oldSize: number;
  readonly origin: string;
  readonly proofNodesHex: readonly string[];
  readonly rootHashHex: string;
  readonly slotId: string;
  readonly treeSize: number;
}

export interface CosignCheckpointRpcResult {
  readonly body: string;
  readonly contentType: string;
  readonly status: 200 | 409 | 422 | 500;
}

/**
 * Single-writer SQLite Durable Object tracking one `(witness public key, origin)`
 * witness head. Because a Durable Object executes one request at a time and is
 * addressed by signing key + origin, concurrent `/add-checkpoint` calls serialize
 * strictly and renaming a slot without rotating its seed cannot double-sign a
 * fork or regress a tree size. Rotating a witness seed starts a fresh head.
 */
export class WitnessLogState extends DurableObject<WitnessEnvRecord> {
  private cachedRawSlots: string | undefined;
  private cachedRawLogs: string | undefined;
  private cachedSlotsById: ReadonlyMap<string, WitnessSlotConfig> | undefined;

  constructor(ctx: DurableObjectState, env: WitnessEnvRecord) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS log_head (id INTEGER PRIMARY KEY CHECK (id = 1), origin TEXT NOT NULL, tree_size INTEGER NOT NULL, root_hash_hex TEXT NOT NULL, last_cosigned_at INTEGER NOT NULL)",
      );
    });
  }

  cosignCheckpoint(input: CosignCheckpointRpcInput): CosignCheckpointRpcResult {
    let slot: WitnessSlotConfig | undefined;
    try {
      slot = this.resolveSlot(input.slotId);
    } catch {
      return {
        body: "Witness worker configuration is invalid\n",
        contentType: "text/plain; charset=utf-8",
        status: 500,
      };
    }
    if (slot === undefined) {
      return {
        body: "Witness slot is not configured\n",
        contentType: "text/plain; charset=utf-8",
        status: 500,
      };
    }
    if (slot.publicKeyHex !== input.expectedPublicKeyHex) {
      return {
        body: "Witness slot key mismatch\n",
        contentType: "text/plain; charset=utf-8",
        status: 500,
      };
    }

    const stored = this.readStoredHead(input.origin);
    if (stored.origin !== input.origin) {
      return {
        body: "Durable Object origin mismatch\n",
        contentType: "text/plain; charset=utf-8",
        status: 500,
      };
    }
    if (input.oldSize !== stored.treeSize) {
      return {
        body: `${stored.treeSize}\n`,
        contentType: "text/x.tlog.size",
        status: 409,
      };
    }
    if (
      input.treeSize === stored.treeSize &&
      input.rootHashHex !== stored.rootHashHex
    ) {
      return {
        body: "Conflicting root hash for known tree size\n",
        contentType: "text/plain; charset=utf-8",
        status: 409,
      };
    }

    const consistency = verifyRfc9162ConsistencyProof({
      firstRoot: new Uint8Array(Buffer.from(stored.rootHashHex, "hex")),
      firstTreeSize: stored.treeSize,
      proofNodes: input.proofNodesHex.map(
        (hex) => new Uint8Array(Buffer.from(hex, "hex")),
      ),
      secondRoot: new Uint8Array(Buffer.from(input.rootHashHex, "hex")),
      secondTreeSize: input.treeSize,
    });
    if (!consistency.ok) {
      return {
        body: `Invalid consistency proof: ${consistency.reason}\n`,
        contentType: "text/plain; charset=utf-8",
        status: 422,
      };
    }

    const wallUnixSeconds = Math.floor(Date.now() / 1000);
    const cosignTimestamp = Math.max(wallUnixSeconds, stored.lastCosignedAt);

    // Persist the verified monotonic head BEFORE signing and returning the
    // cosignature so a crash or retry can never emit two conflicting roots.
    this.ctx.storage.sql.exec(
      "INSERT INTO log_head (id, origin, tree_size, root_hash_hex, last_cosigned_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET tree_size = excluded.tree_size, root_hash_hex = excluded.root_hash_hex, last_cosigned_at = excluded.last_cosigned_at",
      input.origin,
      input.treeSize,
      input.rootHashHex,
      cosignTimestamp,
    );

    const cosignatureLine = signC2spCosignatureV1Line({
      keyId: slot.keyId,
      noteBody: input.noteBody,
      privateKey: slot.privateKey,
      timestampUnixSeconds: cosignTimestamp,
      witnessId: slot.witnessId,
    });
    return {
      body: cosignatureLine,
      contentType: "text/plain; charset=utf-8",
      status: 200,
    };
  }

  private resolveSlot(slotId: string): WitnessSlotConfig | undefined {
    const rawSlots = this.env.WITNESS_SLOTS_JSON;
    const rawLogs = this.env.WITNESS_ALLOWED_LOGS_JSON;
    if (
      this.cachedSlotsById === undefined ||
      this.cachedRawSlots !== rawSlots ||
      this.cachedRawLogs !== rawLogs
    ) {
      const parsed = parseWitnessWorkerConfig(this.env);
      this.cachedRawSlots = rawSlots;
      this.cachedRawLogs = rawLogs;
      this.cachedSlotsById = parsed.slotsById;
    }
    return this.cachedSlotsById.get(slotId);
  }

  private readStoredHead(defaultOrigin: string): {
    readonly lastCosignedAt: number;
    readonly origin: string;
    readonly rootHashHex: string;
    readonly treeSize: number;
  } {
    const rows = this.ctx.storage.sql
      .exec<StoredLogHeadRow>(
        "SELECT origin, tree_size, root_hash_hex, last_cosigned_at FROM log_head WHERE id = 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) {
      return {
        lastCosignedAt: 0,
        origin: defaultOrigin,
        rootHashHex: RFC6962_EMPTY_TREE_HASH_HEX,
        treeSize: 0,
      };
    }
    return {
      lastCosignedAt: row.last_cosigned_at,
      origin: row.origin,
      rootHashHex: row.root_hash_hex,
      treeSize: row.tree_size,
    };
  }
}
