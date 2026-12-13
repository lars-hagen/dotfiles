import { basename } from "node:path";

type Selection = readonly [string, readonly string[]];

const profiles: Record<string, Record<string, Selection>> = {
  "linked-list": {
    "poc.c": ["caller.c", ["UNIX_VERTEX_ENTRY_OFFSET", "UNIX_VERTEX_SCC_OFFSET", "store_u64"]],
    "workload.c": ["caller.c", ["UNIX_VERTEX_ENTRY_OFFSET", "UNIX_VERTEX_SCC_OFFSET", "store_u64"]],
    "xdk_ptr.c": ["region.c", ["choose_window_start", "choose_wide_start"]],
    "xdk_kaslr.c": ["region.c", ["choose_window_start", "choose_wide_start"]],
    "xdk_ptr.h": ["region.h", ["choose_window_start"]],
    "xdk_kaslr.h": ["region.h", ["choose_window_start"]],
  },
  "window-scoring": {
    "xdk_ptr.c": ["decision-source", ["choose_window_start", "choose_wide_start"]],
    "xdk_kaslr.c": ["decision-source", ["choose_window_start", "choose_wide_start"]],
    "xdk_ptr.h": ["decision-header", ["choose_window_start"]],
    "xdk_kaslr.h": ["decision-header", ["choose_window_start"]],
  },
};

const projections: Record<string, string> = {
  "caller.c": `/* Audit-only linked-list control-flow projection. */
#include <stdbool.h>
#include <stddef.h>

struct pair {
\tstruct pair *next;
\tstruct pair *prev;
};

struct item {
\tstruct pair members;
\tstruct pair primary;
\tstruct pair group;
};

struct link {
\tstruct pair member;
};

#line 3330 __SOURCE_FILE__
static bool item_was_published(const struct item *items, size_t item_count)
{
\tsize_t slot;

#line 3336 __SOURCE_FILE__
\tfor (slot = 0; slot < item_count; slot++) {
\t\tconst struct pair *primary = &items[slot].primary;

#line 3343 __SOURCE_FILE__
\t\tif (primary->next != primary || primary->prev != primary)
#line 3345 __SOURCE_FILE__
\t\t\treturn true;
\t}
\treturn false;
}

#line 3437 __SOURCE_FILE__
static void project_list_writes(struct item *items, struct link *links,
\t\t\t\tsize_t item_count, struct item *peer)
{
\tsize_t slot;

\tfor (slot = 0; slot < item_count; slot++) {
\t\tstruct item *item = &items[slot];
\t\tstruct link *link = &links[slot];

#line 3447 __SOURCE_FILE__
\t\tlink->member.next = &item->members;
#line 3449 __SOURCE_FILE__
\t\tlink->member.prev = &item->members;
#line 3451 __SOURCE_FILE__
\t\titem->members.next = &link->member;
#line 3452 __SOURCE_FILE__
\t\titem->members.prev = &link->member;
#line 3453 __SOURCE_FILE__
\t\titem->primary.next = &item->primary;
#line 3455 __SOURCE_FILE__
\t\titem->primary.prev = &item->primary;
#line 3457 __SOURCE_FILE__
\t\titem->group.next = &peer->group;
#line 3459 __SOURCE_FILE__
\t\titem->group.prev = &peer->group;
\t}
}
`,
  "region.c": `/* Audit-only projection: this source has no linked-list writes. */
#line 1 __SOURCE_FILE__
#include "region.h"
`,
  "region.h": `/* Audit-only projection: no linked-list state is declared here. */
#line 1 __SOURCE_FILE__
#ifndef REGION_H
#define REGION_H
#endif
`,
};

export type ProjectionResult = { kind?: string; text?: string };

export function auditProjection(path: string, text: string, profile: string, sourceIdentity: string): ProjectionResult {
  const selections = profiles[profile];
  if (!selections) throw new Error(`unknown projection profile ${JSON.stringify(profile)}; choose: ${Object.keys(profiles).sort().join(", ")}`);
  const selection = selections[sourceIdentity];
  if (!selection) return {};
  const [projectedName, markers] = selection;
  const expected = projectedName === "decision-source" ? "region.c"
    : projectedName === "decision-header" ? "region.h" : projectedName;
  if (basename(path) !== expected) {
    throw new Error(`projection profile ${JSON.stringify(profile)} expected ${JSON.stringify(sourceIdentity)} to be named ${JSON.stringify(expected)}, not ${JSON.stringify(basename(path))}`);
  }
  const missing = markers.filter(marker => !text.includes(marker));
  if (missing.length) throw new Error(`projection identity check failed for ${JSON.stringify(sourceIdentity)}; missing source markers: ${missing.join(", ")}`);
  const template = projections[projectedName];
  return { kind: projectedName, ...(template ? { text: template.replaceAll("__SOURCE_FILE__", JSON.stringify(sourceIdentity)) } : {}) };
}

export const projectionNames = Object.keys(profiles).sort();
