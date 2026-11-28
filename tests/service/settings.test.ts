import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SERVICE_APP_EVENTS, SERVICE_APP_PERMISSIONS } from "../../service/dispatcher.js";
import { REPOSITORY_VARIABLES, TOKEN_KINDS } from "../../service/job.js";
import { CHECK_UPDATE, DISPATCHER, FLEET_CHECK, FLEET_DEFAULTS, REPOSITORY_ONLY, WORKER } from "../../service/settings.js";
import type { Inputs } from "../../shared/contract.js";

/**
 * The deployment guide's settings tables are the declarations in
 * `service/settings.ts` read a second time, by whoever deploys the service:
 * held equal here, on name and on required or optional, in both directions,
 * the way `tests/platform-spec.test.ts` holds the runners' tables.
 */

const GUIDE = fs.readFileSync(path.join("docs", "deploying-the-service.md"), "utf8");

/** The text under each heading of `level`, keyed by the heading's own text. */
const sectionsOf = (text: string, level: number): ReadonlyMap<string, string> => {
  const marker = `${"#".repeat(level)} `;
  return new Map(
    text
      .split(new RegExp(`^(?=${marker})`, "m"))
      .filter((section) => section.startsWith(marker))
      .map((section) => {
        const [heading = "", ...body] = section.split("\n");
        return [heading.slice(marker.length).trim(), body.join("\n")];
      }),
  );
};

/** The first table in `text`, as its backticked first column to its second. */
const rowsOf = (text: string): ReadonlyMap<string, string> =>
  new Map(
    (text.match(/^\|.*\|$(?:\n^\|.*\|$)*/m)?.[0] ?? "").split("\n").flatMap((row) => {
      const [first = "", second = ""] = row
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim());
      const name = /^`([^`]+)`$/.exec(first)?.[1];
      return name === undefined ? [] : [[name, second] as const];
    }),
  );

const kindOf = (settings: Inputs): ReadonlyMap<string, string> =>
  new Map(Object.entries(settings).map(([name, setting]) => [name, setting.required ? "required" : "optional"]));

describe("the deployment guide's dispatcher settings", () => {
  const table = rowsOf(sectionsOf(sectionsOf(GUIDE, 2).get("The dispatcher") ?? "", 3).get("Settings") ?? "");

  it("finds the table", () => {
    expect(table.size).toBeGreaterThan(0);
  });

  it("lists every setting the dispatcher declares, and no other, each as required or optional as declared", () => {
    expect(new Map([...table].sort())).toEqual(new Map([...kindOf(DISPATCHER)].sort()));
  });
});

// #824: a fleet default may take every repository variable's name the service
// reads, but the repository's own scripts, and the dispatcher reads each.
describe("the dispatcher's fleet defaults", () => {
  const section = sectionsOf(sectionsOf(GUIDE, 2).get("The dispatcher") ?? "", 3).get("Fleet defaults") ?? "";
  const listed = (intro: RegExp): readonly string[] =>
    [...((intro.exec(section)?.[1] ?? "").matchAll(/`([A-Z_]+)`/g))].map((match) => match[1] ?? "");

  it("are every repository variable the service reads but AGENT_SETUP and AGENT_VERIFY", () => {
    expect([...FLEET_DEFAULTS]).toEqual(REPOSITORY_VARIABLES.filter((name) => name !== "AGENT_SETUP" && name !== "AGENT_VERIFY"));
  });

  it("are each an optional setting of the dispatcher's, empty where unset, as is each name it refuses", () => {
    for (const name of [...FLEET_DEFAULTS, ...Object.keys(REPOSITORY_ONLY)]) expect(DISPATCHER).toHaveProperty(name, { required: false, default: "" });
  });

  it("are listed in the guide's Fleet defaults section, every one and no other, with the three it refuses", () => {
    expect(listed(/repository\svariable\sthe\sservice\sreads\sbut\sthe\srepository's\sown\sscripts:\n\n((?:- .*\n(?: {2}.*\n)*)+)/)).toEqual([...FLEET_DEFAULTS]);
    expect(listed(/refuses\sto\sstart\*\*\swith\sany\sof\sthem\sset,\snaming\sthe\ssetting\sand\swhy:\n\n((?:- .*\n(?: {2}.*\n)*)+)/)).toEqual(Object.keys(REPOSITORY_ONLY));
  });
});

describe("the deployment guide's worker settings", () => {
  const table = rowsOf(sectionsOf(sectionsOf(GUIDE, 2).get("The worker") ?? "", 3).get("Settings") ?? "");

  it("finds the table", () => {
    expect(table.size).toBeGreaterThan(0);
  });

  it("lists every setting the worker declares, and no other, each as required or optional as declared", () => {
    expect(new Map([...table].sort())).toEqual(new Map([...kindOf(WORKER)].sort()));
  });
});

describe("the deployment guide's fleet check settings (#825)", () => {
  const table = rowsOf(sectionsOf(sectionsOf(GUIDE, 2).get("The fleet check") ?? "", 3).get("Settings") ?? "");

  it("finds the table", () => {
    expect(table.size).toBeGreaterThan(0);
  });

  it("lists every setting the fleet check declares, and no other, each as required or optional as declared", () => {
    expect(new Map([...table].sort())).toEqual(new Map([...kindOf(FLEET_CHECK)].sort()));
  });

  it("reads only settings the dispatcher has, so its container already holds them", () => {
    for (const [name, setting] of Object.entries(FLEET_CHECK)) expect(DISPATCHER).toHaveProperty(name, setting);
  });
});

describe("the deployment guide's update check settings (#857)", () => {
  const table = rowsOf(sectionsOf(sectionsOf(GUIDE, 2).get("The update check") ?? "", 3).get("Settings") ?? "");

  it("finds the table", () => {
    expect(table.size).toBeGreaterThan(0);
  });

  it("lists every setting the update check declares, and no other, each as required or optional as declared", () => {
    expect(new Map([...table].sort())).toEqual(new Map([...kindOf(CHECK_UPDATE)].sort()));
  });
});

// #560: what the dispatcher checks the App's own record against at start is
// the guide's Permissions table and event list, read by whoever sets up the App.
describe("the deployment guide's App permissions and events", () => {
  const app = sectionsOf(sectionsOf(GUIDE, 2).get("The GitHub App") ?? "", 3);
  // Every data row of the table, and every bolded name in the clause listing
  // the events, is kept, by its API name where it gives one and by its own
  // text where it does not: a row or an event without one fails the
  // comparison rather than being dropped before it, and a repeated one is
  // kept twice rather than collapsed.
  const permissions = ((app.get("Permissions") ?? "").match(/^\|.*\|$(?:\n^\|.*\|$)*/m)?.[0] ?? "")
    .split("\n")
    .slice(2)
    .map((row) => {
      const [label = "", api = "", access = ""] = row
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim());
      return [/^`([^`]+)`$/.exec(api)?.[1] ?? `${label} (no API name: "${api}")`, access] as const;
    });
  const events = [...(/under \*Subscribe to events\*,([^.]*)\./.exec(app.get("The webhook") ?? "")?.[1] ?? "").matchAll(/\*\*([^*]+)\*\*(?: \(`([^`]+)`\))?/g)].map(
    (match) => match[2] ?? `${match[1]} (no API name)`,
  );

  it("finds the table and the list", () => {
    expect(permissions.length).toBeGreaterThan(0);
    expect(events.length).toBeGreaterThan(0);
  });

  it("lists every permission the service needs, by its API name, and no other, each at the access needed", () => {
    expect([...permissions].sort()).toEqual(Object.entries(SERVICE_APP_PERMISSIONS).sort());
  });

  it("lists every event the service needs, and no other", () => {
    expect([...events].sort()).toEqual([...SERVICE_APP_EVENTS].sort());
  });

  // #571: the paragraph under the table names each kind of token the worker
  // asks for, in the order the code declares them.
  it("names every token kind the code declares, and no other, in the paragraph on the kinds", () => {
    const paragraph = /^The worker asks for one of (\w+) kinds of token at each phase:([\s\S]*?)\n\n/m.exec(app.get("Permissions") ?? "");
    const named = [...(paragraph?.[2] ?? "").matchAll(/(?:^|; (?:and )?)\s*`([a-z]+)`, which/g)].map((match) => match[1]);
    expect(named).toEqual([...TOKEN_KINDS]);
    expect(paragraph?.[1]).toBe(["one", "two", "three", "four", "five"][TOKEN_KINDS.length - 1]);
  });
});
