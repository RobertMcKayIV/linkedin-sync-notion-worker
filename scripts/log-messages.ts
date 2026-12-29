/**
 * Logs LinkedIn threads as Touchpoints per the Relationship Touchpoint SOP.
 * Previews unless --apply is passed.
 *
 *   NOTION_API_TOKEN=... npm run linkedin-messages -- <messages.csv> \
 *     [--since=YYYY-MM-DD] [--limit=N] [--apply]
 */
import { readFileSync } from "node:fs";
import { Client } from "@notionhq/client";

import { MY_LINKEDIN_URL, TOUCHPOINT_ICON_ID, TOUCHPOINTS_DATA_SOURCE_ID } from "../src/lib/config.js";
import { parseCsv } from "../src/lib/csv.js";
import { normUrl } from "../src/lib/linkedin.js";
import { fetchAllPeople, plainText } from "../src/lib/people.js";
import { buildThreads, type Message, type Thread } from "../src/lib/threads.js";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const bare = (id: string) => id.replace(/-/g, "");

function messageBlock(m: Message) {
  const chunks = (`: ${m.text}`.match(/[\s\S]{1,2000}/g) ?? []).map((content) => ({ text: { content } }));
  return {
    paragraph: {
      rich_text: [
        { mention: { date: { start: m.at } } },
        { text: { content: ` ${m.sender}` }, annotations: { bold: true } },
        ...chunks,
      ],
    },
  };
}

async function append(notion: Client, pageId: string, blocks: object[]) {
  for (let i = 0; i < blocks.length; i += 100) {
    await notion.blocks.children.append({ block_id: pageId, children: blocks.slice(i, i + 100) as never });
  }
}

/** Latest message timestamp already in a logged page's transcript. */
async function lastLogged(notion: Client, pageId: string): Promise<number> {
  let latest = 0;
  let cursor: string | undefined;
  do {
    const res = await notion.blocks.children.list({ block_id: pageId, start_cursor: cursor });
    for (const block of res.results as any[]) {
      for (const t of block.paragraph?.rich_text ?? []) {
        if (t.mention?.date) latest = Math.max(latest, Date.parse(t.mention.date.start));
      }
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return latest;
}

async function fetchTouchpoints(notion: Client) {
  const pages: any[] = [];
  let cursor: string | undefined;
  do {
    const res = await notion.dataSources.query({
      data_source_id: TOUCHPOINTS_DATA_SOURCE_ID,
      start_cursor: cursor,
      page_size: 100,
    });
    pages.push(...res.results);
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return pages;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const apply = args.includes("--apply");
  const path = args.find((a) => !a.startsWith("--"));
  const token = process.env.NOTION_API_TOKEN;
  if (!path || !token) throw new Error("Need NOTION_API_TOKEN and the path to messages.csv.");

  const notion = new Client({ auth: token });
  const rows = parseCsv(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
  const threads = buildThreads(rows, MY_LINKEDIN_URL, flag("since") ?? "2026-07-01");
  const people = await fetchAllPeople(notion);
  const byUrl = new Map(people.filter((p) => p.linkedin).map((p) => [normUrl(p.linkedin), p]));

  const matched: { thread: Thread; contacts: { url: string; name: string }[] }[] = [];
  for (const thread of threads) {
    const contacts = thread.participants.flatMap((p) => byUrl.get(p.url) ?? []);
    if (contacts.length) matched.push({ thread, contacts });
  }
  const awaitingReply = matched.filter((m) => m.thread.messages.at(-1)!.sender !== "Robert McKay").length;
  console.log({ threads: threads.length, withPeopleRecord: matched.length, theySentLast: awaitingReply });

  let existing: any[];
  try {
    existing = await fetchTouchpoints(notion);
  } catch (err) {
    if (apply) throw err;
    console.log("Cannot read Touchpoints, so this preview skips the duplicate check.");
    existing = [];
  }

  let limit = Number(flag("limit") ?? Infinity);
  const counts = { created: 0, updated: 0, unchanged: 0, skippedAsAlreadyLogged: 0 };
  for (const { thread, contacts } of matched) {
    if (limit <= 0) break;
    const first = day(thread.messages[0].at);
    const last = day(thread.messages.at(-1)!.at);
    const date = { start: first, end: last };
    const name = `LinkedIn DM with ${contacts.map((c) => c.name).join(", ")}`;
    const logged = existing.find((p) => p.properties["Meeting / Recording / Thread URL"]?.url === thread.url);

    if (logged) {
      const since = await lastLogged(notion, logged.id);
      const fresh = thread.messages.filter((m) => Date.parse(m.at) > since);
      if (!since || !fresh.length) {
        counts.unchanged++;
        continue;
      }
      if (apply) {
        await append(notion, logged.id, fresh.map(messageBlock));
        await notion.pages.update({ page_id: logged.id, properties: { "Contact Date": { date } } });
      }
      counts.updated++;
      limit--;
      continue;
    }

    // A hand-logged LinkedIn Touchpoint for the same person and dates.
    const manual = existing.find((p) => {
      const when = p.properties["Contact Date"]?.date;
      return (
        /linkedin|\bDM\b|\bLI\b/i.test(plainText(p.properties.Name.title)) &&
        p.properties.Contacts.relation.some((r: { id: string }) =>
          contacts.some((c) => bare(c.url) === bare(r.id)),
        ) &&
        when &&
        when.start.slice(0, 10) <= last &&
        (when.end ?? when.start).slice(0, 10) >= first
      );
    });
    if (manual) {
      counts.skippedAsAlreadyLogged++;
      console.log(`Already logged by hand, skipped: ${name}`);
      continue;
    }

    if (apply) {
      const blocks = [
        { heading_2: { rich_text: [{ text: { content: "Transcript" } }] } },
        ...thread.messages.map(messageBlock),
      ];
      const page = await notion.pages.create({
        parent: { type: "data_source_id", data_source_id: TOUCHPOINTS_DATA_SOURCE_ID },
        icon: { type: "custom_emoji", custom_emoji: { id: TOUCHPOINT_ICON_ID } },
        properties: {
          Name: { title: [{ text: { content: name } }] },
          Contacts: { relation: contacts.map((c) => ({ id: c.url })) },
          "Contact Date": { date },
          Status: { status: { name: "Complete" } },
          "Meeting / Recording / Thread URL": { url: thread.url },
        },
        children: blocks.slice(0, 100) as never,
      });
      await append(notion, page.id, blocks.slice(100));
      console.log(`Created: ${name} https://app.notion.com/p/${bare(page.id)}`);
    } else {
      console.log(`\n### ${name}\nContact Date: ${first} to ${last}; ${thread.messages.length} messages`);
      for (const m of thread.messages.slice(-3)) console.log(`- ${m.at} ${m.sender}: ${m.text.slice(0, 120)}`);
    }
    counts.created++;
    limit--;
  }
  console.log(counts);
  if (!apply) console.log("Preview only. Nothing was written.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
