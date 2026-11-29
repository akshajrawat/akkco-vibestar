import { z } from "zod";
import { AdeError } from "../../domain";
import { redact } from "../../execution/runtime/process";
import type { NativeTool } from "../transport";
import { browserUrl, namedSuffix, privateSuffix, publicHostname } from "./urls";

const input = z.strictObject({
  action: z.enum(["open", "inspect", "follow"]),
  url: z.string().max(3000).optional(),
  link: z.number().int().nonnegative().optional(),
});

const page = z.strictObject({
  id: z.string().regex(/^[a-f0-9]+$/i),
  url: z.string(),
  title: z.string(),
  text: z.string(),
  authentication_required: z.boolean(),
  links: z.array(z.strictObject({ label: z.string(), url: z.string() })),
});

const snapshotExpression = `(() => {
          const password = Boolean(document.querySelector('input[type=password], input[autocomplete=one-time-code], input[autocomplete=current-password]'));
          const hiddenCredential = Boolean(document.querySelector('input[autocomplete=username], input[autocomplete=new-password]'));
          if (password || hiddenCredential) { return { title: "", text: "", links: [], authentication_required: true }; }
          return {
            title: document.title.slice(0, 300),
            text: (document.body?.innerText ?? "").slice(0, 24000),
            authentication_required: false,
            links: [...document.querySelectorAll('a[href]')].slice(0, 150).map((a) =>
              ({ label: a.innerText.trim().slice(0, 160), url: a.href.slice(0, 3000) })),
          };
        })()`;

// Runs in the existing Chromium container. Arguments are data; all CDP operations are fixed.
export const browserScript = String.raw`
const [action, tab, address, ...allowed] = process.argv.slice(1);
const endpoint = "http://127.0.0.1:9222";
const publicUrl = (url) => url.protocol === "https:" && !url.username && !url.password &&
  !url.port && ${publicHostname}.test(url.hostname) && !${privateSuffix}.test(url.hostname) &&
  ${namedSuffix}.test(url.hostname.split(".").at(-1));
const permitted = (url) => publicUrl(url) && (allowed.length === 0 || allowed.includes(url.origin));
(async () => {
  let id = tab;
  let created = false;
  let tabs = await (await fetch(endpoint + "/json/list")).json();
  if (action === "close") {
    if (tabs.some((item) => item.id === id)) {
      await fetch(endpoint + "/json/close/" + id);
    }
    return;
  }
  if (!id || !tabs.some((item) => item.id === id)) {
    const target = await (await fetch(endpoint + "/json/new?about:blank", { method: "PUT" })).json();
    id = target.id;
    created = true;
    tabs = [target];
  }
  const target = tabs.find((item) => item.id === id);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let sequence = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const receive = (event) => {
      const message = JSON.parse(event.data);
      if (message.id === id) {
        socket.removeEventListener("message", receive);
        if (message.error) {
          reject(new Error("Browser command failed."));
        } else {
          resolve(message.result);
        }
      }
    };
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
  try {
    if (action === "open") {
      if (!permitted(new URL(address))) { throw new Error("Address is outside this execution's scope."); }
      await send("Page.bringToFront");
      const loaded = new Promise((resolve) => {
        const onLoad = (event) => {
          if (JSON.parse(event.data).method === "Page.loadEventFired") {
            socket.removeEventListener("message", onLoad);
            resolve();
          }
        };
        socket.addEventListener("message", onLoad);
      });
      await send("Page.enable");
      const navigation = await send("Page.navigate", { url: address });
      if (navigation.errorText) { throw new Error("Chromium could not open the address."); }
      await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 3500).unref())]);
    }

    const current = await send("Page.getFrameTree");
    const url = new URL(current.frameTree.frame.url);
    const scoped = permitted(url);
    const login = publicUrl(url) &&
      /(?:^|[.\/_-])(?:sign[_-]?in|log[_-]?in|oauth|sso)(?:[.\/_-]|$)/i.test(url.hostname + url.pathname);
    const display = url.origin + url.pathname;
    let data = { title: "", text: "", links: [], authentication_required: login };
    if (scoped && !login) {
      const world = await send("Page.createIsolatedWorld", { frameId: current.frameTree.frame.id });
      const snapshot = await send("Runtime.evaluate", {
        returnByValue: true,
        contextId: world.executionContextId,
        expression: ${JSON.stringify(snapshotExpression)},
      });
      data = snapshot.result.value ?? data;
    }
    console.log(JSON.stringify({ id, url: display, ...data }));
  } catch (error) {
    if (created) {
      await fetch(endpoint + "/json/close/" + id);
    }
    throw error;
  } finally {
    socket.close();
  }
})().catch(() => {
  process.stderr.write("Shared Computer could not complete the browser operation.");
  process.exitCode = 1;
});
`;

type BrowserCommand = (args: string[], signal: AbortSignal) => Promise<string>;

export const browserTool = (command: BrowserCommand, origins?: string[]) => {
  let tab = "";
  let hostname: string | undefined;
  let authenticationRequired = false;
  let handover = false;
  let running = false;
  let links: string[] = [];

  const tool: NativeTool = {
    name: "computer_browser",
    description:
      "Open a public HTTPS page in the persistent Shared Computer browser, inspect visible text and links, or follow a numbered link. A sign-in page is redacted and can be handed to the user with request_user_action.",
    input,
    run: async (raw, signal) => {
      if (running || handover) {
        throw new AdeError(
          "browser_busy",
          "The browser is handling another operation or user takeover.",
        );
      }

      const { action, url, link } = input.parse(raw);
      const address = action === "follow" ? links[link ?? -1] : url;
      const target = action === "inspect" ? undefined : browserUrl(address ?? "");
      if (target && origins && !origins.includes(target.origin)) {
        throw new AdeError(
          "browser_scope",
          "The address is outside this schedule's approved origins.",
        );
      }

      if (action === "inspect" && !tab) {
        throw new AdeError("browser_scope", "Open the target page first.");
      }

      running = true;
      try {
        const rawPage = await command(
          [target ? "open" : "inspect", tab, target?.href ?? "", ...(origins ?? [])],
          signal,
        );

        const result = page.parse(JSON.parse(rawPage));
        tab = result.id;
        const current = browserUrl(result.url);
        hostname = current.hostname;
        authenticationRequired = result.authentication_required;
        const allowed = !origins || origins.includes(current.origin);

        links =
          allowed && !result.authentication_required ? result.links.map(({ url }) => url) : [];

        return {
          url: result.authentication_required || !allowed ? current.origin : redact(result.url),
          title: allowed ? redact(result.title) : "",
          text: allowed ? redact(result.text) : "",
          links: allowed
            ? result.links.map(({ label }, index) => ({ index, label: redact(label) }))
            : [],
          authentication_required: result.authentication_required,
          outside_scope: !allowed,
        };
      } finally {
        running = false;
      }
    },
  };

  return {
    tool,
    takeover: () => {
      if (!hostname || !authenticationRequired || running || handover) {
        throw new AdeError(
          "browser_state",
          "Open the relevant sign-in page before requesting takeover.",
        );
      }

      handover = true;
      return hostname;
    },
    resume: () => {
      handover = false;
    },
    close: async (signal: AbortSignal) => {
      if (tab && !handover) {
        await command(["close", tab, ""], signal).catch(() => undefined);
      }
    },
  };
};
