import type { Client } from "@notionhq/client";

/**
 * What has been logged, kept in a code block on the import page: for each set of
 * contacts, the time of the last message on their Touchpoint. Without it every
 * run would re-read every transcript. Deleting the block forces a full re-check.
 */
export type Ledger = Record<string, string>;

const CAPTION = "LinkedIn import ledger (managed by the Worker)";

export async function readLedger(notion: Client, pageId: string): Promise<{ blockId?: string; entries: Ledger }> {
  let cursor: string | undefined;
  do {
    const res = await notion.blocks.children.list({ block_id: pageId, start_cursor: cursor });
    for (const block of res.results as any[]) {
      if (block.type === "code" && block.code.caption[0]?.plain_text === CAPTION) {
        const json = block.code.rich_text.map((t: any) => t.plain_text).join("");
        return { blockId: block.id, entries: JSON.parse(json || "{}") };
      }
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return { entries: {} };
}

export async function writeLedger(notion: Client, pageId: string, entries: Ledger, blockId?: string) {
  const chunks = JSON.stringify(entries).match(/[\s\S]{1,2000}/g)!;
  const code = {
    language: "json" as const,
    rich_text: chunks.map((content) => ({ text: { content } })),
    caption: [{ text: { content: CAPTION } }],
  };
  if (blockId) await notion.blocks.update({ block_id: blockId, code });
  else await notion.blocks.children.append({ block_id: pageId, children: [{ code }] });
}
