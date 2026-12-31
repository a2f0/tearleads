import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY } from "../../request";
import { registerOperation } from "../auth";
import {
  expectOpenApiOperationContract,
  expectOrganizationProvisioningOpenApiFields,
  requireOpenApiOperation,
} from "../operationContract.testUtils";

const registerPost = requireOpenApiOperation("/auth/register", "post");
const requestSchema =
  registerPost.requestBody?.content["application/json"]?.schema;
if (requestSchema === undefined) {
  throw new Error("Registration OpenAPI JSON request is missing");
}
const { encapsulationPublicKey, signingPublicKey } =
  requestSchema.properties ?? {};
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateSigningKey = ajv.compile(signingPublicKey ?? false);
const validateEncapsulationKey = ajv.compile(encapsulationPublicKey ?? false);

test("registration OpenAPI documents its nested contract and all errors", () => {
  expectOpenApiOperationContract(registerPost, {
    operationId: "auth.register",
    parameterMatches: [
      {
        in: "header",
        name: KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
        required: false,
      },
    ],
    responses: ["200", "400", "403", "404", "409", "500", "503"],
    runtimeRefinements: registerOperation.runtimeRefinements,
    security: [],
  });
  expectOrganizationProvisioningOpenApiFields(registerPost);

  const base64Zeros = (length: number) =>
    Buffer.alloc(length).toString("base64");
  expect(validateSigningKey(base64Zeros(2592))).toBe(true);
  expect(validateSigningKey(Array(2592).fill(0))).toBe(false);
  expect(validateSigningKey(base64Zeros(2591))).toBe(false);
  expect(validateEncapsulationKey(base64Zeros(1568))).toBe(true);
  expect(validateEncapsulationKey(Array(1568).fill(0))).toBe(false);
  expect(validateEncapsulationKey(`${base64Zeros(1568).slice(0, -2)}B=`)).toBe(
    false,
  );
});
