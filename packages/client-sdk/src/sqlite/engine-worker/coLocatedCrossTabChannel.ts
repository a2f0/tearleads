import {
  type CoLocatedBroadcastChannel,
  type CoLocatedCommandResult,
  type CoLocatedCrossTabMessage,
  type CoLocatedDomainCommand,
  isCrossTabMessage,
} from "./protocol";

interface QueuedCommand {
  readonly command: CoLocatedDomainCommand;
  readonly resolve: (result: CoLocatedCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

/** Bounded-timeout queue for commands arriving while leader election settles. */
export class CoLocatedCommandQueue {
  private readonly items: QueuedCommand[] = [];

  constructor(private readonly commandTimeoutMs: number) {}

  enqueue(command: CoLocatedDomainCommand): Promise<CoLocatedCommandResult> {
    return new Promise((resolve, reject) => {
      const entry: QueuedCommand = {
        command,
        reject,
        resolve,
        timeoutId: setTimeout(() => {
          const index = this.items.indexOf(entry);
          if (index >= 0) {
            this.items.splice(index, 1);
          }
          reject(
            new Error(
              `Queued command ${command.method} timed out waiting for engine worker leader.`,
            ),
          );
        }, this.commandTimeoutMs),
      };
      this.items.push(entry);
    });
  }

  flush(
    dispatch: (
      command: CoLocatedDomainCommand,
    ) => Promise<CoLocatedCommandResult>,
  ): void {
    for (const item of this.items.splice(0)) {
      clearTimeout(item.timeoutId);
      dispatch(item.command).then(item.resolve, item.reject);
    }
  }

  failAll(reason: string): void {
    for (const item of this.items.splice(0)) {
      clearTimeout(item.timeoutId);
      item.reject(new Error(reason));
    }
  }
}

interface PendingFollowerCommand {
  readonly filtered: boolean;
  readonly resolve: (result: CoLocatedCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

export interface CrossTabChannelCallbacks {
  readonly onLeaderPing: () => void;
  readonly onLeaderReady: (
    leaderId: string,
    epoch: number,
    latestRevision: number,
  ) => void;
  readonly onLeaderClosing: (leaderId: string, epoch: number) => void;
  readonly onDatabaseDeleted: (leaderId: string, epoch: number) => void;
  readonly onForwardedCommand: (
    requestId: string,
    senderId: string,
    command: CoLocatedDomainCommand,
  ) => void;
  readonly onSnapshot: (
    leaderId: string,
    epoch: number,
    result: CoLocatedCommandResult,
  ) => void;
  readonly onReplySnapshot: (result: CoLocatedCommandResult) => void;
}

/**
 * Manages the per-tab `BroadcastChannel` subscription and request/reply
 * correlation for forwarded follower commands.
 */
export class CoLocatedCrossTabChannel {
  private readonly pending = new Map<string, PendingFollowerCommand>();
  private readonly listener: (event: Event) => void;
  private channel: CoLocatedBroadcastChannel | null = null;
  private nextSeq = 1;

  constructor(
    private readonly tabId: string,
    private readonly channelName: string,
    private readonly commandTimeoutMs: number,
    private readonly createChannel: (name: string) => CoLocatedBroadcastChannel,
    private readonly callbacks: CrossTabChannelCallbacks,
  ) {
    this.listener = (event) => {
      this.handleEvent(event);
    };
  }

  ensureOpen(): void {
    if (this.channel) {
      return;
    }
    this.channel = this.createChannel(this.channelName);
    this.channel.addEventListener("message", this.listener);
  }

  post(message: CoLocatedCrossTabMessage): void {
    this.channel?.postMessage(message);
  }

  forward(command: CoLocatedDomainCommand): Promise<CoLocatedCommandResult> {
    const ch = this.channel;
    if (!ch) {
      return Promise.reject(
        new Error("Cross-tab broadcast channel is closed."),
      );
    }
    const requestId = `${this.tabId}:${this.nextSeq++}`;
    const filtered =
      command.method === "querySnapshot" &&
      command.keyPrefix !== undefined &&
      command.keyPrefix.length > 0;
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(
            `Forwarded command ${command.method} timed out awaiting leader reply.`,
          ),
        );
      }, this.commandTimeoutMs);
      this.pending.set(requestId, { filtered, reject, resolve, timeoutId });
      ch.postMessage({
        command,
        requestId,
        senderId: this.tabId,
        type: "command",
      });
    });
  }

  failAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timeoutId);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  close(): void {
    this.channel?.removeEventListener?.("message", this.listener);
    this.channel?.close();
    this.channel = null;
  }

  private handleEvent(event: Event): void {
    if (!(event instanceof MessageEvent) || !isCrossTabMessage(event.data)) {
      return;
    }
    const message = event.data;
    switch (message.type) {
      case "leader-ping":
        this.callbacks.onLeaderPing();
        return;
      case "leader-ready":
        if (message.leaderId !== this.tabId) {
          this.callbacks.onLeaderReady(
            message.leaderId,
            message.epoch,
            message.latestRevision,
          );
        }
        return;
      case "leader-closing":
        this.callbacks.onLeaderClosing(message.leaderId, message.epoch);
        return;
      case "database-deleted":
        if (message.leaderId !== this.tabId) {
          this.callbacks.onDatabaseDeleted(message.leaderId, message.epoch);
        }
        return;
      case "command":
        this.callbacks.onForwardedCommand(
          message.requestId,
          message.senderId,
          message.command,
        );
        return;
      case "reply":
        this.handleReply(message);
        return;
      case "snapshot":
        if (message.leaderId !== this.tabId) {
          this.callbacks.onSnapshot(
            message.leaderId,
            message.epoch,
            message.result,
          );
        }
    }
  }

  private handleReply(
    message: Extract<CoLocatedCrossTabMessage, { type: "reply" }>,
  ): void {
    if (message.targetId !== this.tabId) {
      return;
    }
    const entry = this.pending.get(message.requestId);
    if (!entry) {
      return;
    }
    this.pending.delete(message.requestId);
    clearTimeout(entry.timeoutId);
    if (message.ok) {
      if (!entry.filtered) {
        this.callbacks.onReplySnapshot(message.result);
      }
      entry.resolve(message.result);
    } else {
      entry.reject(new Error(message.error));
    }
  }
}
