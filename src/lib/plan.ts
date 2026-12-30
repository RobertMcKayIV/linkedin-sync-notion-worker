import type { Client } from "@notionhq/client";

import { parseCsv, parseConnectionsCsv } from "./csv.js";
import {
  buildConnectionSummaries,
  buildPeopleIndex,
  matchConnection,
  normUrl,
  type ConnectionSummary,
  type PeopleRecord,
} from "./linkedin.js";
import { MY_LINKEDIN_URL, MY_PEOPLE_RECORD_ID } from "./config.js";
import { fetchAllPeople } from "./people.js";

export interface PlanConnectionSummary {
  fullName: string;
  linkedinUrl: string;
  email: string;
  company: string;
  position: string;
  connectedOn: string;
  totalMessages: number;
}

export interface PlanCreate {
  connection: PlanConnectionSummary;
}

export interface PlanUpdate {
  personId: string;
  personName: string;
  matchMethod: string;
  connection: PlanConnectionSummary;
  fillLinkedin: boolean;
  fillEmail: boolean;
  addConnectionRelation: boolean;
}

export interface PlanFuzzyCandidate {
  connection: PlanConnectionSummary;
  candidatePersonId: string;
  candidatePersonName: string;
  score: number;
}

/** Exact name match whose stored URL belongs to none of the current connections. */
export interface PlanUrlChange {
  connection: PlanConnectionSummary;
  personId: string;
  personName: string;
  storedUrl: string;
}

export interface SyncPlan {
  stats: {
    connectionsInExport: number;
    inScope: number;
    creates: number;
    updates: number;
    fuzzyCandidates: number;
    urlChanges: number;
  };
  creates: PlanCreate[];
  updates: PlanUpdate[];
  fuzzyCandidates: PlanFuzzyCandidate[];
  urlChanges: PlanUrlChange[];
}

function toPlanSummary(s: ConnectionSummary): PlanConnectionSummary {
  return {
    fullName: s.fullName,
    linkedinUrl: s.urlNorm,
    email: s.email,
    company: s.company,
    position: s.position,
    connectedOn: s.connectedOn,
    totalMessages: s.totalMessages,
  };
}

export async function buildPlan(
  notion: Client,
  connectionsCsv: string,
  messagesCsv: string,
  sinceDate: string | null,
  knownPeople?: PeopleRecord[],
): Promise<SyncPlan> {
  const connections = parseConnectionsCsv(connectionsCsv);
  const messages = parseCsv(messagesCsv).filter((m) => (m["IS MESSAGE DRAFT"] ?? "No") === "No");

  // Deactivated accounts export with no name or URL; they would become blank People records.
  const summaries = buildConnectionSummaries(connections, messages, MY_LINKEDIN_URL).filter(
    (s) => s.fullName.trim() && s.urlNorm,
  );
  const people = knownPeople ?? (await fetchAllPeople(notion));
  const index = buildPeopleIndex(people);

  const connectionUrls = new Set(summaries.map((s) => s.urlNorm));

  const inScope = sinceDate ? summaries.filter((s) => s.connectedOn > sinceDate) : summaries;

  const creates: PlanCreate[] = [];
  const updates: PlanUpdate[] = [];
  const fuzzyCandidates: PlanFuzzyCandidate[] = [];

  const urlChanges: PlanUrlChange[] = [];

  for (const summary of inScope) {
    const result = matchConnection(summary, index);

    if (result.method === "no_match") {
      creates.push({ connection: toPlanSummary(summary) });
    } else if (result.method.startsWith("fuzzy:")) {
      const score = Number(result.method.slice("fuzzy:".length));
      fuzzyCandidates.push({
        connection: toPlanSummary(summary),
        candidatePersonId: result.match!.url,
        candidatePersonName: result.match!.name,
        score,
      });
    } else {
      const person = result.match!;
      const storedUrl = normUrl(person.linkedin);
      if (result.method === "name_exact" && storedUrl && storedUrl !== summary.urlNorm) {
        if (connectionUrls.has(storedUrl)) {
          // The stored URL is another connection, so this is a namesake.
          creates.push({ connection: toPlanSummary(summary) });
        } else {
          urlChanges.push({
            connection: toPlanSummary(summary),
            personId: person.url,
            personName: person.name,
            storedUrl: person.linkedin,
          });
        }
        continue;
      }
      updates.push({
        personId: person.url,
        personName: person.name,
        matchMethod: result.method,
        connection: toPlanSummary(summary),
        fillLinkedin: !person.linkedin,
        fillEmail: !person.email && !!summary.email,
        addConnectionRelation: !person.linkedinConnections.includes(MY_PEOPLE_RECORD_ID),
      });
    }
  }

  return {
    stats: {
      connectionsInExport: summaries.length,
      inScope: inScope.length,
      creates: creates.length,
      updates: updates.length,
      fuzzyCandidates: fuzzyCandidates.length,
      urlChanges: urlChanges.length,
    },
    creates,
    updates,
    fuzzyCandidates,
    urlChanges,
  };
}
