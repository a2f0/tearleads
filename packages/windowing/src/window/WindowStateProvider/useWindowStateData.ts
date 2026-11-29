import { windowStateContext } from "./context";

export const useWindowStateData = windowStateContext.useRequired;
export const useOptionalWindowStateData = windowStateContext.useOptional;
