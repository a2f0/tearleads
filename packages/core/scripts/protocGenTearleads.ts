import type { DescService } from "@bufbuild/protobuf";
import {
  createEcmaScriptPlugin,
  type GeneratedFile,
  type ImportSymbol,
  runNodeJs,
} from "@bufbuild/protoplugin";
import {
  collectFileGuards,
  findWellFormedExtension,
  findZeroizeExtension,
  validateWellFormedAnnotations,
  validateZeroizeAnnotations,
  type WellFormedGuard,
} from "./protocGenTearleadsGuards";

function printServiceInterface(
  f: GeneratedFile,
  service: DescService,
  messageInitShape: ImportSymbol,
  isAsync: boolean,
): void {
  const clientInterfaceName = isAsync
    ? `Async${service.name}Client`
    : `${service.name}Client`;
  f.print(f.jsDoc(service));
  f.print(f.export("interface", clientInterfaceName), " {");
  for (const method of service.methods) {
    if (method.methodKind !== "unary") {
      throw new Error(
        `Streaming RPC ${service.typeName}/${method.name} is not supported across the unary WASM FFI boundary`,
      );
    }
    const reqSchema = f.importSchema(method.input, true);
    const respShape = f.importShape(method.output);
    f.print(
      "  readonly ",
      method.localName,
      ": (request?: ",
      messageInitShape,
      "<typeof ",
      reqSchema,
      ">) => ",
      ...(isAsync ? ["Promise<", respShape, ">"] : [respShape]),
      ";",
    );
  }
  f.print("}");
  f.print();
}

function emitGuardSegment(
  f: GeneratedFile,
  guard: WellFormedGuard,
  assertWellFormedImport: ImportSymbol,
  index: number,
  currentExpr: string,
  indent: string,
  loopDepth: number,
): void {
  const segment = guard.path[index];
  if (segment === undefined) {
    return;
  }
  const nextExpr = `${currentExpr}?.${segment.fieldLocalName}`;
  const isLeaf = index === guard.path.length - 1;
  if (segment.repeated) {
    const itemVar = loopDepth === 0 ? "item" : `item${loopDepth}`;
    f.print(indent, "for (const ", itemVar, " of ", nextExpr, " ?? []) {");
    if (isLeaf) {
      f.print(
        indent,
        "  ",
        assertWellFormedImport,
        "(",
        f.string(guard.label),
        ", ",
        itemVar,
        ");",
      );
    } else {
      emitGuardSegment(
        f,
        guard,
        assertWellFormedImport,
        index + 1,
        itemVar,
        `${indent}  `,
        loopDepth + 1,
      );
    }
    f.print(indent, "}");
    return;
  }
  if (isLeaf) {
    f.print(
      indent,
      assertWellFormedImport,
      "(",
      f.string(guard.label),
      ", ",
      nextExpr,
      ");",
    );
    return;
  }
  emitGuardSegment(
    f,
    guard,
    assertWellFormedImport,
    index + 1,
    nextExpr,
    indent,
    loopDepth,
  );
}

function printMethodGuards(
  f: GeneratedFile,
  guards: readonly WellFormedGuard[],
  assertWellFormedImport: ImportSymbol | undefined,
): void {
  if (assertWellFormedImport === undefined) {
    return;
  }
  for (const guard of guards) {
    emitGuardSegment(
      f,
      guard,
      assertWellFormedImport,
      0,
      "request",
      "      ",
      0,
    );
  }
}

function printServiceFactory(
  f: GeneratedFile,
  service: DescService,
  transportImport: ImportSymbol,
  rpcImport: ImportSymbol,
  assertWellFormedImport: ImportSymbol | undefined,
  guardsByMethod: ReadonlyMap<string, readonly WellFormedGuard[]>,
  isAsync: boolean,
): void {
  const clientInterfaceName = isAsync
    ? `Async${service.name}Client`
    : `${service.name}Client`;
  const factoryName = isAsync
    ? `createAsync${service.name}Client`
    : `create${service.name}Client`;
  f.print(
    f.export("function", factoryName),
    "(transport: ",
    transportImport,
    "): ",
    clientInterfaceName,
    " {",
  );
  f.print("  return {");
  for (const method of service.methods) {
    const reqSchema = f.importSchema(method.input);
    const respSchema = f.importSchema(method.output);
    const fullMethod = `${service.typeName}/${method.name}`;
    const guards = guardsByMethod.get(fullMethod) ?? [];
    const asyncPrefix = isAsync && guards.length > 0 ? "async " : "";
    f.print("    ", asyncPrefix, method.localName, "(request) {");
    printMethodGuards(f, guards, assertWellFormedImport);
    f.print(
      "      return ",
      rpcImport,
      "(transport, ",
      f.string(fullMethod),
      ", ",
      reqSchema,
      ", ",
      respSchema,
      ", request);",
    );
    f.print("    },");
  }
  f.print("  };");
  f.print("}");
  f.print();
}

const plugin = createEcmaScriptPlugin({
  name: "protoc-gen-tearleads-core",
  version: "0.1.0",
  generateTs(schema) {
    const requireWellFormedExt = findWellFormedExtension(schema.allFiles);
    validateWellFormedAnnotations(schema.files, requireWellFormedExt);
    const zeroizeExt = findZeroizeExtension(schema.allFiles);
    validateZeroizeAnnotations(schema.files, zeroizeExt);

    for (const file of schema.files) {
      if (file.services.length === 0) continue;

      const f = schema.generateFile(`${file.name}_client.ts`);
      f.preamble(file);

      const messageInitShape = f.import(
        "MessageInitShape",
        "@bufbuild/protobuf",
        true,
      );
      const rpcImport = f.import("callCoreRpc", "../rpc");
      const transportImport = f.import(
        "CoreWasmTransport",
        "../transport",
        true,
      );
      const emitAsync = file.proto.package.startsWith("tearleads.engine.");
      const asyncRpcImport = emitAsync
        ? f.import("callCoreRpcAsync", "../rpc")
        : undefined;
      const asyncTransportImport = emitAsync
        ? f.import("CoreAsyncTransport", "../transport", true)
        : undefined;
      const guardsByMethod = collectFileGuards(file, requireWellFormedExt);
      const assertWellFormedImport =
        guardsByMethod.size > 0
          ? f.import("assertWellFormedString", "../rpc")
          : undefined;

      for (const service of file.services) {
        printServiceInterface(f, service, messageInitShape, false);
        printServiceFactory(
          f,
          service,
          transportImport,
          rpcImport,
          assertWellFormedImport,
          guardsByMethod,
          false,
        );
        if (asyncTransportImport && asyncRpcImport) {
          printServiceInterface(f, service, messageInitShape, true);
          printServiceFactory(
            f,
            service,
            asyncTransportImport,
            asyncRpcImport,
            assertWellFormedImport,
            guardsByMethod,
            true,
          );
        }
      }
    }
  },
});

runNodeJs(plugin);
