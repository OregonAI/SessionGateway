// Seam 4 (test/CLAUDE.md): `inOneSnapshot`, the reader's way to take several reads from one state of the Index (ticket
// #201; ADR-0049). The writer commits on its own connection while the reader's reads are under way, which is what a Pull
// does beside a serving server. Each case has a database of its own, with MADE-UP values (made-up-index.ts).
import { afterEach, describe, expect, it } from "vitest";
import { asOf, openMadeUpIndex, pullOf, session, type MadeUpIndex } from "./made-up-index.ts";

let index: MadeUpIndex;
afterEach(() => {
  index.close();
});

/** An index whose As of is the first made-up pull's. */
function pulledOnce(): MadeUpIndex {
  const made = openMadeUpIndex();
  made.writer.recordFullPull(session, asOf(1), pullOf());
  return made;
}

describe("reads taken in one snapshot", () => {
  it("do not see a Pull that commits between two of them", () => {
    index = pulledOnce();

    const read = index.reader.inOneSnapshot(() => {
      const before = index.reader.asOf(session);
      index.writer.recordFullPull(session, asOf(2), pullOf());
      return [before, index.reader.asOf(session)];
    });

    expect(read).toEqual(["2099-01-01T02:10:00-08:00", "2099-01-01T02:10:00-08:00"]);
    expect(index.reader.asOf(session)).toBe("2099-01-02T02:10:00-08:00");
  });

  it("refuses a read that is asynchronous, which would hold the transaction open across an await", () => {
    index = pulledOnce();

    expect(() => index.reader.inOneSnapshot(async () => Promise.resolve(index.reader.asOf(session)))).toThrow(
      "inOneSnapshot takes a synchronous read",
    );

    // No transaction is left open: the next read sees what has committed since.
    index.writer.recordFullPull(session, asOf(2), pullOf());
    expect(index.reader.asOf(session)).toBe("2099-01-02T02:10:00-08:00");
  });

  it("leaves no transaction open when the read throws", () => {
    index = pulledOnce();

    expect(() =>
      index.reader.inOneSnapshot(() => {
        index.reader.asOf(session);
        throw new Error("MADE UP: the read failed");
      }),
    ).toThrow("MADE UP: the read failed");

    index.writer.recordFullPull(session, asOf(2), pullOf());
    expect(index.reader.asOf(session)).toBe("2099-01-02T02:10:00-08:00");
    expect(index.reader.inOneSnapshot(() => index.reader.asOf(session))).toBe("2099-01-02T02:10:00-08:00");
  });

  it("stay in the outer snapshot after a read inside it is over", () => {
    index = pulledOnce();

    const after = index.reader.inOneSnapshot(() => {
      index.reader.inOneSnapshot(() => index.reader.asOf(session));
      index.writer.recordFullPull(session, asOf(2), pullOf());
      return index.reader.asOf(session);
    });

    expect(after).toBe("2099-01-01T02:10:00-08:00");
  });
});
