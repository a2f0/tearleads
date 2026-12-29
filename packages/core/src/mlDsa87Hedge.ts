const ML_DSA87_HEDGE_RANDOMNESS_BYTES = 32;

/**
 * Supplies 32 bytes of host CSPRNG hedged-signing randomness unless
 * `deterministic: true` or explicit `randomness` is already provided, and
 * wipes the generated buffer immediately in `finally`.
 */
export function withMlDsa87HedgeRandomness<TResult>(
  request:
    | {
        readonly deterministic?: boolean;
        readonly randomness?: Uint8Array;
      }
    | undefined,
  invoke: (randomness: Uint8Array | undefined) => TResult,
): TResult {
  const deterministic = request?.deterministic === true;
  const generatedRandomness =
    deterministic || request?.randomness !== undefined
      ? undefined
      : crypto.getRandomValues(new Uint8Array(ML_DSA87_HEDGE_RANDOMNESS_BYTES));
  const randomness = generatedRandomness ?? request?.randomness;
  try {
    return invoke(randomness);
  } finally {
    generatedRandomness?.fill(0);
  }
}
