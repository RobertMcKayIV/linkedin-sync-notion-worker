/**
 * Applies reviewed match decisions. Previews unless --apply is passed.
 *
 *   NOTION_API_TOKEN=... npm run linkedin-apply -- \
 *     <Connections.csv> <messages.csv> <decisions.csv> [--apply]
 */
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@notionhq/client";

import { resolveActions, writeAction, type Decision } from "../src/lib/apply.js";
import { parseCsv } from "../src/lib/csv.js";
import { normUrl } from "../src/lib/linkedin.js";
import { fetchAllPeople } from "../src/lib/people.js";
import { buildPlan } from "../src/lib/plan.js";

const bare = (id: string) => id.replace(/-/g, "").slice(-32);
const read = (path: string) => readFileSync(path, "utf-8").replace(/^\uFEFF/, "");

async function main() {
  const apply = process.argv.includes("--apply");
  const [connectionsPath, messagesPath, decisionsPath] = process.argv.slice(2).filter((a) => a !== "--apply");
  const token = process.env.NOTION_API_TOKEN;
  if (!decisionsPath || !token) throw new Error("Need NOTION_API_TOKEN and three file paths.");

  const notion = new Client({ auth: token });
  const people = await fetchAllPeople(notion);
  const plan = await buildPlan(notion, read(connectionsPath), read(messagesPath), null, people);
  const decisions: Decision[] = parseCsv(read(decisionsPath)).map((row) => {
    const decision = (row["Your decision"] ?? "").trim().toLowerCase();
    if (!["same", "different", "skip", ""].includes(decision)) {
      throw new Error(`Unrecognised decision "${decision}" for ${row["LinkedIn name"]}`);
    }
    return {
      url: normUrl(row["LinkedIn URL"]),
      name: row["LinkedIn name"],
      decision: decision as Decision["decision"],
      personId: row["Notion record"],
    };
  });

  const { actions, held, problems } = resolveActions(plan, people, decisions);
  console.log({
    creates: actions.filter((a) => a.kind === "create").length,
    updates: actions.filter((a) => a.kind === "update").length,
    heldForReview: held,
  });
  if (problems.length) console.log(`Not written:\n${problems.join("\n")}`);
  if (!apply) return console.log("Preview only. Nothing was written.");

  // One line per write, so replaced URLs can be restored and new records removed.
  const undoLog = `linkedin-apply-undo-${Date.now()}.jsonl`;
  const log = (entry: object) => appendFileSync(undoLog, `${JSON.stringify(entry)}\n`);
  console.log(`Undo log: ${undoLog}`);

  const byId = new Map(people.map((p) => [bare(p.url), p]));
  let done = 0;
  for (const action of actions) {
    const before = action.kind === "update" ? byId.get(bare(action.personId))! : undefined;
    if (before) log({ updating: before.url, linkedin: before.linkedin, connections: before.linkedinConnections });
    const { record } = await writeAction(notion, action, before);
    if (action.kind === "create") log({ created: record.url });
    if (++done % 50 === 0) console.log(`${done}/${actions.length}`);
  }
  console.log(`Wrote ${done} changes.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
