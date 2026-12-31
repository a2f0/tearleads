import {
  type DatabaseSession,
  databaseTransactionCompletion,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type { PrincipalHistoryIndexNode } from "@tearleads/crypto";
import {
  selectPrincipalHistoryIndexNode,
  selectPrincipalHistoryIndexNodes,
} from "../../../access/read/principalHistoryIndex";
import {
  selectPrincipalHistoryProgress,
  selectPrincipalHistoryProgressForDiscard,
  selectPrincipalHistoryProgressRows,
} from "../../../access/read/principalHistoryProgress";
import { upsertPrincipalHistoryIndexNodes } from "../../../access/write/principalHistoryIndex";
import {
  discardPrincipalHistoryProgress,
  upsertPrincipalHistoryProgress,
} from "../../../access/write/principalHistoryProgress";
import { reportBackgroundFailure } from "../../../diagnostics/reportBackgroundFailure";

type ProgressRow = NonNullable<
  Awaited<ReturnType<typeof selectPrincipalHistoryProgress>>
>;
type Selection = Parameters<typeof selectPrincipalHistoryProgress>[1];
type ProgressInput = Parameters<
  typeof upsertPrincipalHistoryProgress
>[1][number];
interface ProgressBuffer {
  readonly resets: Map<string, Selection>;
  readonly nodes: Map<string, PrincipalHistoryIndexNode>;
  readonly storedNodes: Map<string, PrincipalHistoryIndexNode>;
  readonly saved: Map<string, ProgressRow>;
  readonly discarded: Map<string, string>;
  /**
   * Stored hints already read in this transaction, by scope and version
   * bound. A transaction that reads hints never writes the hint table (writes
   * are deferred to the root executor after commit; organization purge, which
   * reads none, deletes them), so a repeat read could only differ by a
   * hint another transaction committed meanwhile. Hints are untrusted and are
   * restored and finished on every use, so reuse changes at most how much
   * history is re-walked.
   */
  readonly stored: Map<string, ProgressRow | null>;
}
const buffers = new WeakMap<DatabaseSession, ProgressBuffer>();

function scopeKey(scope: ProgressInput | Selection): string {
  return JSON.stringify([
    scope.principalType,
    scope.principalId,
    scope.verificationKind,
    scope.inputHash,
    scope.protectionId,
  ]);
}

function transactionBuffer(
  executor: DatabaseSession,
): ProgressBuffer | undefined {
  if (!isDatabaseTransaction(executor)) return undefined;
  const previous = buffers.get(executor);
  if (previous) return previous;
  const buffer: ProgressBuffer = {
    saved: new Map(),
    discarded: new Map(),
    nodes: new Map(),
    storedNodes: new Map(),
    resets: new Map(),
    stored: new Map(),
  };
  buffers.set(executor, buffer);
  const completion = databaseTransactionCompletion(executor);
  // An unmanaged transaction can reuse its own hints but never publishes them.
  // Managed adapters supply completion only after the outer lock is released.
  completion?.defer(async (committed) => {
    for (const input of buffer.resets.values())
      await discardProgressChunk(completion.root, input);
    for (const [id, progress] of buffer.discarded)
      await discardPrincipalHistoryProgress(completion.root, { id, progress });
    if (committed) {
      await upsertPrincipalHistoryIndexNodes(completion.root, [
        ...buffer.nodes.values(),
      ]);
      await upsertPrincipalHistoryProgress(completion.root, [
        ...buffer.saved.values(),
      ]);
    }
  }, reportBackgroundFailure);
  return buffer;
}

export async function readBufferedPrincipalHistoryNode(
  executor: DatabaseSession,
  hash: string,
): Promise<PrincipalHistoryIndexNode | null> {
  const buffer = transactionBuffer(executor);
  const cached = buffer?.nodes.get(hash) ?? buffer?.storedNodes.get(hash);
  if (cached) return cached;
  const stored = await selectPrincipalHistoryIndexNode(executor, hash);
  if (stored) buffer?.storedNodes.set(hash, stored);
  return stored;
}

export async function readBufferedPrincipalHistoryNodes(
  executor: DatabaseSession,
  hashes: readonly string[],
): Promise<Map<string, PrincipalHistoryIndexNode>> {
  const buffer = transactionBuffer(executor);
  const result = new Map<string, PrincipalHistoryIndexNode>();
  const missing: string[] = [];
  for (const hash of new Set(hashes)) {
    const cached = buffer?.nodes.get(hash) ?? buffer?.storedNodes.get(hash);
    if (cached) result.set(hash, cached);
    else missing.push(hash);
  }
  for (let start = 0; start < missing.length; start += 128) {
    for (const node of await selectPrincipalHistoryIndexNodes(
      executor,
      missing.slice(start, start + 128),
    )) {
      result.set(node.hash, node);
      buffer?.storedNodes.set(node.hash, node);
    }
  }
  return result;
}

export async function saveBufferedPrincipalHistoryNodes(
  executor: DatabaseSession,
  nodes: readonly PrincipalHistoryIndexNode[],
): Promise<void> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return upsertPrincipalHistoryIndexNodes(executor, nodes);
  for (const node of nodes) buffer.nodes.set(node.hash, { ...node });
}

function latestSavedProgress(
  buffer: ProgressBuffer,
  input: Selection,
): ProgressRow | null {
  const key = scopeKey(input);
  let latest: ProgressRow | null = null;
  for (const row of buffer.saved.values())
    if (
      scopeKey(row) === key &&
      row.version <= input.throughVersion &&
      (!latest || row.version > latest.version)
    )
      latest = row;
  return latest;
}

function storedProgressKey(input: Selection): string {
  return JSON.stringify([scopeKey(input), input.throughVersion]);
}

/**
 * Read the stored hints these lookups, of distinct scopes, will want in one
 * statement, so each finds its own already read. Only a transaction keeps
 * hints it has read.
 */
export async function prefetchBufferedPrincipalHistoryProgress(
  executor: DatabaseSession,
  inputs: readonly Selection[],
): Promise<void> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return;
  const wanted = inputs.filter(
    (input) =>
      latestSavedProgress(buffer, input)?.version !== input.throughVersion &&
      !buffer.resets.has(scopeKey(input)) &&
      !buffer.stored.has(storedProgressKey(input)),
  );
  const rows = await selectPrincipalHistoryProgressRows(executor, wanted);
  for (const [index, input] of wanted.entries())
    buffer.stored.set(storedProgressKey(input), rows[index] ?? null);
}

export async function selectBufferedPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: Selection,
): Promise<ProgressRow | null> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return selectPrincipalHistoryProgress(executor, input);
  const latest = latestSavedProgress(buffer, input);
  if (latest?.version === input.throughVersion) return latest;
  if (buffer.resets.has(scopeKey(input))) return latest;
  const stored = await readStoredProgressOnce(executor, buffer, input);
  if (
    stored &&
    buffer.discarded.get(stored.id) !== stored.progress &&
    (!latest || stored.version > latest.version)
  )
    return stored;
  return latest;
}

async function readStoredProgressOnce(
  executor: DatabaseSession,
  buffer: ProgressBuffer,
  input: Selection,
): Promise<ProgressRow | null> {
  const storedKey = storedProgressKey(input);
  const cached = buffer.stored.get(storedKey);
  if (cached !== undefined) return cached;
  const stored = await selectPrincipalHistoryProgress(executor, input);
  buffer.stored.set(storedKey, stored);
  return stored;
}

async function discardProgressChunk(
  executor: DatabaseSession,
  input: Selection,
): Promise<void> {
  const rows = await selectPrincipalHistoryProgressForDiscard(executor, input);
  for (const row of rows) await discardPrincipalHistoryProgress(executor, row);
}

export async function resetBufferedPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: Selection,
): Promise<void> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return discardProgressChunk(executor, input);
  const key = scopeKey(input);
  buffer.resets.set(key, { ...input });
  for (const [savedKey, row] of buffer.saved)
    if (scopeKey(row) === key) buffer.saved.delete(savedKey);
}

export async function saveBufferedPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: ProgressInput,
): Promise<void> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return upsertPrincipalHistoryProgress(executor, [input]);
  buffer.saved.set(JSON.stringify([scopeKey(input), input.version]), {
    ...input,
    id: crypto.randomUUID(),
    updatedAt: new Date(),
  });
}

export async function discardBufferedPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: { readonly id: string; readonly progress: string },
): Promise<void> {
  const buffer = transactionBuffer(executor);
  if (!buffer) return discardPrincipalHistoryProgress(executor, input);
  buffer.discarded.set(input.id, input.progress);
  for (const [key, row] of buffer.saved)
    if (row.id === input.id && row.progress === input.progress)
      buffer.saved.delete(key);
}
