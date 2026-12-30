import type { Client } from "@notionhq/client";

import type { Decision } from "./apply.js";
import { CONTACTS_DATA_SOURCE_ID } from "./config.js";
import { normUrl } from "./linkedin.js";
import { plainText } from "./people.js";

export const REVIEW_TITLE = "LinkedIn match review";

export type Kind = "Possible match" | "URL change" | "New record";

export interface ReviewRow extends Decision {
  id: string;
  applied: boolean;
}

/** The review database on the import page, or null if there is none yet. */
export async function findReview(notion: Client, pageId: string): Promise<string | null> {
  let cursor: string | undefined;
  do {
    const res = await notion.blocks.children.list({ block_id: pageId, start_cursor: cursor });
    for (const block of res.results as any[]) {
      if (block.type === "child_database" && block.child_database.title === REVIEW_TITLE) {
        const database = (await notion.databases.retrieve({ database_id: block.id })) as any;
        return database.data_sources[0].id;
      }
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return null;
}

export async function createReview(notion: Client, pageId: string): Promise<string> {
  const options = (...names: string[]) => ({ select: { options: names.map((name) => ({ name })) } });
  const database = (await notion.databases.create({
    parent: { type: "page_id", page_id: pageId },
    title: [{ text: { content: REVIEW_TITLE } }],
    initial_data_source: {
      properties: {
        Name: { title: {} },
        Kind: options("Possible match", "URL change", "New record"),
        Decision: options("Same", "Different", "Skip"),
        "Notion record": { relation: { data_source_id: CONTACTS_DATA_SOURCE_ID, single_property: {} } },
        "LinkedIn URL": { url: {} },
        "Previous URL": { url: {} },
        Company: { rich_text: {} },
        Applied: { checkbox: {} },
      },
    },
  } as never)) as any;
  return database.data_sources[0].id;
}

export async function readRows(notion: Client, dataSourceId: string): Promise<ReviewRow[]> {
  const rows: ReviewRow[] = [];
  let cursor: string | undefined;
  do {
    const res = await notion.dataSources.query({ data_source_id: dataSourceId, start_cursor: cursor, page_size: 100 });
    for (const page of res.results as any[]) {
      const p = page.properties;
      rows.push({
        id: page.id,
        name: plainText(p.Name.title),
        url: normUrl(p["LinkedIn URL"].url ?? ""),
        decision: (p.Decision.select?.name ?? "").toLowerCase(),
        personId: p["Notion record"].relation[0]?.id ?? "",
        applied: p.Applied.checkbox,
      });
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return rows;
}

export async function addRow(
  notion: Client,
  dataSourceId: string,
  row: { kind: Kind; name: string; url: string; company: string; personId?: string },
): Promise<void> {
  await notion.pages.create({
    parent: { type: "data_source_id", data_source_id: dataSourceId },
    properties: {
      Name: { title: [{ text: { content: row.name } }] },
      Kind: { select: { name: row.kind } },
      "LinkedIn URL": { url: row.url },
      Company: { rich_text: [{ text: { content: row.company } }] },
      ...(row.personId ? { "Notion record": { relation: [{ id: row.personId }] } } : {}),
    },
  });
}

export async function markApplied(notion: Client, rowId: string, personId: string, previousUrl: string) {
  await notion.pages.update({
    page_id: rowId,
    properties: {
      Applied: { checkbox: true },
      "Notion record": { relation: [{ id: personId }] },
      ...(previousUrl ? { "Previous URL": { url: previousUrl } } : {}),
    },
  });
}
