import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS } from "../src/types.ts";

test("agents carry the caps and check names of the PRD", () => {
  assert.deepEqual(AGENTS, {
    reviewer: { capUsd: 3, checkName: "PR Agents Review", concurrency: "cancel" },
    steward: { capUsd: 6, checkName: null, concurrency: "queue" },
    approvals: { capUsd: 1, checkName: "PR Agents Approvals", concurrency: "queue" },
  });
});
