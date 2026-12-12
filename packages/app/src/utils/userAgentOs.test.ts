import { afterEach, expect, test } from "bun:test";
import {
  removeUserAgentData,
  stubUserAgentData,
} from "../../test/helpers/userAgentDataStub";
import { readHighEntropyHints } from "./userAgentOs";

afterEach(removeUserAgentData);

test("without UA-CH there are no hints", async () => {
  expect(navigator.userAgentData).toBeUndefined();
  expect(await readHighEntropyHints()).toEqual({});
});

test("UA-CH answers the platform version it was asked for", async () => {
  const requests = stubUserAgentData(async () => ({
    platformVersion: "15.0.0",
  }));
  expect(await readHighEntropyHints()).toEqual({ platformVersion: "15.0.0" });
  expect(requests).toEqual([["platformVersion"]]);
});

test("a refused UA-CH request reads as no hints", async () => {
  stubUserAgentData(() => Promise.reject(new Error("NotAllowedError")));
  expect(await readHighEntropyHints()).toEqual({});
});
