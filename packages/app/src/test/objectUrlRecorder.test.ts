import { expect, test } from "bun:test";
import { recordObjectUrlRevokes } from "../../test/helpers/objectUrlRecorder";

test("only revokes of URLs created while recording are recorded", () => {
  const earlierUrl = URL.createObjectURL(new Blob(["earlier"]));
  const { restore, revokedUrls } = recordObjectUrlRevokes();
  try {
    const ownUrl = URL.createObjectURL(new Blob(["own"]));
    URL.revokeObjectURL(earlierUrl);
    expect(revokedUrls).toEqual([]);
    URL.revokeObjectURL(ownUrl);
    expect(revokedUrls).toEqual([ownUrl]);
  } finally {
    restore();
  }
});

test("restoring puts the original functions back", () => {
  const { createObjectURL, revokeObjectURL } = URL;
  const { restore } = recordObjectUrlRevokes();
  try {
    expect(URL.createObjectURL).not.toBe(createObjectURL);
    expect(URL.revokeObjectURL).not.toBe(revokeObjectURL);
  } finally {
    restore();
  }
  expect(URL.createObjectURL).toBe(createObjectURL);
  expect(URL.revokeObjectURL).toBe(revokeObjectURL);
});
