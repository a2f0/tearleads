#!/usr/bin/env bun
// Checks that an SMTP receiver upgrades to TLS with a certificate valid for its
// host name and accepts each recipient. It ends after the recipient commands
// and sends no message.
//
//   scripts/admin/checkSmtpRecipients.ts <host[:port]> <recipient>...
//
// The script imports nothing from the repository, so it can be copied to a
// host that can reach outbound TCP port 25 and run there with Bun.

import { connect as connectTcp, type Socket } from "node:net";
import { hostname } from "node:os";
import { connect as connectTls, type TLSSocket } from "node:tls";

interface Reply {
  readonly code: number;
  readonly text: string;
}

const timeoutMs = 15_000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// Bun reports a refused connection as an AggregateError with no message.
function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const code =
    "code" in error && typeof error.code === "string" ? error.code : "";
  return [error.message, code].filter(Boolean).join(": ") || error.name;
}

// Collects CRLF-terminated reply lines from one socket until detached.
class ReplyReader {
  readonly #lines: string[] = [];
  readonly #socket: Socket;
  #buffer = "";
  #failure: Error | undefined;
  #wake: (() => void) | undefined;

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.setTimeout(timeoutMs);
    socket.on("timeout", this.#onTimeout);
    socket.on("data", this.#onData);
    socket.on("error", this.#onError);
    socket.on("close", this.#onClose);
  }

  detach() {
    this.#socket.setTimeout(0);
    this.#socket.off("timeout", this.#onTimeout);
    this.#socket.off("data", this.#onData);
    this.#socket.off("error", this.#onError);
    this.#socket.off("close", this.#onClose);
  }

  async command(line: string): Promise<Reply> {
    this.#socket.write(`${line}\r\n`);
    return this.reply();
  }

  async reply(): Promise<Reply> {
    const text: string[] = [];
    for (;;) {
      const line = await this.#nextLine();
      text.push(line.slice(4));
      if (line.charAt(3) !== "-") {
        return {
          code: Number.parseInt(line.slice(0, 3), 10),
          text: text.join(" "),
        };
      }
    }
  }

  async #nextLine(): Promise<string> {
    for (;;) {
      const line = this.#lines.shift();
      if (line !== undefined) {
        return line;
      }
      if (this.#failure) {
        throw this.#failure;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  #stop(error: Error) {
    this.#failure ??= error;
    this.#wake?.();
  }

  readonly #onData = (chunk: Buffer) => {
    this.#buffer += chunk.toString("latin1");
    let end = this.#buffer.indexOf("\n");
    while (end !== -1) {
      this.#lines.push(this.#buffer.slice(0, end).replace(/\r$/, ""));
      this.#buffer = this.#buffer.slice(end + 1);
      end = this.#buffer.indexOf("\n");
    }
    this.#wake?.();
  };
  readonly #onError = (error: Error) => this.#stop(error);
  readonly #onClose = () => this.#stop(new Error("SMTP connection closed"));
  readonly #onTimeout = () =>
    this.#socket.destroy(new Error("SMTP server did not answer in time"));
}

function expectReply(reply: Reply, codes: readonly number[], step: string) {
  if (!codes.includes(reply.code)) {
    fail(`${step} failed: ${reply.code} ${reply.text}`);
  }
  return reply;
}

function openTcp(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host, port, timeout: timeoutMs });
    const onTimeout = () =>
      socket.destroy(new Error(`Connecting to ${host}:${port} timed out`));
    const onError = (error: unknown) =>
      reject(
        new Error(`Cannot connect to ${host}:${port}: ${describe(error)}`),
      );
    socket.once("timeout", onTimeout);
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.off("timeout", onTimeout);
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

// Verifies the certificate chain and that it names the host, as Node's TLS
// client does by default.
function upgradeToTls(socket: Socket, host: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = connectTls({ servername: host, socket }, () => {
      secure.setTimeout(0);
      secure.off("timeout", onTimeout);
      secure.off("error", reject);
      resolve(secure);
    });
    const onTimeout = () =>
      secure.destroy(new Error("TLS handshake did not finish in time"));
    secure.setTimeout(timeoutMs);
    secure.once("timeout", onTimeout);
    secure.once("error", reject);
  });
}

async function checkRecipients(
  host: string,
  port: number,
  recipients: readonly string[],
) {
  const plain = await openTcp(host, port);
  const plainReader = new ReplyReader(plain);
  const helo = `EHLO ${hostname()}`;
  expectReply(await plainReader.reply(), [220], "Greeting");
  const ehlo = expectReply(await plainReader.command(helo), [250], "EHLO");
  if (!/\bSTARTTLS\b/i.test(ehlo.text)) {
    fail(`${host} does not offer STARTTLS`);
  }
  expectReply(await plainReader.command("STARTTLS"), [220], "STARTTLS");
  plainReader.detach();

  const secure = await upgradeToTls(plain, host);
  const reader = new ReplyReader(secure);
  expectReply(await reader.command(helo), [250], "EHLO after STARTTLS");
  expectReply(await reader.command("MAIL FROM:<>"), [250], "MAIL FROM");
  for (const recipient of recipients) {
    const reply = await reader.command(`RCPT TO:<${recipient}>`);
    expectReply(reply, [250, 251], `${recipient}: RCPT TO`);
    console.log(`${host} accepts ${recipient}`);
  }
  // Every check has passed; like smtplib, ignore a server that hangs up
  // instead of answering QUIT.
  await reader.command("QUIT").catch(() => undefined);
  secure.end();
}

const [address = "", ...recipients] = process.argv.slice(2);
const [, host, portText = "25"] = /^([^:]+)(?::(\d+))?$/.exec(address) ?? [];
const port = Number(portText);
if (!host || recipients.length === 0) {
  fail("usage: checkSmtpRecipients.ts <host[:port]> <recipient>...");
}
await checkRecipients(host, port, recipients).catch((error: unknown) =>
  fail(describe(error)),
);
