import { expect, test } from "bun:test";
import { openServerEventsSocket } from "./serverEventsSocket";

test("opens the events socket with the ticket, keeping other parameters", () => {
  const urls: string[] = [];
  const socket = {} as WebSocket;
  expect(
    openServerEventsSocket(
      "wss://api.example.test/events?existing=value&ticket=stale",
      "fresh-ticket",
      (url) => {
        urls.push(url);
        return socket;
      },
    ),
  ).toBe(socket);
  expect(urls).toEqual([
    "wss://api.example.test/events?existing=value&ticket=fresh-ticket",
  ]);
});
