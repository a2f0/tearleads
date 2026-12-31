import type {
  CoLocatedRustBroadcastChannel,
  OtherEngineLeader,
} from "./coLocatedRustCrossTabMessages";
import { isPlainRecord, prop } from "./protocol/coLocatedRustEngineValidators";

interface EngineLobbyOptions {
  readonly createChannel: (name: string) => CoLocatedRustBroadcastChannel;
  /** The engine this tab would start. */
  readonly engineId: string;
  /** The one name that the tabs of every release know. */
  readonly name: string;
  readonly onLeaderPing: () => void;
  readonly onOtherLeader: (leader: OtherEngineLeader) => void;
}

/**
 * The channel on which tabs of all releases notice each other. It carries only
 * "who leads?" and the answer. Commands, replies, and pushes stay on the channel
 * of one engine, so a tab can neither use nor serve another release's engine.
 */
export class EngineLobby {
  private channel: CoLocatedRustBroadcastChannel | null = null;

  constructor(private readonly options: EngineLobbyOptions) {}

  open(): void {
    if (this.channel) return;
    this.channel = this.options.createChannel(this.options.name);
    this.channel.addEventListener("message", this.onMessage);
  }

  askForLeader(senderId: string): void {
    this.channel?.postMessage({ senderId, type: "leader-ping" });
  }

  announceLeader({ epoch, scopeKey }: OtherEngineLeader): void {
    const { engineId } = this.options;
    this.channel?.postMessage({
      engineId,
      epoch,
      scopeKey,
      type: "engine-leader",
    });
  }

  close(): void {
    this.channel?.removeEventListener("message", this.onMessage);
    this.channel?.close();
    this.channel = null;
  }

  private readonly onMessage = (event: MessageEvent<unknown>): void => {
    const { data } = event;
    if (!isPlainRecord(data)) return;
    const type = prop(data, "type");
    if (type === "leader-ping") {
      this.options.onLeaderPing();
      return;
    }
    const engineId = prop(data, "engineId");
    const isOther =
      type === "leader-ready" ||
      (type === "engine-leader" &&
        typeof engineId === "string" &&
        engineId !== this.options.engineId);
    const epoch = prop(data, "epoch");
    const scopeKey = prop(data, "scopeKey");
    if (isOther && typeof epoch === "number" && typeof scopeKey === "string") {
      this.options.onOtherLeader({ epoch, scopeKey });
    }
  };
}
