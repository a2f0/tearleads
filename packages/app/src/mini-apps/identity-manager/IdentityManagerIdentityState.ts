export function getIdentityState({
  hasIdentity,
  userId,
}: {
  readonly hasIdentity: boolean;
  readonly userId: string | null;
}): string {
  if (!hasIdentity) {
    return "No key pair";
  }

  return userId ? "Registered" : "Local only";
}
