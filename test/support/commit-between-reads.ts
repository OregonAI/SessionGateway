// Commits to the database between two of the server's own reads (ticket #201), which no tool call, fake OLIS or clock
// can time. node:sqlite's `all` is wrapped so that, right after the server has read a Measure's history, a second
// connection commits a change to rows it reads later. It only arranges, like old-database.ts: every assertion goes
// through the MCP tools (test/CLAUDE.md, "Seam 1").
import { DatabaseSync, StatementSync } from "node:sqlite";
import { vi } from "vitest";

export type CommitBetweenReads = {
  /** The next time a Measure's history has been read, deletes SB 69's committee votes, once. */
  dropCommitteeVotesAfterTheHistoryRead(databasePath: string): void;
  /** Whether the change has been committed. */
  committed(): boolean;
  /** Puts node:sqlite back as it was. */
  restore(): void;
};

/**
 * Wraps node:sqlite's `all`. Call it before the system starts: the statements the reader had already prepared when the
 * wrapper went in did not go through it. get_measure reads the committee votes after the history.
 */
export function createCommitBetweenReads(): CommitBetweenReads {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the statement it was called on
  const all = StatementSync.prototype.all;
  let armed: string | undefined;
  let committed = false;
  const spy = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
    const rows = Reflect.apply<StatementSync, unknown[], ReturnType<typeof all>>(all, this, args);
    if (armed !== undefined && this.sourceSQL.includes("FROM history_action")) {
      const database = new DatabaseSync(armed, { timeout: 5000 });
      armed = undefined;
      try {
        database.exec("DELETE FROM committee_vote WHERE session_key = '2025R1' AND prefix = 'SB' AND number = 69");
        committed = true;
      } finally {
        database.close();
      }
    }
    return rows;
  });
  return {
    dropCommitteeVotesAfterTheHistoryRead: (databasePath) => {
      armed = databasePath;
    },
    committed: () => committed,
    restore: () => {
      spy.mockRestore();
    },
  };
}
