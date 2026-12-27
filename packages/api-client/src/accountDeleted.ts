/**
 * Sign-in failed because the account has been permanently deleted
 * (`403 account_deleted`). Terminal: renewing the session can never succeed.
 */
export class AccountDeletedError extends Error {
  override readonly name = "AccountDeletedError";

  constructor(message = "This account has been deleted.") {
    super(message);
  }
}
