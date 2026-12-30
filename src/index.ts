import { Worker } from "@notionhq/workers";
import { j } from "@notionhq/workers/schema-builder";

import { applyImport, previewImport } from "./lib/import.js";

const worker = new Worker();
export default worker;

const pageId = j.string().describe("Id of the Notion page that has Connections.csv and messages.csv attached.");

worker.tool("linkedinImportPreview", {
  title: "Preview a LinkedIn import",
  description:
    "Reads the LinkedIn export attached to a page and lists possible matches, URL changes and new records in " +
    "the 'LinkedIn match review' database on that page. Changes no People or Touchpoints. If done is false, " +
    "call again with the same page until it is true. Then stop and ask the person to review the database.",
  schema: j.object({ pageId }),
  outputSchema: j.object({
    done: j.boolean(),
    rowsAdded: j.integer(),
    rowsRemaining: j.integer(),
    possibleMatches: j.integer(),
    urlChanges: j.integer(),
    newRecords: j.integer(),
    matchedRecords: j.integer(),
    recentThreads: j.integer(),
    peopleWithLinkedin: j.integer(),
  }),
  execute: async ({ pageId }, { notion }) => previewImport(notion, pageId),
});

worker.tool("linkedinImportApply", {
  title: "Apply a reviewed LinkedIn import",
  description:
    "Writes a previewed import: People records first, following the Decision column of the review database, then " +
    "message threads as Touchpoints. Only call after the person says they have finished reviewing. If done is " +
    "false, call again with the same page, passing nextMessagesStartAt as messagesStartAt, until it is true. " +
    "Problems are for the person to fix and are never a reason to call again.",
  schema: j.object({
    pageId,
    messagesSince: j.string().nullable().describe("Log threads active since this date (YYYY-MM-DD). Null for the default."),
    messagesStartAt: j.integer().nullable().describe("nextMessagesStartAt from the previous call. Null on the first."),
  }),
  outputSchema: j.object({
    done: j.boolean(),
    recordsWritten: j.integer(),
    recordsRemaining: j.integer(),
    heldForReview: j.integer(),
    threadsCreated: j.integer(),
    threadsUpdated: j.integer(),
    nextMessagesStartAt: j.integer(),
    nextStep: j.string(),
    problems: j.array(j.string()),
  }),
  execute: async ({ pageId, messagesSince, messagesStartAt }, { notion }) =>
    applyImport(notion, pageId, { messagesSince, messagesStartAt }),
});
