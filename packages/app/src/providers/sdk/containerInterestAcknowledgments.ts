/** Keep late responses from overwriting a newer declaration for the same ID. */
export class ContainerInterestAcknowledgments {
  private readonly pending = new Map<
    string,
    { ids: readonly string[]; generation: number }
  >();
  private readonly latestByContainer = new Map<string, string>();

  get hasPending(): boolean {
    return this.pending.size > 0;
  }

  register(
    declarationId: string,
    ids: readonly string[],
    generation: number,
  ): void {
    this.pending.set(declarationId, { ids, generation });
    for (const id of ids) this.latestByContainer.set(id, declarationId);
  }

  apply(
    declarationId: string,
    acceptedIds: readonly string[],
    declared: Set<string>,
    generation: number,
  ): { processed: boolean; refusedCount: number; retry: boolean } {
    const request = this.pending.get(declarationId);
    if (!request) return { processed: false, refusedCount: 0, retry: false };
    this.pending.delete(declarationId);
    const accepted = new Set(acceptedIds);
    let refusedCount = 0;
    for (const id of request.ids) {
      if (this.latestByContainer.get(id) !== declarationId) continue;
      this.latestByContainer.delete(id);
      if (!accepted.has(id) && declared.delete(id)) refusedCount += 1;
    }
    return {
      processed: true,
      refusedCount,
      retry: refusedCount > 0 && generation > request.generation,
    };
  }

  invalidate(containerId?: string): void {
    if (containerId === undefined) this.latestByContainer.clear();
    else this.latestByContainer.delete(containerId);
  }

  stop(): void {
    this.pending.clear();
    this.latestByContainer.clear();
  }
}
