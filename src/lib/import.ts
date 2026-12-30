/** The two steps of an import from a Notion page: preview for review, then apply. */
import { Client } from "@notionhq/client";

import { resolveActions, writeAction } from "./apply.js";
import { MY_LINKEDIN_URL } from "./config.js";
import { parseCsv } from "./csv.js";
import { readExports } from "./files.js";
import { readLedger, writeLedger } from "./ledger.js";
import { logThreads } from "./log.js";
import { fetchAllPeople } from "./people.js";
import { buildPlan } from "./plan.js";
import { addRow, createReview, findReview, markApplied, readRows, type Kind } from "./review.js";
import { buildThreads } from "./threads.js";

/** How long one call keeps writing before asking to be called again. */
const WRITE_MS = 25_000;
const DEFAULT_SINCE = "2026-07-01";

const bare = (id: string) => id.replace(/-/g, "").slice(-32);

async function load(notion: Client, pageId: string) {
  const { connectionsCsv, messagesCsv } = await readExports(notion, pageId);
  const people = await fetchAllPeople(notion);
  const plan = await buildPlan(notion, connectionsCsv, messagesCsv, null, people);
  return { messagesCsv, people, plan };
}

export async function previewImport(notion: Client, pageId: string) {
  const { messagesCsv, people, plan } = await load(notion, pageId);
  const review = (await findReview(notion, pageId)) ?? (await createReview(notion, pageId));
  const have = new Set((await readRows(notion, review)).map((r) => r.url));

  const row = (kind: Kind, c: (typeof plan.creates)[number]["connection"], personId?: string) => ({
    kind,
    name: c.fullName,
    url: c.linkedinUrl,
    company: c.company,
    personId,
  });
  const wanted = [
    ...plan.fuzzyCandidates.map((x) => row("Possible match", x.connection, x.candidatePersonId)),
    ...plan.urlChanges.map((x) => row("URL change", x.connection, x.personId)),
    ...plan.creates.map((x) => row("New record", x.connection)),
  ].filter((r) => !have.has(r.url));

  const deadline = Date.now() + WRITE_MS;
  let added = 0;
  for (const r of wanted) {
    if (Date.now() >= deadline) break;
    await addRow(notion, review, r);
    added++;
  }

  const byUrl = new Set(people.map((p) => p.linkedin).filter(Boolean));
  return {
    done: added === wanted.length,
    rowsAdded: added,
    rowsRemaining: wanted.length - added,
    possibleMatches: plan.stats.fuzzyCandidates,
    urlChanges: plan.stats.urlChanges,
    newRecords: plan.stats.creates,
    matchedRecords: plan.stats.updates,
    recentThreads: buildThreads(parseCsv(messagesCsv), MY_LINKEDIN_URL, DEFAULT_SINCE).length,
    peopleWithLinkedin: byUrl.size,
  };
}

export async function applyImport(
  notion: Client,
  pageId: string,
  { messagesSince, messagesStartAt }: { messagesSince: string | null; messagesStartAt: number | null },
) {
  const { messagesCsv, people, plan } = await load(notion, pageId);
  const review = await findReview(notion, pageId);
  if (!review) throw new Error("Run linkedinImportPreview on this page first.");
  const rows = await readRows(notion, review);
  const byRowUrl = new Map(rows.map((r) => [r.url, r]));

  // Nothing is created that was not listed for review.
  const listed = { ...plan, creates: plan.creates.filter((x) => byRowUrl.has(x.connection.linkedinUrl)) };
  const { actions, held, problems } = resolveActions(listed, people, rows);

  const deadline = Date.now() + WRITE_MS;
  const byId = new Map(people.map((p) => [bare(p.url), p]));
  let written = 0;
  for (const action of actions) {
    if (Date.now() >= deadline) break;
    const url = action.kind === "create" ? action.connection.linkedinUrl : action.connectionUrl;
    const before = action.kind === "update" ? byId.get(bare(action.personId))! : undefined;
    try {
      const { record, previousUrl } = await writeAction(notion, action, before);
      byId.set(bare(record.url), record);
      written++;
      const row = byRowUrl.get(url);
      if (row) await markApplied(notion, row.id, record.url, previousUrl);
    } catch (err) {
      problems.push(`${url}: ${(err as Error).message}`);
      written++;
    }
  }
  const peopleRemaining = actions.length - written;

  const result = {
    done: false,
    recordsWritten: written,
    recordsRemaining: peopleRemaining,
    heldForReview: held,
    threadsCreated: 0,
    threadsUpdated: 0,
    nextMessagesStartAt: messagesStartAt ?? 0,
    nextStep: "Call again with the same page and this messagesStartAt.",
    problems,
  };
  // Messages wait until every record exists, so no thread is missed.
  if (peopleRemaining || Date.now() >= deadline) return result;

  const token = process.env.NOTION_API_TOKEN;
  if (!token) throw new Error("NOTION_API_TOKEN is not set.");
  const ledger = await readLedger(notion, pageId);
  const logged = await logThreads(
    notion,
    new Client({ auth: token, notionVersion: "2026-03-11" }),
    buildThreads(parseCsv(messagesCsv), MY_LINKEDIN_URL, messagesSince ?? DEFAULT_SINCE),
    [...byId.values()],
    { apply: true, startAt: messagesStartAt ?? 0, deadline, ledger: ledger.entries },
  );
  await writeLedger(notion, pageId, ledger.entries, ledger.blockId);
  const checked = logged.nextStartAt ?? logged.total;
  return {
    ...result,
    done: logged.nextStartAt === null,
    threadsCreated: logged.counts.created,
    threadsUpdated: logged.counts.updated,
    nextMessagesStartAt: checked,
    nextStep:
      logged.nextStartAt === null
        ? "Finished. Do not call again. Tell the person about any problems."
        : `Checked ${checked} of ${logged.total} conversations. Call again with messagesStartAt ${checked}.`,
    problems: [...problems, ...logged.failed],
  };
}
