/*
 * Root's table frames take the compact heading row and row pitch Explorer's
 * item list and the other mini-app lists use. A list that is a view's content
 * also runs to the surface's edges and bleeds on a phone; a table inside a
 * detail or report keeps its inset (MiniAppTableEdges.css).
 */
export const ROOT_TABLE_FRAME_CLASS_NAME = {
  inset: "mini-app-table-frame--compact",
  list: "mini-app-table-frame--compact mini-app-table-frame--bleed mini-app-table-frame--edges",
} as const;
