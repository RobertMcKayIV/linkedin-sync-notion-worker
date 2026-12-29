import { normUrl } from "./linkedin.js";

export interface Message {
  at: string; // ISO, UTC
  sender: string;
  text: string;
}

export interface Thread {
  url: string;
  participants: { url: string; name: string }[];
  messages: Message[];
}

/** Two-way, non-spam conversations with activity on or after `since` (YYYY-MM-DD). */
export function buildThreads(rows: Record<string, string>[], myUrl: string, since: string): Thread[] {
  const me = normUrl(myUrl);
  const byId = new Map<string, Record<string, string>[]>();
  for (const row of rows) {
    if (row["IS MESSAGE DRAFT"] === "Yes" || row["FOLDER"] === "SPAM" || !row["CONVERSATION ID"]) continue;
    byId.set(row["CONVERSATION ID"], [...(byId.get(row["CONVERSATION ID"]) ?? []), row]);
  }

  const threads: Thread[] = [];
  for (const [id, list] of byId) {
    list.sort((a, b) => a["DATE"].localeCompare(b["DATE"]));
    if (list[list.length - 1]["DATE"] < since) continue;
    const senders = list.map((r) => normUrl(r["SENDER PROFILE URL"]));
    if (!senders.includes(me) || senders.every((s) => s === me)) continue;

    const names = new Map<string, string>();
    for (const row of list) {
      const from = normUrl(row["SENDER PROFILE URL"]);
      if (from && from !== me) names.set(from, row["FROM"]);
      for (const to of (row["RECIPIENT PROFILE URLS"] ?? "").split(",").map((u) => normUrl(u))) {
        if (to && to !== me && !names.has(to)) names.set(to, row["TO"]);
      }
    }

    threads.push({
      url: `https://www.linkedin.com/messaging/thread/${id}/`,
      participants: [...names].map(([url, name]) => ({ url, name })),
      messages: list.map((r) => ({
        at: `${r["DATE"].replace(" UTC", "").replace(" ", "T")}Z`,
        sender: r["FROM"],
        text: r["CONTENT"] + (r["ATTACHMENTS"] ? "\n[attachment]" : ""),
      })),
    });
  }
  return threads.sort((a, b) => b.messages.at(-1)!.at.localeCompare(a.messages.at(-1)!.at));
}
