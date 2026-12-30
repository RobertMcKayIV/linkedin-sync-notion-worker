import type { Client } from "@notionhq/client";

import * as config from "./config.js";
import { normUrl } from "./linkedin.js";
import type { PeopleRecord } from "./linkedin.js";
import type { PlanConnectionSummary, SyncPlan } from "./plan.js";

export interface Decision {
  url: string;
  name: string;
  decision: "same" | "different" | "skip" | "";
  personId: string;
}

export type Action =
  | { kind: "create"; connection: PlanConnectionSummary }
  | { kind: "update"; personId: string; connectionUrl: string; url?: string; addRelation: boolean };

const bare = (id: string) => id.replace(/-/g, "").slice(-32);

export const planConnections = (plan: SyncPlan) =>
  [...plan.creates, ...plan.updates, ...plan.fuzzyCandidates, ...plan.urlChanges].map((x) => x.connection);

/**
 * Turns a plan plus reviewed decisions into writes. "Same" takes the export's
 * URL and keeps the Notion name. Unreviewed possible matches are held back, and
 * so is any record that two connections claim.
 */
export function resolveActions(plan: SyncPlan, people: PeopleRecord[], decisions: Decision[]) {
  const byId = new Map(people.map((p) => [bare(p.url), p]));
  const byUrl = new Map(people.filter((p) => p.linkedin).map((p) => [normUrl(p.linkedin), p]));
  const connections = new Map(planConnections(plan).map((c) => [c.linkedinUrl, c]));
  const unsure = new Set([...plan.fuzzyCandidates, ...plan.urlChanges].map((x) => x.connection.linkedinUrl));

  const creates: Action[] = [];
  const claims = new Map<string, string[]>();
  const problems: string[] = [];
  const decided = new Set<string>();
  const same = new Set<string>();
  const claim = (personId: string, url: string) =>
    claims.set(bare(personId), [...(claims.get(bare(personId)) ?? []), url]);

  for (const { url, name, decision, personId } of decisions) {
    const connection = connections.get(url);
    if (!connection || !decision) continue;
    decided.add(url);
    if (decision === "same") {
      same.add(url);
      if (byId.has(bare(personId))) claim(personId, url);
      else problems.push(`${name}: marked Same but no Notion record is chosen`);
    } else if (decision === "different" && !byUrl.has(url)) {
      creates.push({ kind: "create", connection });
    }
  }

  for (const { connection } of plan.creates) {
    if (!decided.has(connection.linkedinUrl)) creates.push({ kind: "create", connection });
  }
  for (const u of plan.updates) {
    if (!decided.has(u.connection.linkedinUrl)) claim(u.personId, u.connection.linkedinUrl);
  }

  const updates: Action[] = [];
  for (const [id, urls] of claims) {
    const person = byId.get(id)!;
    // One person with two profiles: the record already holds one of them, so it stays.
    const held = normUrl(person.linkedin);
    const secondProfiles = urls.length > 1 && urls.includes(held) && urls.every((u) => u === held || same.has(u));
    if (urls.length > 1 && !secondProfiles) {
      problems.push(
        `${person.name}: not changed, because two LinkedIn profiles point to this record (${urls.join(" and ")}). ` +
          "In the review database, mark Same on a second profile of this person, or Different or Skip otherwise. Calling again will not fix this.",
      );
      continue;
    }
    const target = secondProfiles ? held : urls[0];
    const url = held === target ? undefined : target;
    const addRelation = !person.linkedinConnections.some((r) => bare(r) === bare(config.MY_PEOPLE_RECORD_ID));
    if (url || addRelation) {
      updates.push({ kind: "update", personId: person.url, connectionUrl: target, url, addRelation });
    }
  }

  return {
    actions: [...creates, ...updates],
    held: [...unsure].filter((url) => !decided.has(url)).length,
    problems,
  };
}

/** Performs one write. Returns the record as it now stands, and the URL it replaced. */
export async function writeAction(
  notion: Client,
  action: Action,
  before?: PeopleRecord,
): Promise<{ record: PeopleRecord; previousUrl: string }> {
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
    return {
      record: {
        url: created.id,
        name: c.fullName,
        linkedin: c.linkedinUrl,
        email: c.email,
        linkedinConnections: [config.MY_PEOPLE_RECORD_ID],
      },
      previousUrl: "",
    };
  }

  const existing = before!.linkedinConnections;
  const connectionsAfter = action.addRelation ? [...existing, config.MY_PEOPLE_RECORD_ID] : existing;
  await notion.pages.update({
    page_id: action.personId,
    properties: {
      ...(action.url ? { [config.LINKEDIN_PROP]: { url: action.url } } : {}),
      ...(action.addRelation
        ? { [config.CONNECTIONS_RELATION_PROP]: { relation: connectionsAfter.map((id) => ({ id })) } }
        : {}),
    },
  });
  return {
    record: { ...before!, linkedin: action.url ?? before!.linkedin, linkedinConnections: connectionsAfter },
    previousUrl: action.url ? before!.linkedin : "",
  };
}
