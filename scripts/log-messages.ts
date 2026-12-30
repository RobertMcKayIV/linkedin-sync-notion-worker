/**
 * Logs LinkedIn threads as Touchpoints. Previews unless --apply is passed.
 *
 *   NOTION_API_TOKEN=... npm run linkedin-messages -- <messages.csv> \
 *     [--since=YYYY-MM-DD] [--limit=N] [--apply]
 */
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@notionhq/client";

import { MY_LINKEDIN_URL } from "../src/lib/config.js";
import { parseCsv } from "../src/lib/csv.js";
import { logThreads } from "../src/lib/log.js";
import { fetchAllPeople } from "../src/lib/people.js";
import { buildThreads } from "../src/lib/threads.js";

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const apply = args.includes("--apply");
  const path = args.find((a) => !a.startsWith("--"));
  const token = process.env.NOTION_API_TOKEN;
  if (!path || !token) throw new Error("Need NOTION_API_TOKEN and the path to messages.csv.");

  const notion = new Client({ auth: token });
  const meetings = new Client({ auth: token, notionVersion: "2026-03-11" });
  const rows = parseCsv(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
  const threads = buildThreads(rows, MY_LINKEDIN_URL, flag("since") ?? "2026-07-01");
  const undoLog = `linkedin-messages-undo-${Date.now()}.jsonl`;
  if (apply) console.log(`Undo log: ${undoLog}`);

  const { counts, failed } = await logThreads(notion, meetings, threads, await fetchAllPeople(notion), {
    apply,
    limit: Number(flag("limit") ?? Infinity),
    report: (line) => console.log(line),
    log: (entry) => appendFileSync(undoLog, `${JSON.stringify(entry)}\n`),
  });
  console.log(counts);
  if (failed.length) console.log(`Failed:\n${failed.join("\n")}`);
  if (!apply) console.log("Preview only. Nothing was written.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
