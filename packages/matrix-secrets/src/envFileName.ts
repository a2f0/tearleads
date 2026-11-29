/**
 * Whether a file is named like a `.env` file: `.env`, `.env.local`,
 * `app.env`, or `app.env.local`. It is the rule the app uses for a file
 * dropped into a folder, so both make the same files `.env` documents. The
 * reader leaves out every name with a leading dot before asking.
 */
export function isEnvFileName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized.endsWith(".env") ||
    normalized.startsWith(".env.") ||
    /\.env\.[a-z0-9_-]+$/u.test(normalized)
  );
}
