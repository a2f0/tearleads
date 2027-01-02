/** Budget entries for work that reads no policy, and no history of one. */
export const NO_POLICY_READS = {
  "GET /principals/organization/:organizationId/policy": 0,
  "GET /principals/group/:groupId/policy": 0,
  "GET /principals/history": 0,
} as const;
