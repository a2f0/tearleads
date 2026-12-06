import { createEcmaScriptPlugin, runNodeJs } from "@bufbuild/protoplugin";

const plugin = createEcmaScriptPlugin({
  name: "protoc-gen-tearleads-core",
  version: "0.1.0",
  generateTs(schema) {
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

      for (const service of file.services) {
        const clientInterfaceName = `${service.name}Client`;
        const factoryName = `create${service.name}Client`;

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
    }
  },
});

runNodeJs(plugin);
