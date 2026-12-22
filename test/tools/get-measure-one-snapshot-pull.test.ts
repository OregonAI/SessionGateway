// Seam 1 (test/CLAUDE.md): get_measure's answer is made from one state of the Index, although it waits for OLIS in the
// middle of the call (ticket #201; ADR-0049). Each case holds the server's live lookup (test/support/held-fetch.ts),
// runs a real full pull that commits while the call waits, and then lets the lookup go. Each case has a system of its
// own, a copy of the run's template for this clock (test/CLAUDE.md, "Templates"): the pull that is the subject is the
// second one. Every row and value a case adds or changes is MADE UP.
import { afterEach, describe, expect, it } from "vitest";
import { createHeldFetch, type HeldFetch } from "../support/held-fetch.ts";
import { liveStatusOf } from "../support/live-status.ts";
import { callTool, connectClient, type ToolOutcome } from "../support/mcp-clients.ts";
import { memberSponsorRow } from "../support/sponsors.ts";
import { systemTemplate, type System } from "../support/system.ts";

const pulledAt = "2025-04-10T17:00:00Z";
// The pull during the wait runs a day later, so it moves the As of.
const pulledAgainAt = "2025-04-11T17:00:00Z";

const template = systemTemplate({ clockAt: pulledAt });
const started: System[] = [];

afterEach(async () => {
  for (const system of started.splice(0)) await system.stop();
});

/** A system whose server's live lookup the case can hold, with time enough for a pull to run while it does. */
async function heldSystem(): Promise<{ system: System; held: HeldFetch }> {
  const held = createHeldFetch();
  const system = await template.start({ serverEnv: { OLIS_LIVE_TIMEOUT_MS: "30000" }, serverFetch: held.fetch });
  started.push(system);
  return { system, held };
}

async function getMeasure(system: System): Promise<ToolOutcome> {
  const connected = await connectClient("2026-07-28", system.handler);
  try {
    return await callTool(connected, "get_measure", { measure: "SB 69" });
  } finally {
    await connected.close();
  }
}

/** The Index's part of an answer: everything but the block read from OLIS. */
function indexPartOf(outcome: ToolOutcome): Record<string, unknown> {
  expect(outcome.isError).toBe(false);
  const { live_status: _live, ...rest } = outcome.structured ?? {};
  return rest;
}

/** Calls get_measure, and runs `during` while the call waits for OLIS. */
async function getMeasureWhile(system: System, held: HeldFetch, during: () => Promise<void>): Promise<ToolOutcome> {
  const lookup = held.holdNextLookup();
  const call = getMeasure(system);
  await lookup.reached;
  try {
    await during();
  } finally {
    lookup.release();
  }
  return call;
}

/** A pull a day later that brings SB 69 a Member sponsor, "Sen Bonham" (MADE UP), which get_measure lists. */
async function pullASponsor(system: System): Promise<void> {
  system.clock.set(pulledAgainAt);
  system.olis.addRows("MeasureSponsors", [memberSponsorRow("990201", "Sen Bonham", "Chief", "1")]);
  await system.pullAgain();
}

describe("a Pull that commits while the live lookup waits", () => {
  it("changes nothing in the Index part of the answer", async () => {
    const { system, held } = await heldSystem();
    const before = indexPartOf(await getMeasure(system));

    const during = await getMeasureWhile(system, held, () => pullASponsor(system));

    expect(indexPartOf(during)).toEqual(before);
    // The pull did commit: the next call shows what it brought.
    const after = indexPartOf(await getMeasure(system));
    expect(after["sponsors"]).toHaveLength(1);
    expect(after["as_of"]).toBe("2025-04-11T10:00:00-07:00");
  });

  it("leaves no read transaction open: a call made while the first one waits sees what the pull brought", async () => {
    const { system, held } = await heldSystem();
    let meanwhile: Record<string, unknown> = {};

    await getMeasureWhile(system, held, async () => {
      await pullASponsor(system);
      // Only the first lookup is held, so this call answers, on the same server, while that one still waits.
      held.stopHolding();
      meanwhile = indexPartOf(await getMeasure(system));
    });

    expect(meanwhile["sponsors"]).toHaveLength(1);
    expect(meanwhile["as_of"]).toBe("2025-04-11T10:00:00-07:00");
  });

  it("changes nothing when the lookup then fails: the cache answers from before the pull", async () => {
    const { system, held } = await heldSystem();
    const before = indexPartOf(await getMeasure(system));
    const lookup = held.holdNextLookup();
    const call = getMeasure(system);
    await lookup.reached;
    await pullASponsor(system);

    lookup.release(new Error("MADE UP: the connection broke"));
    const during = await call;

    expect(indexPartOf(during)).toEqual(before);
    expect(liveStatusOf(during)).toMatchObject({
      source: "cache",
      lookup_failed: true,
      as_of: "2025-04-10T10:00:00-07:00",
      history: { status: "unchanged" },
      floor_votes: { status: "unchanged" },
    });
  });

  it("names the voters of the live block as the Index named them before the pull", async () => {
    const { system, held } = await heldSystem();
    const unchanged = { floor_votes: { status: "unchanged" }, committee_votes: { status: "unchanged" } };

    const during = await getMeasureWhile(system, held, async () => {
      system.clock.set(pulledAgainAt);
      // MADE UP: the feed gives "Sen Bonham", who voted on SB 69, another first name.
      system.olis.amendRows("Legislators", (row) => row["LegislatorCode"] === "Sen Bonham", { FirstName: "Madeup" });
      await system.pullAgain();
    });

    // OLIS's rolls are the ones the Index holds, so the block says they are unchanged.
    expect(liveStatusOf(during)).toMatchObject({ source: "olis", ...unchanged });
    // The pull did rename the voter: the next call's Index part has the new name.
    expect(JSON.stringify(indexPartOf(await getMeasure(system))["floor_votes"])).toContain("Madeup Bonham");
  });
});
