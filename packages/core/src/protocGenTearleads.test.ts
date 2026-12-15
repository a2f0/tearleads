import { describe, expect, test } from "bun:test";
import { create, createFileRegistry, setExtension } from "@bufbuild/protobuf";
import {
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
import { file_tearleads_engine_v1_blobs } from "./generated/tearleads/engine/v1/blobs_pb";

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
) {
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

function buildTestFile(
  fileName: string,
  serviceName: string,
  methodName: string,
  inputType: string,
  outputType: string,
  messageType: ReturnType<typeof create<typeof DescriptorProtoSchema>>[],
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
      file_tearleads_engine_v1_blobs,
      file_tearleads_engine_billing_v1_billing,
    ]);
    expect(ext).toBeDefined();
    validateWellFormedAnnotations(
      [
        file_tearleads_core_v1_identity,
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
        create(DescriptorProtoSchema, {
          field: [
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
          name: "ValidRequest",
          nestedType: [
            create(DescriptorProtoSchema, {
              field: [
                makeField("label", 1, FieldDescriptorProto_Type.STRING, {
                  wellFormed: true,
                }),
              ],
              name: "Inner",
            }),
          ],
        }),
        create(DescriptorProtoSchema, { name: "ValidResponse" }),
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
        create(DescriptorProtoSchema, { name: "EmptyRequest" }),
        create(DescriptorProtoSchema, {
          field: [
            makeField("value", 1, FieldDescriptorProto_Type.STRING, {
              wellFormed: true,
            }),
          ],
          name: "AnnotatedResponse",
        }),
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
        create(DescriptorProtoSchema, {
          field: [
            makeField("raw_bytes", 1, FieldDescriptorProto_Type.BYTES, {
              wellFormed: true,
            }),
          ],
          name: "BytesRequest",
        }),
        create(DescriptorProtoSchema, { name: "BytesResponse" }),
      ],
    );
    expect(() =>
      validateWellFormedAnnotations([bytes.file], bytes.ext),
    ).toThrow("only supported on string or repeated string fields");
  });

  test("rejects [(require_well_formed) = true] in oneof, map values, and recursive cycles", () => {
    const sharedChild = create(DescriptorProtoSchema, {
      field: [
        makeField("label", 1, FieldDescriptorProto_Type.STRING, {
          wellFormed: true,
        }),
      ],
      name: "SharedChild",
    });

    const directOneof = buildTestFile(
      "tearleads/test/v1/oneof_direct.proto",
      "ChoiceService",
      "Choose",
      ".tearleads.test.v1.ChoiceRequest",
      ".tearleads.test.v1.ChoiceResponse",
      [
        create(DescriptorProtoSchema, {
          field: [
            makeField("token", 1, FieldDescriptorProto_Type.STRING, {
              oneofIndex: 0,
              wellFormed: true,
            }),
          ],
          name: "ChoiceRequest",
          oneofDecl: [create(OneofDescriptorProtoSchema, { name: "choice" })],
        }),
        create(DescriptorProtoSchema, { name: "ChoiceResponse" }),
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
        create(DescriptorProtoSchema, {
          field: [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("oneof_child", 2, FieldDescriptorProto_Type.MESSAGE, {
              oneofIndex: 0,
              typeName: ".tearleads.test.v1.SharedChild",
            }),
          ],
          name: "NestedOneofRequest",
          oneofDecl: [create(OneofDescriptorProtoSchema, { name: "alt" })],
        }),
        create(DescriptorProtoSchema, { name: "NestedOneofResponse" }),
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
        create(DescriptorProtoSchema, {
          field: [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("entries", 2, FieldDescriptorProto_Type.MESSAGE, {
              repeated: true,
              typeName: ".tearleads.test.v1.MapRequest.EntriesEntry",
            }),
          ],
          name: "MapRequest",
          nestedType: [
            create(DescriptorProtoSchema, {
              field: [
                makeField("key", 1, FieldDescriptorProto_Type.STRING),
                makeField("value", 2, FieldDescriptorProto_Type.MESSAGE, {
                  typeName: ".tearleads.test.v1.SharedChild",
                }),
              ],
              name: "EntriesEntry",
              options: { mapEntry: true },
            }),
          ],
        }),
        create(DescriptorProtoSchema, { name: "MapResponse" }),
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
        create(DescriptorProtoSchema, {
          field: [
            makeField("name", 1, FieldDescriptorProto_Type.STRING, {
              wellFormed: true,
            }),
            makeField("child", 2, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.TreeNode",
            }),
          ],
          name: "TreeNode",
        }),
        create(DescriptorProtoSchema, { name: "TreeResponse" }),
      ],
    );
    validateWellFormedAnnotations([recursive.file], recursive.ext);
    expect(() => collectFileGuards(recursive.file, recursive.ext)).toThrow(
      /Recursive message tearleads\.test\.v1\.TreeNode cannot use/,
    );
  });
});
