/** Small valid Code Health histories for parser, view, and site tests. */

import type { CodeHealthDay, CodeHealthHistory } from "./codeHealthTypes";

const REVISION = "a".repeat(40);

export function codeHealthDay(
  date: string,
  overrides: Partial<CodeHealthDay> = {},
): CodeHealthDay {
  return {
    date,
    revision: REVISION,
    duplication: null,
    sourceShape: null,
    schema: {
      postgresTables: 2,
      postgresIndexes: 3,
      postgresMigrations: 1,
      sqliteTables: null,
      sqliteMigrations: null,
      openApiOperations: null,
      openApiSchemas: null,
      openApiResponseFields: null,
    },
    tests: {
      bunTestFiles: 1,
      bunTestCases: 4,
      rustTests: 2,
      playwrightSpecs: 0,
      playwrightTests: 0,
      timings: null,
    },
    ...overrides,
  };
}

export function codeHealthHistory(
  overrides: Partial<CodeHealthHistory> = {},
): CodeHealthHistory {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-21T00:00:00.000Z",
    sampling: { days: "daily", analysis: "weekly", footprint: "monthly" },
    days: [codeHealthDay("2026-12-20"), codeHealthDay("2026-12-21")],
    analysis: [],
    footprint: [],
    ...overrides,
  };
}
