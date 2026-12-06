import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { readBrowserDocument } from "../../../apps/core/tools/computer/browser-network";
import { browserTool } from "../../../apps/core/tools/computer/browser";
import { assertScheduleEvidence } from "../../../apps/core/tools/scheduling/evidence";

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
  ["64:ff9b::7f00:1", 6],
  ["64:ff9b::808:808", 6],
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

it("pins HTTPS to public IPv4 when DNS returns its translated IPv6 counterpart", async () => {
  lookup.mockResolvedValue([
    { address: "64:ff9b::101:101", family: 6 },
    { address: "1.1.1.1", family: 4 },
  ]);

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
  const article = "https://site.example.org/article";
  const linked = "https://site.example.org/details";
  const login = "https://site.example.org/login";

  const snapshot = (
    url: string,
    authentication_required: boolean,
    links: { label: string; url: string }[],
  ) => JSON.stringify({ id: "abcd", url, title: "", text: "", authentication_required, links });

  const command = vi
    .fn()
    .mockResolvedValueOnce(snapshot(article, false, [{ label: "Details", url: linked }]))
    .mockRejectedValueOnce(new Error("Navigation failed"))
    .mockResolvedValueOnce(snapshot(login, true, []))
    .mockRejectedValueOnce(new Error("Navigation failed"));

  const browser = browserTool(command, ["https://site.example.org"]);
  const signal = new AbortController().signal;

  await expect(browser.tool.run({ action: "open", url: article }, signal)).resolves.toMatchObject({
    links: [{ index: 0, label: "Details" }],
  });

  await expect(browser.tool.run({ action: "open", url: article }, signal)).rejects.toThrow(
    "Navigation failed",
  );

  await expect(browser.tool.run({ action: "follow", link: 0 }, signal)).rejects.toThrow();
  expect(command).toHaveBeenCalledTimes(2);

  await browser.tool.run({ action: "open", url: login }, signal);

  await expect(browser.tool.run({ action: "open", url: article }, signal)).rejects.toThrow(
    "Navigation failed",
  );

  expect(() => browser.takeover()).toThrow("Open the relevant sign-in page");
});

it("tries a second validated address within the same deadline and with the same TLS name", async () => {
  lookup.mockResolvedValue([
    { address: "1.1.1.1", family: 4 },
    { address: "64:ff9b::101:101", family: 6 },
    { address: "2606:4700::1111", family: 6 },
  ]);

  const timings: AbortSignal[] = [];
  const attempted: string[] = [];

  request.mockImplementation((url, options, answer) => {
    expect(url.hostname).toBe("site.example.org");
    expect(options.rejectUnauthorized).toBeUndefined();
    timings.push(options.signal);

    options.lookup("site.example.org", {}, (_error: unknown, address: string) =>
      attempted.push(address),
    );

    const outgoing = new EventEmitter();
    return Object.assign(outgoing, {
      end: () => {
        if (options.family === 4) {
          outgoing.emit("error", Object.assign(new Error("Unavailable"), { code: "ECONNREFUSED" }));
        } else {
          answer(Object.assign(Readable.from([]), { statusCode: 200, rawHeaders: [] }));
        }
      },
    });
  });

  await expect(readBrowserDocument("https://site.example.org/", "")).resolves.toMatchObject({
    status: 200,
  });

  expect(attempted).toEqual(["1.1.1.1", "2606:4700::1111"]);
  expect(timings[0]).toBe(timings[1]);
  expect(lookup).toHaveBeenCalledOnce();
});

it("restarts takeover at the initiating page and rejects an unverified sign-in after resume", async () => {
  const initiating = "https://site.example.org/start";
  const destination = "https://identity.example.org/login";

  const command = vi.fn().mockResolvedValue(
    JSON.stringify({
      id: "abcd",
      url: destination,
      handoff_url: destination,
      initiating_url: initiating,
      title: "",
      text: "",
      authentication_required: true,
      verified: false,
      links: [],
    }),
  );

  const browser = browserTool(command, ["https://site.example.org"]);
  const signal = new AbortController().signal;

  await browser.tool.run({ action: "open", url: initiating }, signal);
  const lease = browser.takeover();

  expect(lease).toMatchObject({
    hostname: "identity.example.org",
    initiatingHostname: "site.example.org",
  });

  await expect(
    lease.activate(signal, () => {
      throw new Error("Approval changed during activation.");
    }),
  ).rejects.toThrow("Approval changed during activation.");

  expect(lease.signInOrigin()).toBeUndefined();

  await lease.activate(signal);

  expect(command).toHaveBeenLastCalledWith(
    ["activate", "abcd", initiating, "https://identity.example.org"],
    signal,
  );

  lease.resume();

  await expect(browser.tool.run({ action: "open", url: initiating }, signal)).rejects.toThrow(
    "tab-local storage",
  );

  expect(() => browser.takeover()).toThrow("Open the relevant sign-in page");
});

it("keeps new opens away from a tab that is closing", async () => {
  const url = "https://site.example.org/article";
  let completeClose!: () => void;

  const command = vi.fn(async ([action]: string[]) =>
    action === "close"
      ? new Promise<string>((resolve) => {
          completeClose = () => resolve("");
        })
      : JSON.stringify({
          id: "abcd",
          url,
          title: "",
          text: "Article",
          authentication_required: false,
          links: [],
        }),
  );

  const browser = browserTool(command);
  const signal = new AbortController().signal;
  await browser.tool.run({ action: "open", url }, signal);
  const closing = browser.close(signal);

  await expect(browser.tool.run({ action: "open", url }, signal)).rejects.toMatchObject({
    kind: "browser_busy",
  });

  completeClose();
  await closing;
  await browser.tool.run({ action: "open", url }, signal);
  expect(command).toHaveBeenLastCalledWith(["open", "", url], signal);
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
