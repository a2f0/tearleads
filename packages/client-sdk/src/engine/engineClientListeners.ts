export function describeEngineError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

export function invokeListenerSafely(listener: () => void): void {
  try {
    listener();
  } catch {
    // Subscriber errors must never disrupt sibling listeners or transport flow.
  }
}
