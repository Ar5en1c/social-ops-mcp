import { beforeEach, vi } from "vitest";

// The suite is fully offline. Any code path that reaches the real network fails loudly.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      throw new Error(`Real network call blocked in tests: ${String(input)}`);
    }),
  );
});
