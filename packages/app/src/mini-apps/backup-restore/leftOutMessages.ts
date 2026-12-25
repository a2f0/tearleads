/** Says that a restore left out moves and links that waited in the backup. */
export function droppedMovesMessage(count: number): string {
  return count === 1
    ? "This backup had 1 move or link that was not synced yet. It was left out. Move or link that item again if you still want to."
    : `This backup had ${count} moves or links that were not synced yet. They were left out. Move or link those items again if you still want to.`;
}

/** Says that a restore left out files that the backup names, but does not have. */
export function droppedFilesMessage(count: number): string {
  return count === 1
    ? "1 attached file was not uploaded yet, and this backup does not have it. It was left out. Attach it again if you still have it."
    : `${count} attached files were not uploaded yet, and this backup does not have them. They were left out. Attach them again if you still have them.`;
}
