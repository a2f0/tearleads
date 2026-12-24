import { createTestHarness } from "wrangler";

// Node hosts Wrangler: Bun's implementation cannot serve its proxy reliably.
const configPath = process.argv[2];
if (configPath === undefined) throw new Error("Pass a Wrangler configuration");
const harness = createTestHarness({ workers: [{ configPath, env: "prod" }] });
const { url } = await harness.listen();
console.log(`WEBSITE_READY ${url}`);
