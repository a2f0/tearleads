import { useNamedGrants } from "../grants/namedGrants";
import { useOrgManagerModel } from "./useOrgManagerModel";

/** The model as the views get it: every grant names its person. */
export function useNamedOrgManagerModel() {
  const model = useOrgManagerModel();
  return { ...model, ...useNamedGrants(model) };
}

export type NamedOrgManagerModel = ReturnType<typeof useNamedOrgManagerModel>;
