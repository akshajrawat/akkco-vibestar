import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { readBrowserDocument } from "../../apps/core/tools/computer/browser-network";
import { browserTool } from "../../apps/core/tools/computer/browser";
import { assertScheduleEvidence } from "../../apps/core/tools/scheduling/evidence";

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));

beforeEach(() => {
  lookup.mockReset();
  request.mockReset();
});

it.each([
  ["127.0.0.1", 4],
  ["100.64.0.1", 4],
  ["169.254.0.1", 4],
  ["192.168.0.1", 4],
  ["::ffff:127.0.0.1", 6],
  ["fe80::1", 6],
  ["fc00::1", 6],
])(
  "rejects a DNS answer containing %s before any destination connection",
  async (address, family) => {
    lookup.mockResolvedValue([
      { address: "1.1.1.1", family: 4 },
      { address, family },
    ]);

    await expect(readBrowserDocument("https://site.example.org/", "")).rejects.toThrow(
      "public destinations",
    );

    expect(request).not.toHaveBeenCalled();
  },
);

it("pins the connection to the validated address while leaving the HTTPS name intact", async () => {
  lookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);

  request.mockImplementation((url, options, answer) => {
    const completeLookup = vi.fn();
    options.lookup("site.example.org", {}, completeLookup);
    expect(completeLookup).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    expect(url.hostname).toBe("site.example.org");
    return {
      once: vi.fn(),
      end: () =>
        answer(
          Object.assign(Readable.from([Buffer.from("Article")]), {
            statusCode: 200,
            rawHeaders: ["Content-Type", "text/plain"],
          }),
        ),
    };
  });

  await expect(readBrowserDocument("https://site.example.org/article", "")).resolves.toMatchObject({
    status: 200,
    body: Buffer.from("Article").toString("base64"),
  });

  expect(lookup).toHaveBeenCalledExactlyOnceWith("site.example.org", { all: true });
});

it("clears sign-in and link eligibility after a failed navigation", async () => {
  const command = vi
    .fn()
    .mockResolvedValueOnce(
      JSON.stringify({
        id: "abcd",
        url: "https://site.example.org/login",
        title: "",
        text: "",
        authentication_required: true,
        links: [],
      }),
    )
    .mockRejectedValueOnce(new Error("Navigation failed"));

  const browser = browserTool(command, ["https://site.example.org"]);
  const signal = new AbortController().signal;
  await browser.tool.run({ action: "open", url: "https://site.example.org/login" }, signal);

  await expect(
    browser.tool.run({ action: "open", url: "https://site.example.org/article" }, signal),
  ).rejects.toThrow("Navigation failed");

  expect(() => browser.takeover()).toThrow("Open the relevant sign-in page");
});

it("requires the exact saved target and query instead of another page from the same origin", () => {
  const target = "https://site.example.org/pulls?q=review-requested";
  const instructions = `Check the review queue.\nTarget URL: ${target}`;
  const files = new Set<string>();

  expect(() => assertScheduleEvidence(instructions, undefined, files)).toThrow(
    "Verify each saved target",
  );

  expect(() =>
    assertScheduleEvidence(
      instructions,
      new Set(["https://site.example.org/pulls?q=closed"]),
      files,
    ),
  ).toThrow("Verify each saved target");

  expect(() => assertScheduleEvidence(instructions, new Set([target]), files)).not.toThrow();
});

it("validates declared file evidence for summary-only work and normalizes a leading ./", () => {
  const instructions = "Summarize the budget.\nTarget file: ./budget.txt";

  expect(() => assertScheduleEvidence(instructions, undefined, new Set(), false)).toThrow(
    "Verify each saved target",
  );

  expect(() =>
    assertScheduleEvidence(instructions, undefined, new Set(["budget.txt"]), false),
  ).not.toThrow();
});
