import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";

export function gateTransactionMethod(input: {
  readonly createMethodWrapper: () => (
    original: (...args: unknown[]) => unknown,
    transaction: DatabaseTransaction,
  ) => (...args: unknown[]) => unknown;
  readonly database: ApiDatabase;
  readonly methodName: "execute" | "select";
}): ApiDatabase {
  return new Proxy(input.database, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "transaction" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (callback: (tx: DatabaseTransaction) => Promise<unknown>) =>
        value.call(target, (tx: DatabaseTransaction) => {
          const wrapMethod = input.createMethodWrapper();
          const gatedTx = new Proxy(tx, {
            get(transaction, txProperty) {
              const txValue = Reflect.get(transaction, txProperty, transaction);
              if (
                txProperty !== input.methodName ||
                typeof txValue !== "function"
              ) {
                return typeof txValue === "function"
                  ? txValue.bind(transaction)
                  : txValue;
              }
              return wrapMethod(
                txValue as (...args: unknown[]) => unknown,
                transaction,
              );
            },
          }) as DatabaseTransaction;
          return callback(gatedTx);
        });
    },
  }) as ApiDatabase;
}
