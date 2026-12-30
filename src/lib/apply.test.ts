import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveActions, type Decision } from "./apply.js";
import { MY_PEOPLE_RECORD_ID } from "./config.js";
import type { PeopleRecord } from "./linkedin.js";
import type { SyncPlan } from "./plan.js";

const connection = (linkedinUrl: string) => ({ linkedinUrl }) as never;
const person: PeopleRecord = {
  url: "p1",
  name: "Will",
  linkedin: "https://www.linkedin.com/in/new",
  email: "",
  linkedinConnections: [MY_PEOPLE_RECORD_ID],
};
const plan = {
  creates: [],
  updates: [{ personId: "p1", connection: connection("https://www.linkedin.com/in/new") }],
  fuzzyCandidates: [{ connection: connection("https://www.linkedin.com/in/old") }],
  urlChanges: [],
} as unknown as SyncPlan;
const row = (decision: Decision["decision"]): Decision => ({
  url: "https://www.linkedin.com/in/old",
  name: "Willy",
  decision,
  personId: "p1",
});

test("Same on a second profile keeps the record's URL without a problem", () => {
  const result = resolveActions(plan, [person], [row("same")]);
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.problems, []);
});
