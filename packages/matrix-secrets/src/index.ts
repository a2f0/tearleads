export { isEnvFileName } from "./envFileName";
export type {
  MatrixSecretsBinaryFile,
  MatrixSecretsFile,
  MatrixSecretsFolder,
  MatrixSecretsSkipped,
  MatrixSecretsTextFile,
  MatrixSecretsTree,
} from "./matrixSecretsModel";
export {
  MATRIX_SECRETS_MAX_ENTRIES,
  MATRIX_SECRETS_MAX_FILE_BYTES,
  MatrixSecretsReadError,
  type MatrixSecretsReadErrorCode,
  type MatrixSecretsReadOptions,
  readMatrixSecrets,
} from "./readMatrixSecrets";
