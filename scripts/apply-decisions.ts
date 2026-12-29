/**
 * Applies reviewed match decisions. Previews unless --apply is passed.
 *
 *   NOTION_API_TOKEN=... npm run linkedin-apply -- \
 *     <Connections.csv> <messages.csv> <decisions.csv> [--apply]
 */
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@notionhq/client";

import * as config from "../src/lib/config.js";
import { parseCsv } from "../src/lib/csv.js";
import { normUrl } from "../src/lib/linkedin.js";
import { fetchAllPeople } from "../src/lib/people.js";
import { buildPlan, type PlanConnectionSummary } from "../src/lib/plan.js";

type Action =
  | { kind: "create"; connection: PlanConnectionSummary }
  | { kind: "update"; personId: string; url?: string; addRelation: boolean };

const bare = (id: string) => id.replace(/-/g, "").slice(-32);
const read = (path: string) => readFileSync(path, "utf-8").replace(/^\uFEFF/, "");

async function main() {
  const apply = process.argv.includes("--apply");
  const [connectionsPath, messagesPath, decisionsPath] = process.argv.slice(2).filter((a) => a !== "--apply");
  const token = process.env.NOTION_API_TOKEN;
  if (!decisionsPath || !token) throw new Error("Need NOTION_API_TOKEN and three file paths.");

  const notion = new Client({ auth: token });
  const plan = await buildPlan(notion, read(connectionsPath), read(messagesPath), null);
  const people = await fetchAllPeople(notion);
  const byId = new Map(people.map((p) => [bare(p.url), p]));
  const byUrl = new Map(people.filter((p) => p.linkedin).map((p) => [normUrl(p.linkedin), p]));
  const connections = new Map(
    [
      ...plan.creates.map((x) => x.connection),
      ...plan.updates.map((x) => x.connection),
      ...plan.fuzzyCandidates.map((x) => x.connection),
      ...plan.urlChanges.map((x) => x.connection),
    ].map((c) => [c.linkedinUrl, c]),
  );

  const actions: Action[] = [];
  const decided = new Set<string>();
  const claimed = new Set<string>();
  let skipped = 0;

  const update = (personId: string, url: string) => {
    const person = byId.get(bare(personId));
    if (!person) throw new Error(`No People record ${personId}`);
    if (claimed.has(bare(personId))) throw new Error(`Two connections claim the record for ${person.name}`);
    claimed.add(bare(personId));
    const newUrl = normUrl(person.linkedin) === url ? undefined : url;
    const addRelation = !person.linkedinConnections.some((id) => bare(id) === bare(config.MY_PEOPLE_RECORD_ID));
    if (newUrl || addRelation) actions.push({ kind: "update", personId: person.url, url: newUrl, addRelation });
  };

  for (const row of parseCsv(read(decisionsPath))) {
    const url = normUrl(row["LinkedIn URL"]);
    const decision = (row["Your decision"] ?? "").trim().toLowerCase();
    const connection = connections.get(url);
    decided.add(url);
    if (!connection || !decision) skipped++;
    else if (decision === "skip") skipped++;
    else if (decision === "same") update(row["Notion record"], url);
    else if (decision === "different") {
      if (!byUrl.has(url)) actions.push({ kind: "create", connection });
    } else throw new Error(`Unrecognised decision "${decision}" for ${row["LinkedIn name"]}`);
  }

  for (const { connection } of plan.creates) {
    if (!decided.has(connection.linkedinUrl)) actions.push({ kind: "create", connection });
  }
  for (const u of plan.updates) {
    if (!decided.has(u.connection.linkedinUrl)) update(u.personId, u.connection.linkedinUrl);
  }
  const unreviewed = [...plan.fuzzyCandidates, ...plan.urlChanges].filter(
    (x) => !decided.has(x.connection.linkedinUrl),
  ).length;

  console.log({
    creates: actions.filter((a) => a.kind === "create").length,
    updates: actions.filter((a) => a.kind === "update").length,
    urlsReplacedOrFilled: actions.filter((a) => a.kind === "update" && a.url).length,
    relationsAdded: actions.filter((a) => a.kind === "update" && a.addRelation).length,
    rowsSkipped: skipped,
    heldForReview: unreviewed,
  });
  if (!apply) return console.log("Preview only. Nothing was written.");

  // One line per write, so replaced URLs can be restored and new records removed.
  const undoLog = `linkedin-apply-undo-${Date.now()}.jsonl`;
  const log = (entry: object) => appendFileSync(undoLog, `${JSON.stringify(entry)}\n`);
  console.log(`Undo log: ${undoLog}`);

  let done = 0;
  for (const action of actions) {
    if (action.kind === "create") {
      const c = action.connection;
      const created = await notion.pages.create({
        parent: { type: "data_source_id", data_source_id: config.CONTACTS_DATA_SOURCE_ID },
        properties: {
          [config.NAME_PROP]: { title: [{ text: { content: c.fullName } }] },
          [config.LINKEDIN_PROP]: { url: c.linkedinUrl },
          [config.CONNECTIONS_RELATION_PROP]: { relation: [{ id: config.MY_PEOPLE_RECORD_ID }] },
          ...(c.email ? { [config.EMAIL_PROP]: { email: c.email } } : {}),
        },
      });
      log({ created: created.id });
    } else {
      const before = byId.get(bare(action.personId))!;
      log({ updating: action.personId, linkedin: before.linkedin, connections: before.linkedinConnections });
      const existing = byId.get(bare(action.personId))!.linkedinConnections;
      await notion.pages.update({
        page_id: action.personId,
        properties: {
          ...(action.url ? { [config.LINKEDIN_PROP]: { url: action.url } } : {}),
          ...(action.addRelation
            ? {
                [config.CONNECTIONS_RELATION_PROP]: {
                  relation: [...existing, config.MY_PEOPLE_RECORD_ID].map((id) => ({ id })),
                },
              }
            : {}),
        },
      });
    }
    if (++done % 50 === 0) console.log(`${done}/${actions.length}`);
  }
  console.log(`Wrote ${done} changes.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
