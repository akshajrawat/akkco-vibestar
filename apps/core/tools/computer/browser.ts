import { z } from "zod";
import { AdeError } from "../../domain";
import { redact } from "../../execution/runtime/process";
import type { NativeTool } from "../transport";
import { readBrowserDocument } from "./browser-network";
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
  verified: z.boolean().optional(),
  script_only: z.boolean().optional(),
  handoff_url: z.string().optional(),
  initiating_url: z.string().optional(),
  links: z.array(z.strictObject({ label: z.string(), url: z.string() })),
});

const snapshotExpression = `(() => {
          const password = Boolean(document.querySelector('input[type=password], input[autocomplete=one-time-code], input[autocomplete=current-password]'));
          const hiddenCredential = Boolean(document.querySelector('input[autocomplete=username], input[autocomplete=new-password]'));
          if (password || hiddenCredential) { return { title: "", text: "", links: [], authentication_required: true }; }
          const text = (document.body?.innerText ?? "").slice(0, 24000);
          const scriptOnly = !text.trim() || /^(?:loading[\\s.…]*|(?:please )?enable javascript.*)$/i.test(text.trim());
          return {
            title: document.title.slice(0, 300),
            text,
            script_only: scriptOnly && Boolean(document.querySelector("script, noscript")),
            authentication_required: false,
            links: [...document.querySelectorAll('a[href]')].slice(0, 150).map((a) =>
              ({ label: a.innerText.trim().slice(0, 160), url: a.href.slice(0, 3000) })),
          };
        })()`;

// Runs in the existing Chromium container. Arguments are data; all CDP operations are fixed.
export const browserScriptFor = (
  readDocumentSource = readBrowserDocument.toString(),
  endpoint = "http://127.0.0.1:9222",
) => String.raw`
const [action, tab, address, ...allowed] = process.argv.slice(2);
const readDocument = (${readDocumentSource});
const endpoint = ${JSON.stringify(endpoint)};
const publicUrl = (url) => url.protocol === "https:" && !url.username && !url.password &&
  !url.port && ${publicHostname}.test(url.hostname) && !${privateSuffix}.test(url.hostname) &&
  ${namedSuffix}.test(url.hostname.split(".").at(-1));
const permitted = (url) => publicUrl(url) && allowed.includes(url.origin);
const isLogin = (url) => /(?:^|[.\/_-])(?:sign[_-]?in|log[_-]?in|oauth2?|sso)(?:[.\/_-]|$)/i.test(url.hostname + url.pathname);
const connect = async (address) => {
  const socket = new WebSocket(address);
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
  return { socket, send };
};
const findTab = async (id) => {
  const tabs = await (await fetch(endpoint + "/json/list")).json();
  return tabs.find((item) => item.id === id);
};
(async () => {
  let id = tab;
  let created = false;
  let connection;
  let target = id ? await findTab(id) : undefined;
  if (action === "close") {
    if (target) {
      const closed = await fetch(endpoint + "/json/close/" + id);
      if (!closed.ok && closed.status !== 404) { throw new Error("Could not close the browser tab."); }
    }
    return;
  }
  try {
    if (!target) {
      if (action !== "open") { throw new Error("Open the target page first."); }
      const version = await (await fetch(endpoint + "/json/version")).json();
      const browser = await connect(version.webSocketDebuggerUrl);
      try {
        const result = await browser.send("Target.createTarget", { url: "about:blank", background: true });
        id = result.targetId;
        created = true;
      } finally {
        browser.socket.close();
      }
      target = await findTab(id);
      if (!target) { throw new Error("The browser tab is no longer available."); }
    }
    connection = await connect(target.webSocketDebuggerUrl);
    const { socket, send } = connection;

    if (action === "activate") {
      const initiating = new URL(address);
      const expected = new URL(allowed[0]);
      if (!publicUrl(initiating) || !publicUrl(expected)) { throw new Error("Invalid sign-in address."); }
      const approved = (url) => url && publicUrl(url) &&
        (url.origin === initiating.origin || url.origin === expected.origin);
      const parse = (value) => URL.canParse(value) ? new URL(value) : undefined;
      await send("Page.enable");
      await send("Network.enable");
      await send("Network.setBypassServiceWorker", { bypass: true });
      await send("Network.setCacheDisabled", { cacheDisabled: true });
      const { frameTree } = await send("Page.getFrameTree");
      let refused = false;
      let visitedExpected = false;
      socket.addEventListener("message", ({ data }) => {
        const event = JSON.parse(data);
        if (event.method !== "Fetch.requestPaused") { return; }
        const { requestId, request, frameId } = event.params;
        if (frameId === frameTree.frame.id) {
          const url = parse(request.url);
          if (!approved(url)) {
            refused = true;
            void send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
            return;
          }
          visitedExpected ||= url.origin === expected.origin;
        }
        void send("Fetch.continueRequest", { requestId }).catch(() => {});
      });
      await send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
      const navigation = await send("Page.navigate", { url: initiating.href });
      const current = await send("Page.getFrameTree");
      if (refused || !visitedExpected || navigation.errorText || !approved(parse(current.frameTree.frame.url))) {
        throw new Error("The sign-in destination changed. Request sign-in again.");
      }
      await send("Page.bringToFront");
      return;
    }

    await send("Page.enable");
    await send("Network.enable");
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    const before = await send("Page.getFrameTree");
    const frameId = before.frameTree.frame.id;
    const targetUrl = new URL(action === "inspect" ? before.frameTree.frame.url : address);
    if (!allowed.length) { allowed.push(targetUrl.origin); }
    if (!permitted(targetUrl)) { throw new Error("Address is outside this execution's scope."); }
    targetUrl.hash = "";

    let document;
    let handoff;
    let failure;
    let hops = 0;
    let loaded;
    const ready = new Promise((resolve) => { loaded = resolve; });
    socket.addEventListener("message", ({ data }) => {
      const event = JSON.parse(data);
      if (event.method === "Page.loadEventFired") { loaded(); }
      if (event.method !== "Fetch.requestPaused") { return; }
      const { requestId, request, frameId: requestedFrame, resourceType } = event.params;
      const refuse = () => send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      void (async () => {
        if (requestedFrame !== frameId || resourceType !== "Document" || request.method !== "GET") {
          await refuse();
          return;
        }
        const url = new URL(request.url);
        url.hash = "";
        if (!permitted(url)) {
          if (publicUrl(url) && isLogin(url)) { handoff = url.href; }
          await refuse();
          return;
        }
        if (++hops > 10) { await refuse(); return; }
        const { cookies } = await send("Network.getCookies", { urls: [url.href] });
        const cookie = cookies
          .filter(({ partitionKey }) => !partitionKey)
          .map(({ name, value }) => name + "=" + value)
          .join("; ");
        document = await readDocument(url.href, cookie);
        document.url = url.href;
        const location = document.headers.find(({ name }) => name.toLowerCase() === "location");
        if ([301, 302, 303, 307, 308].includes(document.status) && location) {
          const next = new URL(location.value, url);
          if (!permitted(next)) {
            if (publicUrl(next) && isLogin(next)) { handoff = next.href; }
            await refuse();
            return;
          }
        }
        // The user opens the interactive version of this document explicitly during handoff.
        document.headers.push({
          name: "Content-Security-Policy",
          value: "sandbox; default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
        });
        await send("Fetch.fulfillRequest", {
          requestId,
          responseCode: document.status,
          responseHeaders: document.headers,
          body: document.body,
        });
      })().catch(async (error) => {
        failure = error;
        await refuse().catch(() => {});
      });
    });
    await send("Fetch.enable");
    const navigation = await send("Page.navigate", { url: targetUrl.href });
    if (handoff) {
      console.log(JSON.stringify({ id, url: handoff, handoff_url: handoff, initiating_url: targetUrl.href, title: "", text: "", links: [], authentication_required: true, verified: false }));
      return;
    }
    if (failure || navigation.errorText || !document) { throw new Error("Chromium could not open the address."); }
    await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
    const current = await send("Page.getFrameTree");
    const url = new URL(current.frameTree.frame.url);
    url.hash = "";
    if (!permitted(url) || url.href !== document.url) { throw new Error("The browser document changed."); }
    const login = document.status === 401 || isLogin(url);
    const verified = document.status >= 200 && document.status < 300;
    let data = { title: "", text: "", links: [], authentication_required: login };
    if (verified && !login) {
      const world = await send("Page.createIsolatedWorld", { frameId });
      const snapshot = await send("Runtime.evaluate", {
        returnByValue: true,
        contextId: world.executionContextId,
        expression: ${JSON.stringify(snapshotExpression)},
      });
      if (!snapshot.result.value || snapshot.exceptionDetails) { throw new Error("Could not read the browser document."); }
      data = snapshot.result.value;
    }
    console.log(JSON.stringify({ id, url: url.href, ...data, verified: verified && !data.authentication_required }));
  } catch (error) {
    if (created) {
      await fetch(endpoint + "/json/close/" + id);
    }
    throw error;
  } finally {
    connection?.socket.close();
  }
})().catch(() => {
  process.stderr.write("Shared Computer could not complete the browser operation.");
  process.exitCode = 1;
});
`;

export const browserScript = browserScriptFor();

type BrowserCommand = (args: string[], signal: AbortSignal) => Promise<string>;

export interface BrowserLease {
  tab: string;
  hostname: string;
  initiatingHostname: string;
  signInOrigin: () => string | undefined;
  activate: (signal: AbortSignal, assertCurrent?: () => void) => Promise<void>;
  resume: () => void;
  close: (signal: AbortSignal) => Promise<void>;
}

export const browserTool = (
  command: BrowserCommand,
  origins?: string[],
  retained?: { tab: string; signInOrigin?: string },
) => {
  let tab = retained?.tab ?? "";
  let signIn: { destination: URL; initiatingPage: URL } | undefined;
  let resumedOrigin = retained?.signInOrigin;
  let unsupportedSignIn: AdeError | undefined;
  let handover = false;
  let running = false;
  let closing: Promise<void> | undefined;
  let links: string[] = [];
  const verified = new Set<string>();

  const close = async (signal: AbortSignal) => {
    if (tab && !handover) {
      closing ??= command(["close", tab, ""], signal)
        .then(() => {
          tab = "";
        })
        .finally(() => {
          closing = undefined;
        });

      await closing;
    }
  };

  const tool: NativeTool = {
    name: "computer_browser",
    description:
      "Open a public HTTPS page in the persistent Shared Computer browser, inspect visible text and links, or follow a numbered link. A sign-in page is redacted and can be handed to the user with request_user_action.",
    input,
    run: async (raw, signal) => {
      if (running || handover || closing) {
        throw new AdeError(
          "browser_busy",
          "The browser is handling another operation or user takeover.",
        );
      }

      const { action, url, link } = input.parse(raw);
      const address = action === "follow" ? links[link ?? -1] : url;
      signIn = undefined;
      links = [];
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
          [action, tab, target?.href ?? "", ...(origins ?? [])],
          signal,
        );

        const result = page.parse(JSON.parse(rawPage));
        tab = result.id;
        const current = browserUrl(result.url);
        const allowed = !origins || origins.includes(current.origin);

        const initiatingPage =
          target ?? (result.initiating_url ? browserUrl(result.initiating_url) : current);

        if (
          result.script_only ||
          (initiatingPage.origin === resumedOrigin &&
            (result.authentication_required || !result.verified || !result.text.trim()))
        ) {
          unsupportedSignIn = new AdeError(
            "browser_sign_in_unsupported",
            "Shared Computer could not verify sign-in using a server-rendered page. Browser tools cannot verify sign-in that requires page scripts or tab-local storage.",
          );

          throw unsupportedSignIn;
        }

        if (result.authentication_required && (allowed || result.handoff_url)) {
          const destination = result.handoff_url ? browserUrl(result.handoff_url) : current;
          if (!origins || origins.includes(initiatingPage.origin)) {
            signIn = { destination, initiatingPage };
          }
        }

        if (allowed && result.verified && !result.authentication_required) {
          if (initiatingPage.origin === resumedOrigin) {
            resumedOrigin = undefined;
          }

          verified.add(current.href);
        }

        links =
          allowed && !result.authentication_required ? result.links.map(({ url }) => url) : [];

        return {
          url:
            result.authentication_required || !allowed
              ? current.origin
              : redact(current.origin + current.pathname),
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
    verified,
    signInFailure: () => unsupportedSignIn,
    takeover: (): BrowserLease => {
      if (!signIn || !tab || running || handover || closing) {
        throw new AdeError(
          "browser_state",
          "Open the relevant sign-in page before requesting takeover.",
        );
      }

      handover = true;
      const { destination, initiatingPage } = signIn;
      let activated = false;
      return {
        tab,
        hostname: destination.hostname,
        initiatingHostname: initiatingPage.hostname,
        signInOrigin: () => (activated ? initiatingPage.origin : undefined),
        activate: async (signal, assertCurrent) => {
          await command(["activate", tab, initiatingPage.href, destination.origin], signal);
          signal.throwIfAborted();
          assertCurrent?.();
          activated = true;
        },
        resume: () => {
          handover = false;
          if (activated) {
            resumedOrigin = initiatingPage.origin;
          }
        },
        close: async (signal) => {
          handover = false;
          await close(signal);
        },
      };
    },
    close,
  };
};
