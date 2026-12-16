export type DocumentCreateTerminalFailureHandler = (failure: {
  readonly code?: string | undefined;
  readonly message: string;
  readonly status: number | null;
}) => Promise<void> | void;
