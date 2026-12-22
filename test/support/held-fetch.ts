// A `fetch` for the server that a test can hold (ticket #201): what get_measure's live lookup sends waits until the
// test lets it go, so the test can do something, such as run a pull, while the call waits for OLIS.

export type HeldFetch = {
  fetch: typeof fetch;
  /**
   * From now on lookups wait. `reached` resolves when its first request is made; `release` lets it and its
   * other requests go on to the fake OLIS, or, given an error, fails them all with it. Every lookup made before
   * `release` or `stopHolding` waits too; one made after either is not held.
   */
  holdNextLookup(): { reached: Promise<undefined>; release: (failure?: Error) => void };
  /** Lets the lookups made from now on go straight to the fake OLIS, while what is already waiting still waits. */
  stopHolding(): void;
};

export function createHeldFetch(): HeldFetch {
  let gate: { open: Promise<Error | undefined>; arrived: () => void } | undefined;
  return {
    fetch: async (input, init) => {
      const held = gate;
      if (held !== undefined) {
        held.arrived();
        const failure = await held.open;
        if (failure !== undefined) throw failure;
      }
      return fetch(input, init);
    },
    stopHolding() {
      gate = undefined;
    },
    holdNextLookup() {
      const reached = Promise.withResolvers<undefined>();
      const open = Promise.withResolvers<Error | undefined>();
      gate = {
        open: open.promise,
        arrived: () => {
          reached.resolve(undefined);
        },
      };
      return {
        reached: reached.promise,
        release: (failure) => {
          gate = undefined;
          open.resolve(failure);
        },
      };
    },
  };
}
