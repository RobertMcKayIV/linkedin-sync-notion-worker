/**
 * Logs LinkedIn threads as Touchpoints per the Relationship Touchpoint SOP.
 * Previews unless --apply is passed.
 *
 *   NOTION_API_TOKEN=... npm run linkedin-messages -- <messages.csv> \
 *     [--since=YYYY-MM-DD] [--limit=N] [--apply]
 */
import { appendFileSync, readFileSync } from "node:fs";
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
  const ids: string[] = [];
  for (let i = 0; i < blocks.length; i += 100) {
    const res = await notion.blocks.children.append({ block_id: pageId, children: blocks.slice(i, i + 100) as never });
    ids.push(...res.results.map((r) => r.id));
  }
  return ids;
}

const norm = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** What a page already holds: its text, message minutes, and whether it has a Transcript heading. */
async function readPage(notion: Client, blockId: string, depth = 0) {
  const page = { text: "", lines: new Set<string>(), minutes: new Set<number>(), hasTranscript: false };
  let cursor: string | undefined;
  do {
    const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor });
    for (const block of res.results as any[]) {
      const rich: any[] = block[block.type]?.rich_text ?? [];
      const text = plainText(rich);
      page.text += norm(text);
      for (const line of text.split("\n")) page.lines.add(norm(line));
      if (/^heading/.test(block.type) && /transcript/i.test(text)) page.hasTranscript = true;
      for (const t of rich) {
        if (t.mention?.date) page.minutes.add(Math.floor(Date.parse(t.mention.date.start) / 60000));
      }
      if (block.has_children && depth < 3) {
        const child = await readPage(notion, block.id, depth + 1);
        page.text += child.text;
        child.minutes.forEach((m) => page.minutes.add(m));
        child.lines.forEach((l) => page.lines.add(l));
        page.hasTranscript ||= child.hasTranscript;
      }
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return page;
}

/**
 * A full-page meeting note refuses appends to the page itself, so its
 * transcript goes in the notes section. Only the newer API exposes that id.
 */
async function writableBlock(meetings: Client, pageId: string): Promise<string> {
  const block = (await meetings.blocks.retrieve({ block_id: pageId })) as any;
  return block.meeting_notes?.children?.notes_block_id ?? pageId;
}

const title = (p: any) => plainText(p.properties.Name.title);

/** LinkedIn-titled Touchpoints for exactly these contacts, oldest first. Gmail-linked ones are emails. */
function linkedInTouchpoints(existing: any[], contacts: { url: string }[]) {
  const wanted = contacts.map((c) => bare(c.url)).sort().join();
  return existing
    .filter(
      (p) =>
        /linked\s?in/i.test(title(p)) &&
        !/mail\.google\.com/.test(p.properties["Meeting / Recording / Thread URL"]?.url ?? "") &&
        p.properties.Contacts.relation.map((r: { id: string }) => bare(r.id)).sort().join() === wanted,
    )
    .sort((a, b) => a.created_time.localeCompare(b.created_time));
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
  const meetings = new Client({ auth: token, notionVersion: "2026-03-11" });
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

  const existing = await fetchTouchpoints(notion);

  // One Touchpoint per set of contacts, even if LinkedIn split the conversation.
  const groups = new Map<string, { contacts: { url: string; name: string }[]; messages: Message[]; url: string }>();
  for (const { thread, contacts } of matched) {
    const key = contacts.map((c) => bare(c.url)).sort().join();
    const group = groups.get(key) ?? { contacts, messages: [], url: thread.url };
    group.messages.push(...thread.messages);
    group.messages.sort((a, b) => a.at.localeCompare(b.at));
    groups.set(key, group);
  }

  const undoLog = `linkedin-messages-undo-${Date.now()}.jsonl`;
  const log = (entry: object) => appendFileSync(undoLog, `${JSON.stringify(entry)}\n`);
  if (apply) console.log(`Undo log: ${undoLog}`);

  const failed: string[] = [];
  let limit = Number(flag("limit") ?? Infinity);
  const counts = { created: 0, updated: 0, unchanged: 0, contactsWithSeveral: 0 };
  for (const { contacts, messages, url } of groups.values()) {
    if (limit <= 0) break;
    const first = day(messages[0].at);
    const last = day(messages.at(-1)!.at);
    const name = `LinkedIn DM with ${contacts.map((c) => c.name).join(", ")}`;
    const [target, ...others] = linkedInTouchpoints(existing, contacts);
    if (others.length) {
      counts.contactsWithSeveral++;
      console.log(`Several LinkedIn Touchpoints: ${[target, ...others].map((p) => `"${title(p)}" ${p.url}`).join(" | ")}`);
    }

    if (target) {
      const blockId = await writableBlock(meetings, target.id);
      const page = await readPage(notion, blockId);
      const fresh = messages.filter((m) => {
        const text = norm(m.text);
        // Short messages must match a whole line, so "Thanks" is not found inside a longer one.
        // A hand-typed line may put the sender and time in front of the message.
        const onPage =
          text.length >= 20
            ? page.text.includes(text)
            : page.lines.has(text) || (text.length >= 12 && [...page.lines].some((l) => l.endsWith(text)));
        if (m.text.trim() === "[attachment]" && page.text.includes("attachment")) return false;
        return !page.minutes.has(Math.floor(Date.parse(m.at) / 60000)) && !onPage;
      });
      if (!fresh.length) {
        counts.unchanged++;
        continue;
      }
      const before = target.properties["Contact Date"]?.date;
      const beforeUrl = target.properties["Meeting / Recording / Thread URL"]?.url;
      // An unsent draft's Contact Date is its intended send time, so it is left alone.
      const planned = ["Not started", "Drafting", "Ready to Send"].includes(target.properties.Status.status?.name);
      const starts = [first, before?.start?.slice(0, 10)].filter(Boolean).sort() as string[];
      const ends = [last, (before?.end ?? before?.start)?.slice(0, 10)].filter(Boolean).sort() as string[];
      const properties = {
        ...(planned ? {} : { "Contact Date": { date: { start: starts[0], end: ends.at(-1)! } } }),
        ...(beforeUrl ? {} : { "Meeting / Recording / Thread URL": { url } }),
      };
      console.log(`${apply ? "Updating" : "Would update"} "${title(target)}" with ${fresh.length} messages ${target.url}`);
      if (apply) {
        const heading = { heading_2: { rich_text: [{ text: { content: "Transcript" } }] } };
        log({ updating: target.id, contactDate: before ?? null, url: beforeUrl ?? null });
        const blocks = [...(page.hasTranscript ? [] : [heading]), ...fresh.map(messageBlock)];
        try {
          log({ appended: await append(blockId === target.id ? notion : meetings, blockId, blocks) });
          if (Object.keys(properties).length) await notion.pages.update({ page_id: target.id, properties });
        } catch (err) {
          failed.push(`${title(target)} ${target.url}: ${(err as Error).message}`);
          continue;
        }
      }
      counts.updated++;
      limit--;
      continue;
    }

    if (apply) {
      const blocks = [
        { heading_2: { rich_text: [{ text: { content: "Transcript" } }] } },
        ...messages.map(messageBlock),
      ];
      const page = await notion.pages.create({
        parent: { type: "data_source_id", data_source_id: TOUCHPOINTS_DATA_SOURCE_ID },
        icon: { type: "custom_emoji", custom_emoji: { id: TOUCHPOINT_ICON_ID } },
        properties: {
          Name: { title: [{ text: { content: name } }] },
          Contacts: { relation: contacts.map((c) => ({ id: c.url })) },
          "Contact Date": { date: { start: first, end: last } },
          Status: { status: { name: "Complete" } },
          "Meeting / Recording / Thread URL": { url },
        },
        children: blocks.slice(0, 100) as never,
      });
      log({ created: page.id });
      await append(notion, page.id, blocks.slice(100));
    }
    counts.created++;
    limit--;
  }
  console.log(counts);
  if (failed.length) console.log(`Failed:\n${failed.join("\n")}`);
  if (!apply) console.log("Preview only. Nothing was written.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
