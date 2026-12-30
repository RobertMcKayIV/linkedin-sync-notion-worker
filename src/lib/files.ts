import type { Client } from "@notionhq/client";

interface Attached {
  name: string;
  url: string;
}

/** CSV files on a page: file blocks (including inside toggles) and Files properties. */
async function attachedFiles(notion: Client, pageId: string): Promise<Attached[]> {
  const found: Attached[] = [];
  const add = (f: any, name: string) => {
    const url = f?.file?.url ?? f?.external?.url;
    if (url) found.push({ name, url });
  };

  const walk = async (blockId: string, depth: number) => {
    let cursor: string | undefined;
    do {
      const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor });
      for (const block of res.results as any[]) {
        if (block.type === "file") add(block.file, block.file.name ?? "");
        else if (block.has_children && block.type !== "child_page" && depth < 2) await walk(block.id, depth + 1);
      }
      cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
    } while (cursor);
  };
  await walk(pageId, 0);

  const page = (await notion.pages.retrieve({ page_id: pageId })) as any;
  for (const property of Object.values<any>(page.properties)) {
    if (property.type === "files") for (const f of property.files) add(f, f.name);
  }
  return found;
}

/** Downloads Connections.csv and messages.csv from a page. The last match of each wins. */
export async function readExports(notion: Client, pageId: string) {
  const files = await attachedFiles(notion, pageId);
  const download = async (pattern: RegExp, label: string) => {
    const file = files.filter((f) => pattern.test(f.name)).at(-1);
    if (!file) throw new Error(`Attach ${label} to the page. Found: ${files.map((f) => f.name).join(", ") || "no files"}`);
    const res = await fetch(file.url);
    if (!res.ok) throw new Error(`Could not download ${file.name}: HTTP ${res.status}`);
    return (await res.text()).replace(/^\uFEFF/, "");
  };
  return {
    connectionsCsv: await download(/connections.*\.csv$/i, "Connections.csv"),
    messagesCsv: await download(/messages.*\.csv$/i, "messages.csv"),
  };
}
