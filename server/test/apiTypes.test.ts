// The VM client (agentClient.ts) is gone, and the tombstone (tools/test/removed.test.ts) keeps its path
// and its class name out of the tree, so no file can take a shared API type from it.
import { expect, it } from "vitest";
import { JobResultSchema } from "../src/apiTypes.js";
import { jobResult } from "./stubEngine.js";

it("the schemas parse what they parsed before", () => {
  expect(JobResultSchema.parse(jobResult("NVE_65", "IDENT", [{ A: 1 }])).sets).toEqual([{ A: 1 }]);
});
