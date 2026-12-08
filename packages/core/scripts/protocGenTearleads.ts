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
  validateWellFormedAnnotations,
  type WellFormedGuard,
} from "./protocGenTearleadsGuards";

function printServiceInterface(
  f: GeneratedFile,
  service: DescService,
  messageInitShape: ImportSymbol,
): void {
  const clientInterfaceName = `${service.name}Client`;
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
      respShape,
      ";",
    );
  }
  f.print("}");
  f.print();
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
    if (guard.repeated) {
      f.print(
        "      for (const item of request?.",
        guard.fieldLocalName,
        " ?? []) {",
      );
      f.print(
        "        ",
        assertWellFormedImport,
        "(",
        f.string(guard.label),
        ", item);",
      );
      f.print("      }");
    } else {
      f.print(
        "      ",
        assertWellFormedImport,
        "(",
        f.string(guard.label),
        ", request?.",
        guard.fieldLocalName,
        ");",
      );
    }
  }
}

function printServiceFactory(
  f: GeneratedFile,
  service: DescService,
  transportImport: ImportSymbol,
  rpcImport: ImportSymbol,
  assertWellFormedImport: ImportSymbol | undefined,
  guardsByMethod: ReadonlyMap<string, readonly WellFormedGuard[]>,
): void {
  const clientInterfaceName = `${service.name}Client`;
  const factoryName = `create${service.name}Client`;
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
    f.print("    ", method.localName, "(request) {");
    printMethodGuards(
      f,
      guardsByMethod.get(fullMethod) ?? [],
      assertWellFormedImport,
    );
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
      const guardsByMethod = collectFileGuards(file, requireWellFormedExt);
      const assertWellFormedImport =
        guardsByMethod.size > 0
          ? f.import("assertWellFormedString", "../rpc")
          : undefined;

      for (const service of file.services) {
        printServiceInterface(f, service, messageInitShape);
        printServiceFactory(
          f,
          service,
          transportImport,
          rpcImport,
          assertWellFormedImport,
          guardsByMethod,
        );
      }
    }
  },
});

runNodeJs(plugin);
