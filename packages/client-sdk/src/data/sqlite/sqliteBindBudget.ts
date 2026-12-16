/**
 * SQLite's historical default `SQLITE_MAX_VARIABLE_NUMBER`. Some hosts raise
 * it, but the SDK runs on several SQLite builds, so every statement it batches
 * stays within this budget.
 */
const SQLITE_BOUND_VARIABLE_BUDGET = 999;

/**
 * Rows (or list entries) one statement may carry when each binds
 * `variablesPerRow` values on top of `fixedVariables` shared ones.
 */
export function sqliteRowsPerStatement(
  variablesPerRow: number,
  fixedVariables = 0,
): number {
  const rows = Math.floor(
    (SQLITE_BOUND_VARIABLE_BUDGET - fixedVariables) / variablesPerRow,
  );
  if (
    !Number.isInteger(variablesPerRow) ||
    variablesPerRow < 1 ||
    !Number.isInteger(fixedVariables) ||
    fixedVariables < 0 ||
    rows < 1
  ) {
    throw new Error("SQLite statement cannot fit its bound variables");
  }
  return rows;
}
