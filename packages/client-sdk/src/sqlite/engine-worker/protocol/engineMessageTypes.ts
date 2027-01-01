/**
 * The commands for the engine worker that `Fields` names. Each name has what
 * its command needs besides the `id` that the worker answers under, or
 * `unknown` if it needs nothing.
 */
export type EngineRequestOf<Fields> = {
  readonly [Method in keyof Fields]: {
    readonly id: number;
    readonly method: Method;
  } & Fields[Method];
}[keyof Fields];

/** The answers of the engine worker that `Fields` names, told apart by `kind`. */
export type EngineResultOf<Fields> = {
  readonly [Kind in keyof Fields]: { readonly kind: Kind } & Fields[Kind];
}[keyof Fields];

/** The commands of `Request` before the sender gives them an `id`. */
export type WithoutRequestId<Request> = Request extends { readonly id: number }
  ? Omit<Request, "id">
  : never;

/** The commands that `Fields` names, before the sender gives them an `id`. */
export type EngineCommandOf<Fields> = WithoutRequestId<EngineRequestOf<Fields>>;
