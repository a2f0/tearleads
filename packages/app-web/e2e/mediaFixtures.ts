import { expect, type Locator } from "@playwright/test";
import type { AttachedFile } from "./noteAttachments";

const SOUND_SECONDS = 10;

/** Ten seconds of silence: 8-bit mono PCM, whose silent sample is 0x80. */
export function silentSound(name: string): AttachedFile {
  const sampleRate = 8000;
  const dataLength = sampleRate * SOUND_SECONDS;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLength, 40);
  return {
    buffer: Buffer.concat([header, Buffer.alloc(dataLength, 0x80)]),
    mimeType: "audio/wav",
    name,
  };
}

/** An XML file too long for any preview to show at once. */
export function longXml(name: string): AttachedFile {
  const entries = Array.from(
    { length: 400 },
    (_, index) => `  <entry>${index + 1}</entry>`,
  );
  return {
    buffer: Buffer.from(["<feed>", ...entries, "</feed>"].join("\n")),
    mimeType: "application/xml",
    name,
  };
}

/** Presses Play on a silent sound's player and expects it to start. */
export async function expectPlays(audio: Locator): Promise<void> {
  await expect(audio).toBeVisible({ timeout: 20_000 });
  // The controls stay disabled until the browser knows the sound's length.
  await expect(audio).toHaveJSProperty("duration", SOUND_SECONDS);

  const box = await audio.boundingBox();
  if (!box) {
    throw new Error("Expected the audio player to be laid out.");
  }
  // The browser draws its own controls, out of a locator's reach: Play leads
  // the row, inset by about half the row's height.
  await audio.click({ position: { x: box.height / 2, y: box.height / 2 } });
  await expect(audio).toHaveJSProperty("paused", false);
}
