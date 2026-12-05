import { createContext, type PropsWithChildren, useContext } from "react";
import type { AppHostConfig } from "../../host/AppHostConfig";

const AppHostConfigContext = createContext<AppHostConfig | null>(null);

export function AppHostConfigProvider({
  children,
  value,
}: PropsWithChildren<{ value: AppHostConfig }>) {
  return (
    <AppHostConfigContext.Provider value={value}>
      {children}
    </AppHostConfigContext.Provider>
  );
}

export function useAppHostConfig() {
  const context = useContext(AppHostConfigContext);
  if (!context) {
    throw new Error(
      "useAppHostConfig must be used within an AppHostConfigProvider.",
    );
  }
  return context;
}

/**
 * The host config, or null outside a provider: for reads that have a sensible
 * default without one, such as the build target a device descriptor names.
 */
export function useOptionalAppHostConfig(): AppHostConfig | null {
  return useContext(AppHostConfigContext);
}
