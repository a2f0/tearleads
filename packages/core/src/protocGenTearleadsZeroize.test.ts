import { describe, expect, test } from "bun:test";
import { create, createFileRegistry } from "@bufbuild/protobuf";
import {
  EnumDescriptorProtoSchema,
  EnumValueDescriptorProtoSchema,
  FieldDescriptorProto_Type,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
  file_google_protobuf_descriptor,
  MethodDescriptorProtoSchema,
  ServiceDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt";
import {
  findZeroizeExtension,
  validateZeroizeAnnotations,
} from "../scripts/protocGenTearleadsGuards";
import { runProtocGenTearleads } from "./engineWasm.testUtils";
import { file_tearleads_core_v1_rpc } from "./generated/tearleads/core/v1/rpc_pb";
import { file_tearleads_engine_v1_documents } from "./generated/tearleads/engine/v1/documents_pb";
import { file_tearleads_engine_v1_sync } from "./generated/tearleads/engine/v1/sync_pb";
import { file_tearleads_engine_v1_sync_types } from "./generated/tearleads/engine/v1/sync_types_pb";
import {
  type MessageDesc,
  makeTestField as makeField,
  makeTestMessage as makeMessage,
} from "./protocGenTearleads.testUtils";

function buildTestRegistry(messageType: MessageDesc[], includeEnum = false) {
  const fileProto = create(FileDescriptorProtoSchema, {
    dependency: [file_tearleads_core_v1_rpc.proto.name],
    ...(includeEnum
      ? {
          enumType: [
            create(EnumDescriptorProtoSchema, {
              name: "SampleKind",
              value: [
                create(EnumValueDescriptorProtoSchema, {
                  name: "SAMPLE_KIND_UNSPECIFIED",
                  number: 0,
                }),
              ],
            }),
          ],
        }
      : {}),
    messageType,
    name: "tearleads/test/v1/zeroize.proto",
    package: "tearleads.test.v1",
    service: [
      create(ServiceDescriptorProtoSchema, {
        method: [
          create(MethodDescriptorProtoSchema, {
            inputType: ".tearleads.test.v1.Req",
            name: "Run",
            outputType: ".tearleads.test.v1.Req",
          }),
        ],
        name: "TestService",
      }),
    ],
    syntax: "proto3",
  });
  const registry = createFileRegistry(
    create(FileDescriptorSetSchema, {
      file: [
        file_google_protobuf_descriptor.proto,
        file_tearleads_core_v1_rpc.proto,
        fileProto,
      ],
    }),
  );
  const testFile = registry.getFile("tearleads/test/v1/zeroize.proto");
  if (!testFile) {
    throw new Error("missing synthetic test file");
  }
  const rpcFile = registry.getFile(file_tearleads_core_v1_rpc.proto.name);
  if (!rpcFile) {
    throw new Error("missing rpc file");
  }
  const ext = findZeroizeExtension([rpcFile, testFile]);
  if (!ext) {
    throw new Error("missing tearleads.core.v1.zeroize extension");
  }
  return { ext, fileProto, testFile };
}

describe("protocGenTearleads zeroize option validation", () => {
  test("accepts real repository schemas with zeroize annotations", () => {
    const ext = findZeroizeExtension([file_tearleads_core_v1_rpc]);
    expect(ext?.typeName).toBe("tearleads.core.v1.zeroize");
    expect(() =>
      validateZeroizeAnnotations(
        [
          file_tearleads_core_v1_rpc,
          file_tearleads_engine_v1_documents,
          file_tearleads_engine_v1_sync,
          file_tearleads_engine_v1_sync_types,
        ],
        ext,
      ),
    ).not.toThrow();
  });

  test("accepts scalar, optional, repeated, oneof, and map string/bytes fields", () => {
    const strMapEntry = makeMessage(
      "SecretStringsEntry",
      [
        makeField("key", 1, FieldDescriptorProto_Type.STRING),
        makeField("value", 2, FieldDescriptorProto_Type.STRING),
      ],
      { mapEntry: true },
    );
    const bytesMapEntry = makeMessage(
      "SecretBytesEntry",
      [
        makeField("key", 1, FieldDescriptorProto_Type.STRING),
        makeField("value", 2, FieldDescriptorProto_Type.BYTES),
      ],
      { mapEntry: true },
    );
    const { ext, testFile } = buildTestRegistry([
      makeMessage(
        "Req",
        [
          makeField("raw", 1, FieldDescriptorProto_Type.BYTES, {
            zeroize: true,
          }),
          makeField("pass", 2, FieldDescriptorProto_Type.STRING, {
            oneofIndex: 1,
            proto3Optional: true,
            zeroize: true,
          }),
          makeField("lines", 3, FieldDescriptorProto_Type.STRING, {
            repeated: true,
            zeroize: true,
          }),
          makeField("chunks", 4, FieldDescriptorProto_Type.BYTES, {
            repeated: true,
            zeroize: true,
          }),
          makeField("text_arm", 5, FieldDescriptorProto_Type.STRING, {
            oneofIndex: 0,
            zeroize: true,
          }),
          makeField("bytes_arm", 6, FieldDescriptorProto_Type.BYTES, {
            oneofIndex: 0,
            zeroize: true,
          }),
          makeField("secret_strings", 7, FieldDescriptorProto_Type.MESSAGE, {
            repeated: true,
            typeName: ".tearleads.test.v1.Req.SecretStringsEntry",
            zeroize: true,
          }),
          makeField("secret_bytes", 8, FieldDescriptorProto_Type.MESSAGE, {
            repeated: true,
            typeName: ".tearleads.test.v1.Req.SecretBytesEntry",
            zeroize: true,
          }),
        ],
        {
          nestedType: [strMapEntry, bytesMapEntry],
          oneofNames: ["payload", "_pass"],
        },
      ),
    ]);
    expect(() => validateZeroizeAnnotations([testFile], ext)).not.toThrow();
  });

  test("rejects zeroize on integer, bool, enum, message, and non-string/bytes map values", () => {
    const intMapEntry = makeMessage(
      "CountsEntry",
      [
        makeField("key", 1, FieldDescriptorProto_Type.STRING),
        makeField("value", 2, FieldDescriptorProto_Type.INT64),
      ],
      { mapEntry: true },
    );
    const cases: readonly {
      readonly name: string;
      readonly messages: MessageDesc[];
      readonly includeEnum?: boolean;
    }[] = [
      {
        messages: [
          makeMessage("Req", [
            makeField("count", 1, FieldDescriptorProto_Type.UINT64, {
              zeroize: true,
            }),
          ]),
        ],
        name: "uint64",
      },
      {
        messages: [
          makeMessage("Req", [
            makeField("flag", 1, FieldDescriptorProto_Type.BOOL, {
              zeroize: true,
            }),
          ]),
        ],
        name: "bool",
      },
      {
        includeEnum: true,
        messages: [
          makeMessage("Req", [
            makeField("kind", 1, FieldDescriptorProto_Type.ENUM, {
              typeName: ".tearleads.test.v1.SampleKind",
              zeroize: true,
            }),
          ]),
        ],
        name: "enum",
      },
      {
        messages: [
          makeMessage("Inner"),
          makeMessage("Req", [
            makeField("inner", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.Inner",
              zeroize: true,
            }),
          ]),
        ],
        name: "message",
      },
      {
        messages: [
          makeMessage(
            "Req",
            [
              makeField("counts", 1, FieldDescriptorProto_Type.MESSAGE, {
                repeated: true,
                typeName: ".tearleads.test.v1.Req.CountsEntry",
                zeroize: true,
              }),
            ],
            { nestedType: [intMapEntry] },
          ),
        ],
        name: "map<string, int64>",
      },
    ];

    for (const testCase of cases) {
      const { ext, testFile } = buildTestRegistry(
        testCase.messages,
        testCase.includeEnum === true,
      );
      expect(() => validateZeroizeAnnotations([testFile], ext)).toThrow(
        /tearleads\.core\.v1\.zeroize/,
      );
    }
  });

  test("protocGenTearleads CLI rejects unsupported zeroize field end-to-end", () => {
    const { fileProto } = buildTestRegistry([
      makeMessage("Req", [
        makeField("secret_num", 1, FieldDescriptorProto_Type.UINT64, {
          zeroize: true,
        }),
      ]),
    ]);
    expect(() => runProtocGenTearleads(fileProto)).toThrow(
      /tearleads\.core\.v1\.zeroize.*tearleads\.test\.v1\.Req\.secret_num/,
    );
  });
});
