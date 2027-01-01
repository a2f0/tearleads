import type { z } from "zod";
import { reportIssue } from "../schema";

/** A page of a key log holds at most one keyring, its newest epoch's. */
export function refineSingleKeyring<Field extends string>(
  log: string,
  field: Field,
) {
  return (
    {
      epochs,
    }: { readonly epochs: readonly Readonly<Record<Field, unknown>>[] },
    context: z.RefinementCtx,
  ): void => {
    if (epochs.filter((epoch) => epoch[field] !== null).length > 1) {
      reportIssue(
        context,
        `${log} pages contain at most one keyring`,
        "epochs",
      );
    }
  };
}
