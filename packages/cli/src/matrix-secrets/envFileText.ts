import { isValidEnvFileVariableName } from "@tearleads/client-sdk";

// A value a shell assignment keeps as it is, with no quotes: no space, quote,
// `$`, glob, or `~`, which a shell would expand.
const BARE_VALUE = /^[A-Za-z0-9_@%+=:,./-]*$/u;
// Inside double quotes a shell still expands `$`, `` ` ``, and `\`.
const DOUBLE_QUOTED_SPECIAL = /["$`\\]/u;
// The parser reads one line per variable, and a shell variable holds no NUL.
const UNWRITABLE_CHARACTER = /[\r\n\0]/u;

/** One variable of a `.env` document. */
export interface EnvVariable {
  readonly key: string;
  readonly value: string;
}

/** A variable's `.env` line, or why no line can hold it. */
export type EnvFileLine =
  | { readonly line: string }
  | { readonly problem: string };

/**
 * The variable as one `.env` line that both readers of a matrix-secrets
 * `.env` file read back as `value`: a shell sourcing it, as the release
 * scripts do, and `parseEnvFileText`, which strips one pair of quotes and
 * expands nothing. A value no line can quote for both, one that spans lines,
 * and a key that is not a variable name get a problem naming the key.
 */
export function envFileLine({ key, value }: EnvVariable): EnvFileLine {
  if (!isValidEnvFileVariableName(key)) {
    return {
      problem: key
        ? `${JSON.stringify(key)} is not a variable name`
        : "a variable has a value but no name",
    };
  }
  if (UNWRITABLE_CHARACTER.test(value)) {
    return { problem: `the value of ${key} spans lines or holds a NUL` };
  }
  if (BARE_VALUE.test(value)) return { line: `${key}=${value}` };
  if (!value.includes("'")) return { line: `${key}='${value}'` };
  if (!DOUBLE_QUOTED_SPECIAL.test(value)) return { line: `${key}="${value}"` };
  return {
    problem: `the value of ${key} holds a ' and also one of " $ \` \\, which no .env line quotes alike for a shell and the app`,
  };
}
