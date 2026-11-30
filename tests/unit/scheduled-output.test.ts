import { expect, it } from "vitest";
import { scheduledChanges } from "../../apps/core/vibers/scheduled-output";

it("keeps omitted facts across the per-run limit and reports their next verified change", () => {
  const initial = scheduledChanges(
    {
      outcome: "observed",
      summary: "",
      observations: Array.from({ length: 250 }, (_, index) => ({
        key: `fact-${index}`,
        value: "initial",
        notice: "First run stays silent.",
      })),
    },
    null,
  );

  expect(initial.message).toBeUndefined();

  const next = scheduledChanges(
    {
      outcome: "observed",
      summary: "",
      observations: [
        { key: "new-fact", value: "initial", notice: "New key" },
        { key: "fact-249", value: null, notice: "Unavailable" },
      ],
    },
    initial.cursor,
  );

  expect(next.message).toBeUndefined();
  expect(JSON.parse(next.cursor)).toHaveLength(251);

  const changed = scheduledChanges(
    {
      outcome: "observed",
      summary: "",
      observations: [
        { key: "fact-248", value: "changed", notice: "Omitted fact changed." },
        { key: "fact-249", value: "changed", notice: "Previously unavailable fact changed." },
      ],
    },
    next.cursor,
  );

  expect(changed.message).toBe("Omitted fact changed.\n\nPreviously unavailable fact changed.");
});
