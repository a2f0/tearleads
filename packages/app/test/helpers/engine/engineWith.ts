import type { EngineClient } from "@tearleads/client-sdk";

type Dispatch = EngineClient["dispatch"];

/** The engine `client` with some of its methods replaced. */
export function engineWith(
  client: EngineClient,
  replaced: Partial<EngineClient>,
): EngineClient {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(
        Object.hasOwn(replaced, key) ? replaced : target,
        key,
      );
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The engine `client` behind a `dispatch` that a test can watch or extend. */
export function engineWithDispatch(
  client: EngineClient,
  wrap: (
    command: Parameters<Dispatch>[0],
    send: Dispatch,
  ) => ReturnType<Dispatch>,
): EngineClient {
  const send: Dispatch = (command) => client.dispatch(command);
  return engineWith(client, {
    dispatch: ((command: Parameters<Dispatch>[0]) =>
      wrap(command, send)) as Dispatch,
  });
}
