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

function wellFormedOptions() {
  const options = create(FieldOptionsSchema);
  setExtension(options, require_well_formed, true);
  return options;
}

function buildTestFile(
  fileProto: ReturnType<typeof create<typeof FileDescriptorProtoSchema>>,
) {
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
  test("collects guards for the real IdentityService schema", () => {
    const ext = findWellFormedExtension([
      file_tearleads_core_v1_rpc,
      file_tearleads_core_v1_identity,
    ]);
    expect(ext).toBeDefined();
    validateWellFormedAnnotations([file_tearleads_core_v1_identity], ext);
    const guards = collectFileGuards(file_tearleads_core_v1_identity, ext);
    expect(
      guards.get(
        "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint",
      ),
    ).toEqual([
      {
        fieldLocalName: "identityTrustDomain",
        label: "identity trust domain",
        repeated: false,
      },
      {
        fieldLocalName: "userId",
        label: "user id",
        repeated: false,
      },
    ]);
  });

  test("accepts direct string and repeated string fields on unary RPC inputs", () => {
    const { ext, file } = buildTestFile(
      create(FileDescriptorProtoSchema, {
        dependency: [file_tearleads_core_v1_rpc.proto.name],
        messageType: [
          create(DescriptorProtoSchema, {
            field: [
              create(FieldDescriptorProtoSchema, {
                label: FieldDescriptorProto_Label.OPTIONAL,
                name: "user_id",
                number: 1,
                options: wellFormedOptions(),
                type: FieldDescriptorProto_Type.STRING,
              }),
              create(FieldDescriptorProtoSchema, {
                label: FieldDescriptorProto_Label.REPEATED,
                name: "tags",
                number: 2,
                options: wellFormedOptions(),
                type: FieldDescriptorProto_Type.STRING,
              }),
            ],
            name: "ValidRequest",
          }),
          create(DescriptorProtoSchema, { name: "ValidResponse" }),
        ],
        name: "tearleads/test/v1/valid.proto",
        package: "tearleads.test.v1",
        service: [
          create(ServiceDescriptorProtoSchema, {
            method: [
              create(MethodDescriptorProtoSchema, {
                inputType: ".tearleads.test.v1.ValidRequest",
                name: "Check",
                outputType: ".tearleads.test.v1.ValidResponse",
              }),
            ],
            name: "TestService",
          }),
        ],
        syntax: "proto3",
      }),
    );

    validateWellFormedAnnotations([file], ext);
    expect(
      collectFileGuards(file, ext).get("tearleads.test.v1.TestService/Check"),
    ).toEqual([
      { fieldLocalName: "userId", label: "user id", repeated: false },
      { fieldLocalName: "tags", label: "tags", repeated: true },
    ]);
  });

  test("rejects [(require_well_formed) = true] on nested messages", () => {
    const { ext, file } = buildTestFile(
      create(FileDescriptorProtoSchema, {
        dependency: [file_tearleads_core_v1_rpc.proto.name],
        messageType: [
          create(DescriptorProtoSchema, {
            field: [
              create(FieldDescriptorProtoSchema, {
                label: FieldDescriptorProto_Label.OPTIONAL,
                name: "inner",
                number: 1,
                type: FieldDescriptorProto_Type.MESSAGE,
                typeName: ".tearleads.test.v1.OuterRequest.Inner",
              }),
            ],
            name: "OuterRequest",
            nestedType: [
              create(DescriptorProtoSchema, {
                field: [
                  create(FieldDescriptorProtoSchema, {
                    label: FieldDescriptorProto_Label.OPTIONAL,
                    name: "label",
                    number: 1,
                    options: wellFormedOptions(),
                    type: FieldDescriptorProto_Type.STRING,
                  }),
                ],
                name: "Inner",
              }),
            ],
          }),
          create(DescriptorProtoSchema, { name: "OuterResponse" }),
        ],
        name: "tearleads/test/v1/nested.proto",
        package: "tearleads.test.v1",
        service: [
          create(ServiceDescriptorProtoSchema, {
            method: [
              create(MethodDescriptorProtoSchema, {
                inputType: ".tearleads.test.v1.OuterRequest",
                name: "Call",
                outputType: ".tearleads.test.v1.OuterResponse",
              }),
            ],
            name: "NestedService",
          }),
        ],
        syntax: "proto3",
      }),
    );

    expect(() => validateWellFormedAnnotations([file], ext)).toThrow(
      "direct fields of unary RPC request messages",
    );
  });

  test("rejects [(require_well_formed) = true] on response or unused messages", () => {
    const { ext, file } = buildTestFile(
      create(FileDescriptorProtoSchema, {
        dependency: [file_tearleads_core_v1_rpc.proto.name],
        messageType: [
          create(DescriptorProtoSchema, { name: "EmptyRequest" }),
          create(DescriptorProtoSchema, {
            field: [
              create(FieldDescriptorProtoSchema, {
                label: FieldDescriptorProto_Label.OPTIONAL,
                name: "value",
                number: 1,
                options: wellFormedOptions(),
                type: FieldDescriptorProto_Type.STRING,
              }),
            ],
            name: "AnnotatedResponse",
          }),
        ],
        name: "tearleads/test/v1/response.proto",
        package: "tearleads.test.v1",
        service: [
          create(ServiceDescriptorProtoSchema, {
            method: [
              create(MethodDescriptorProtoSchema, {
                inputType: ".tearleads.test.v1.EmptyRequest",
                name: "Read",
                outputType: ".tearleads.test.v1.AnnotatedResponse",
              }),
            ],
            name: "ResponseService",
          }),
        ],
        syntax: "proto3",
      }),
    );

    expect(() => validateWellFormedAnnotations([file], ext)).toThrow(
      "direct fields of unary RPC request messages",
    );
  });

  test("rejects [(require_well_formed) = true] on non-string request fields", () => {
    const { ext, file } = buildTestFile(
      create(FileDescriptorProtoSchema, {
        dependency: [file_tearleads_core_v1_rpc.proto.name],
        messageType: [
          create(DescriptorProtoSchema, {
            field: [
              create(FieldDescriptorProtoSchema, {
                label: FieldDescriptorProto_Label.OPTIONAL,
                name: "raw_bytes",
                number: 1,
                options: wellFormedOptions(),
                type: FieldDescriptorProto_Type.BYTES,
              }),
            ],
            name: "BytesRequest",
          }),
          create(DescriptorProtoSchema, { name: "BytesResponse" }),
        ],
        name: "tearleads/test/v1/bytes.proto",
        package: "tearleads.test.v1",
        service: [
          create(ServiceDescriptorProtoSchema, {
            method: [
              create(MethodDescriptorProtoSchema, {
                inputType: ".tearleads.test.v1.BytesRequest",
                name: "Send",
                outputType: ".tearleads.test.v1.BytesResponse",
              }),
            ],
            name: "BytesService",
          }),
        ],
        syntax: "proto3",
      }),
    );

    expect(() => validateWellFormedAnnotations([file], ext)).toThrow(
      "only supported on string or repeated string fields",
    );
  });
});
