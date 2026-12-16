import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  create,
  createFileRegistry,
  fromBinary,
  setExtension,
  toBinary,
} from "@bufbuild/protobuf";
import {
  CodeGeneratorRequestSchema,
  CodeGeneratorResponseSchema,
  DescriptorProtoSchema,
  FieldDescriptorProto_Label,
  FieldDescriptorProto_Type,
  FieldDescriptorProtoSchema,
  FieldOptionsSchema,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
  file_google_protobuf_descriptor,
  MethodDescriptorProtoSchema,
  OneofDescriptorProtoSchema,
  ServiceDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt";
import {
  collectFileGuards,
  findWellFormedExtension,
  validateWellFormedAnnotations,
} from "../scripts/protocGenTearleadsGuards";
import { file_tearleads_core_v1_identity } from "./generated/tearleads/core/v1/identity_pb";
import {
  file_tearleads_core_v1_rpc,
  require_well_formed,
} from "./generated/tearleads/core/v1/rpc_pb";
import { file_tearleads_engine_billing_v1_billing } from "./generated/tearleads/engine/billing/v1/billing_pb";
import { file_tearleads_engine_v1_backup } from "./generated/tearleads/engine/v1/backup_pb";
import { file_tearleads_engine_v1_blobs } from "./generated/tearleads/engine/v1/blobs_pb";

type FieldDesc = ReturnType<typeof create<typeof FieldDescriptorProtoSchema>>;
type MessageDesc = ReturnType<typeof create<typeof DescriptorProtoSchema>>;

function wellFormedOptions() {
  const options = create(FieldOptionsSchema);
  setExtension(options, require_well_formed, true);
  return options;
}

function makeField(
  name: string,
  number: number,
  type: FieldDescriptorProto_Type,
  extra: {
    readonly repeated?: boolean;
    readonly typeName?: string;
    readonly oneofIndex?: number;
    readonly wellFormed?: boolean;
  } = {},
): FieldDesc {
  return create(FieldDescriptorProtoSchema, {
    label: extra.repeated
      ? FieldDescriptorProto_Label.REPEATED
      : FieldDescriptorProto_Label.OPTIONAL,
    name,
    number,
    type,
    ...(extra.typeName ? { typeName: extra.typeName } : {}),
    ...(extra.oneofIndex !== undefined ? { oneofIndex: extra.oneofIndex } : {}),
    ...(extra.wellFormed ? { options: wellFormedOptions() } : {}),
  });
}

function makeMessage(
  name: string,
  field: FieldDesc[] = [],
  extra: {
    readonly nestedType?: MessageDesc[];
    readonly oneofNames?: readonly string[];
    readonly mapEntry?: boolean;
  } = {},
): MessageDesc {
  return create(DescriptorProtoSchema, {
    field,
    name,
    ...(extra.nestedType ? { nestedType: extra.nestedType } : {}),
    ...(extra.oneofNames
      ? {
          oneofDecl: extra.oneofNames.map((n) =>
            create(OneofDescriptorProtoSchema, { name: n }),
          ),
        }
      : {}),
    ...(extra.mapEntry ? { options: { mapEntry: true } } : {}),
  });
}

function buildTestFile(
  fileName: string,
  serviceName: string,
  methodName: string,
  inputType: string,
  outputType: string,
  messageType: MessageDesc[],
) {
  const fileProto = create(FileDescriptorProtoSchema, {
    dependency: [file_tearleads_core_v1_rpc.proto.name],
    messageType,
    name: fileName,
    package: "tearleads.test.v1",
    service: [
      create(ServiceDescriptorProtoSchema, {
        method: [
          create(MethodDescriptorProtoSchema, {
            inputType,
            name: methodName,
            outputType,
          }),
        ],
        name: serviceName,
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
  const file = registry.getFile(fileProto.name);
  if (file === undefined) {
    throw new Error(`missing file ${fileProto.name}`);
  }
  const ext = findWellFormedExtension([file_tearleads_core_v1_rpc, file]);
  return { ext, file };
}

describe("protocGenTearleads [(require_well_formed) = true] validation", () => {
  test("collects guards for real Identity, EngineBlob, and EngineBilling schemas", () => {
    const ext = findWellFormedExtension([
      file_tearleads_core_v1_rpc,
      file_tearleads_core_v1_identity,
      file_tearleads_engine_v1_backup,
      file_tearleads_engine_v1_blobs,
      file_tearleads_engine_billing_v1_billing,
    ]);
    expect(ext).toBeDefined();
    validateWellFormedAnnotations(
      [
        file_tearleads_core_v1_identity,
        file_tearleads_engine_v1_backup,
        file_tearleads_engine_v1_blobs,
        file_tearleads_engine_billing_v1_billing,
      ],
      ext,
    );
    expect(
      collectFileGuards(file_tearleads_core_v1_identity, ext).get(
        "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint",
      ),
    ).toEqual([
      {
        label: "identity trust domain",
        path: [{ fieldLocalName: "identityTrustDomain", repeated: false }],
      },
      {
        label: "user id",
        path: [{ fieldLocalName: "userId", repeated: false }],
      },
    ]);
    expect(
      collectFileGuards(file_tearleads_engine_v1_blobs, ext).get(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
      ),
    ).toEqual([
      {
        label: "storage key",
        path: [{ fieldLocalName: "storageKey", repeated: false }],
      },
      {
        label: "encryption.blob namespace",
        path: [
          { fieldLocalName: "encryption", repeated: false },
          { fieldLocalName: "blobNamespace", repeated: false },
        ],
      },
    ]);
    expect(
      collectFileGuards(file_tearleads_engine_billing_v1_billing, ext).get(
        "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
      ),
    ).toEqual([
      {
        label: "billing.organization id",
        path: [
          { fieldLocalName: "billing", repeated: false },
          { fieldLocalName: "organizationId", repeated: false },
        ],
      },
    ]);
  });

  test("accepts direct, nested singular, and repeated nested string fields on unary RPC inputs", () => {
    const { ext, file } = buildTestFile(
      "tearleads/test/v1/valid.proto",
      "TestService",
      "Check",
      ".tearleads.test.v1.ValidRequest",
      ".tearleads.test.v1.ValidResponse",
      [
        makeMessage(
          "ValidRequest",
          [
            makeField("user_id", 1, FieldDescriptorProto_Type.STRING, {
              wellFormed: true,
            }),
            makeField("tags", 2, FieldDescriptorProto_Type.STRING, {
              repeated: true,
              wellFormed: true,
            }),
            makeField("inner", 3, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.ValidRequest.Inner",
            }),
            makeField("items", 4, FieldDescriptorProto_Type.MESSAGE, {
              repeated: true,
              typeName: ".tearleads.test.v1.ValidRequest.Inner",
            }),
          ],
          {
            nestedType: [
              makeMessage("Inner", [
                makeField("label", 1, FieldDescriptorProto_Type.STRING, {
                  wellFormed: true,
                }),
              ]),
            ],
          },
        ),
        makeMessage("ValidResponse"),
      ],
    );

    validateWellFormedAnnotations([file], ext);
    expect(
      collectFileGuards(file, ext).get("tearleads.test.v1.TestService/Check"),
    ).toEqual([
      {
        label: "user id",
        path: [{ fieldLocalName: "userId", repeated: false }],
      },
      {
        label: "tags",
        path: [{ fieldLocalName: "tags", repeated: true }],
      },
      {
        label: "inner.label",
        path: [
          { fieldLocalName: "inner", repeated: false },
          { fieldLocalName: "label", repeated: false },
        ],
      },
      {
        label: "items.label",
        path: [
          { fieldLocalName: "items", repeated: true },
          { fieldLocalName: "label", repeated: false },
        ],
      },
    ]);
  });

  test("rejects [(require_well_formed) = true] on response/unused and non-string fields", () => {
    const resp = buildTestFile(
      "tearleads/test/v1/response.proto",
      "ResponseService",
      "Read",
      ".tearleads.test.v1.EmptyRequest",
      ".tearleads.test.v1.AnnotatedResponse",
      [
        makeMessage("EmptyRequest"),
        makeMessage("AnnotatedResponse", [
          makeField("value", 1, FieldDescriptorProto_Type.STRING, {
            wellFormed: true,
          }),
        ]),
      ],
    );
    expect(() => validateWellFormedAnnotations([resp.file], resp.ext)).toThrow(
      "only supported on unary RPC request messages",
    );

    const bytes = buildTestFile(
      "tearleads/test/v1/bytes.proto",
      "BytesService",
      "Send",
      ".tearleads.test.v1.BytesRequest",
      ".tearleads.test.v1.BytesResponse",
      [
        makeMessage("BytesRequest", [
          makeField("raw_bytes", 1, FieldDescriptorProto_Type.BYTES, {
            wellFormed: true,
          }),
        ]),
        makeMessage("BytesResponse"),
      ],
    );
    expect(() =>
      validateWellFormedAnnotations([bytes.file], bytes.ext),
    ).toThrow("only supported on string or repeated string fields");
  });

  test("rejects [(require_well_formed) = true] in oneof, map values, and recursive cycles", () => {
    const sharedChild = makeMessage("SharedChild", [
      makeField("label", 1, FieldDescriptorProto_Type.STRING, {
        wellFormed: true,
      }),
    ]);

    const directOneof = buildTestFile(
      "tearleads/test/v1/oneof_direct.proto",
      "ChoiceService",
      "Choose",
      ".tearleads.test.v1.ChoiceRequest",
      ".tearleads.test.v1.ChoiceResponse",
      [
        makeMessage(
          "ChoiceRequest",
          [
            makeField("token", 1, FieldDescriptorProto_Type.STRING, {
              oneofIndex: 0,
              wellFormed: true,
            }),
          ],
          { oneofNames: ["choice"] },
        ),
        makeMessage("ChoiceResponse"),
      ],
    );
    expect(() =>
      validateWellFormedAnnotations([directOneof.file], directOneof.ext),
    ).toThrow(/not supported on oneof field/);

    const nestedOneof = buildTestFile(
      "tearleads/test/v1/oneof_nested.proto",
      "NestedOneofService",
      "Call",
      ".tearleads.test.v1.NestedOneofRequest",
      ".tearleads.test.v1.NestedOneofResponse",
      [
        sharedChild,
        makeMessage(
          "NestedOneofRequest",
          [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("oneof_child", 2, FieldDescriptorProto_Type.MESSAGE, {
              oneofIndex: 0,
              typeName: ".tearleads.test.v1.SharedChild",
            }),
          ],
          { oneofNames: ["alt"] },
        ),
        makeMessage("NestedOneofResponse"),
      ],
    );
    validateWellFormedAnnotations([nestedOneof.file], nestedOneof.ext);
    expect(() => collectFileGuards(nestedOneof.file, nestedOneof.ext)).toThrow(
      /Oneof field tearleads\.test\.v1\.NestedOneofRequest\.oneof_child/,
    );

    const mapBuilt = buildTestFile(
      "tearleads/test/v1/map.proto",
      "MapService",
      "Put",
      ".tearleads.test.v1.MapRequest",
      ".tearleads.test.v1.MapResponse",
      [
        sharedChild,
        makeMessage(
          "MapRequest",
          [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("entries", 2, FieldDescriptorProto_Type.MESSAGE, {
              repeated: true,
              typeName: ".tearleads.test.v1.MapRequest.EntriesEntry",
            }),
          ],
          {
            nestedType: [
              makeMessage(
                "EntriesEntry",
                [
                  makeField("key", 1, FieldDescriptorProto_Type.STRING),
                  makeField("value", 2, FieldDescriptorProto_Type.MESSAGE, {
                    typeName: ".tearleads.test.v1.SharedChild",
                  }),
                ],
                { mapEntry: true },
              ),
            ],
          },
        ),
        makeMessage("MapResponse"),
      ],
    );
    validateWellFormedAnnotations([mapBuilt.file], mapBuilt.ext);
    expect(() => collectFileGuards(mapBuilt.file, mapBuilt.ext)).toThrow(
      /Map field tearleads\.test\.v1\.MapRequest\.entries/,
    );

    const recursive = buildTestFile(
      "tearleads/test/v1/tree.proto",
      "TreeService",
      "Walk",
      ".tearleads.test.v1.TreeNode",
      ".tearleads.test.v1.TreeResponse",
      [
        makeMessage("TreeNode", [
          makeField("name", 1, FieldDescriptorProto_Type.STRING, {
            wellFormed: true,
          }),
          makeField("child", 2, FieldDescriptorProto_Type.MESSAGE, {
            typeName: ".tearleads.test.v1.TreeNode",
          }),
        ]),
        makeMessage("TreeResponse"),
      ],
    );
    validateWellFormedAnnotations([recursive.file], recursive.ext);
    expect(() => collectFileGuards(recursive.file, recursive.ext)).toThrow(
      /Recursive message tearleads\.test\.v1\.TreeNode cannot use/,
    );
  });

  test("emits nested repeated guard loops (item / item1) through protocGenTearleads", () => {
    const strField = FieldDescriptorProto_Type.STRING;
    const msgField = FieldDescriptorProto_Type.MESSAGE;
    const groupMsg = makeMessage("Group", [
      makeField("labels", 1, strField, { repeated: true, wellFormed: true }),
    ]);
    const reqMsg = makeMessage(
      "BatchRequest",
      [
        makeField("tags", 1, strField, { repeated: true, wellFormed: true }),
        makeField("groups", 2, msgField, {
          repeated: true,
          typeName: ".tearleads.test.v1.BatchRequest.Group",
        }),
      ],
      { nestedType: [groupMsg] },
    );
    const { file } = buildTestFile(
      "tearleads/test/v1/repeated_emit.proto",
      "BatchService",
      "Apply",
      ".tearleads.test.v1.BatchRequest",
      ".tearleads.test.v1.BatchResponse",
      [reqMsg, makeMessage("BatchResponse")],
    );
    const reqBytes = toBinary(
      CodeGeneratorRequestSchema,
      create(CodeGeneratorRequestSchema, {
        fileToGenerate: [file.proto.name],
        parameter: "target=ts,import_extension=none",
        protoFile: [
          file_google_protobuf_descriptor.proto,
          file_tearleads_core_v1_rpc.proto,
          file.proto,
        ],
      }),
    );
    const proc = Bun.spawnSync(
      ["bun", resolve(import.meta.dir, "../scripts/protocGenTearleads.ts")],
      { stderr: "pipe", stdin: reqBytes, stdout: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const resp = fromBinary(CodeGeneratorResponseSchema, proc.stdout);
    expect(resp.error ?? "").toBe("");
    const content = resp.file[0]?.content ?? "";
    for (const line of [
      "for (const item of request?.tags ?? []) {",
      'assertWellFormedString("tags", item);',
      "for (const item of request?.groups ?? []) {",
      "for (const item1 of item?.labels ?? []) {",
      'assertWellFormedString("groups.labels", item1);',
    ]) {
      expect(content).toContain(line);
    }
    expect(content).not.toContain("createAsyncBatchServiceClient");
  });
});
