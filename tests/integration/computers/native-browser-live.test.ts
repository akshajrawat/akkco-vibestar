import { execFile, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { browserScriptFor, browserTool } from "../../../apps/core/tools/computer/browser";

const execute = promisify(execFile);

const terminateChrome = (pid: number | undefined) => {
  if (!pid) {
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
};

it.runIf(process.env.VIBESTAR_REAL_BROWSER === "1")(
  "navigates real Chrome, redacts sign-in and verifies a browser cookie after takeover",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "vibestar-real-browser-"));
    try {
      const key = join(dir, "key");
      const cert = join(dir, "cert");

      await execute("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=browser-fixture.example",
        "-addext",
        "subjectAltName=DNS:browser-fixture.example,DNS:redirect-fixture.example,DNS:redirect-changed.example",
        "-keyout",
        key,
        "-out",
        cert,
      ]);

      const certificate = await readFile(cert);

      const fingerprint = createHash("sha256")
        .update(new X509Certificate(certificate).publicKey.export({ format: "der", type: "spki" }))
        .digest("base64");

      const received: { host: string | undefined; path: string | undefined }[] = [];
      let transactionVerified = false;
      let changedDestination = false;

      const server = createServer({ key: await readFile(key), cert: certificate }, (req, res) => {
        received.push({ host: req.headers.host, path: req.url });
        res.setHeader("Content-Type", "text/html; charset=utf-8");

        if (req.url === "/public-research") {
          res.end("Public research result");
        } else if (req.url === "/same-origin") {
          res.writeHead(302, { Location: "/details" }).end();
        } else if (req.url === "/cross-origin") {
          res.writeHead(302, { Location: "https://redirect-fixture.example/denied" }).end();
        } else if (req.url === "/begin-sign-in") {
          res
            .writeHead(302, {
              Location: changedDestination
                ? "https://redirect-changed.example/oauth/login"
                : "https://redirect-fixture.example/oauth/login",
              "Set-Cookie": "fixture_transaction=start; Secure; HttpOnly",
            })
            .end();
        } else if (req.url === "/oauth/login") {
          res.writeHead(302, { Location: "https://browser-fixture.example/finish-sign-in" }).end();
        } else if (req.url === "/finish-sign-in") {
          transactionVerified = req.headers.cookie?.includes("fixture_transaction=start") === true;
          res.end("Sign-in transaction finished");
        } else if (req.url === "/authenticate" && req.method === "POST") {
          res
            .writeHead(302, {
              "Set-Cookie": "fixture_login=yes; Secure; HttpOnly",
              Location: "/",
            })
            .end();
        } else if (req.headers.cookie?.includes("fixture_login=yes")) {
          res.end('<a href="/details">Open details</a><p>Verified demo account</p>');
        } else {
          res.end(
            `<form action="/authenticate" method="post" ${req.headers["user-agent"] ? 'id="interactive-sign-in"' : ""}><input type="password" value="fixture-secret"><button>Sign in</button></form>`,
          );
        }
      });

      try {
        server.listen({ host: "127.0.0.1", port: 0 });
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Fixture listener did not bind.");
        }

        const origin = "https://browser-fixture.example";
        const fixturePort = address.port;
        const fixtureCertificate = certificate.toString();

        const fixtureRequester =
          (
            fixtureGet: typeof import("node:https").get,
            fixturePort: number,
            fixtureCertificate: string,
          ) =>
          (url: string, cookie: string) => {
            const address = new URL(url);
            return new Promise((resolve, reject) => {
              fixtureGet(
                {
                  hostname: "127.0.0.1",
                  port: fixturePort,
                  servername: address.hostname,
                  path: address.pathname + address.search,
                  ca: fixtureCertificate,
                  headers: { host: address.host, cookie },
                  signal: AbortSignal.timeout(5000),
                },
                async (response) => {
                  try {
                    const chunks: Buffer[] = [];
                    for await (const chunk of response) {
                      chunks.push(chunk);
                    }

                    const headers = [];
                    for (let i = 0; i < response.rawHeaders.length; i += 2) {
                      headers.push({
                        name: response.rawHeaders[i],
                        value: response.rawHeaders[i + 1],
                      });
                    }

                    resolve({
                      status: response.statusCode,
                      headers,
                      body: Buffer.concat(chunks).toString("base64"),
                    });
                  } catch (error) {
                    reject(error);
                  }
                },
              ).once("error", reject);
            });
          };

        const chrome = spawn(
          "google-chrome",
          [
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            "--no-proxy-server",
            `--ignore-certificate-errors-spki-list=${fingerprint}`,
            "--disable-background-networking",
            "--remote-debugging-port=0",
            `--user-data-dir=${dir}`,
            `--host-resolver-rules=MAP browser-fixture.example 127.0.0.1:${address.port}, MAP redirect-fixture.example 127.0.0.1:${address.port}, MAP redirect-changed.example 127.0.0.1:${address.port}`,
            "about:blank",
          ],
          { stdio: "ignore", detached: true },
        );

        const exited = once(chrome, "close").catch(() => undefined);
        try {
          await once(chrome, "spawn");
          let port = "";

          await expect
            .poll(
              async () => {
                port =
                  (await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => "")).split(
                    "\n",
                  )[0] ?? "";

                return port;
              },
              { timeout: 10000 },
            )
            .toMatch(/^\d+$/);

          const endpoint = `http://127.0.0.1:${port}`;

          const script = browserScriptFor(
            `(${fixtureRequester.toString()})(require("node:https").get, ${fixturePort}, ${JSON.stringify(fixtureCertificate)})`,
            endpoint,
          );

          const command = async (args: string[], signal: AbortSignal) =>
            (
              await execute(process.execPath, ["-e", script, "--", "vibestar-browser", ...args], {
                signal,
              })
            ).stdout;

          const browser = browserTool(command, [origin]);
          let lease: ReturnType<typeof browser.takeover> | undefined;
          try {
            const signal = AbortSignal.timeout(15000);
            const first = await browser.tool.run({ action: "open", url: origin }, signal);
            expect(first).toMatchObject({ authentication_required: true, text: "", links: [] });
            expect(JSON.stringify(first)).not.toContain("fixture-secret");
            expect(browser.verified.size).toBe(0);
            lease = browser.takeover();
            expect(lease.hostname).toBe("browser-fixture.example");

            await expect(browser.tool.run({ action: "inspect" }, signal)).rejects.toThrow(
              "user takeover",
            );

            await lease.activate(signal);
            const list = await fetch(endpoint + "/json/list", { signal });
            const targets = (await list.json()) as { id: string; webSocketDebuggerUrl: string }[];
            const target = targets.find(({ id }) => id === lease!.tab);
            expect(target).toBeDefined();
            const socket = new WebSocket(target!.webSocketDebuggerUrl);
            try {
              await once(socket, "open", { signal });
              let id = 0;

              const evaluate = async (expression: string) => {
                const reply = once(socket, "message", { signal });

                socket.send(
                  JSON.stringify({
                    id: ++id,
                    method: "Runtime.evaluate",
                    params: { expression, returnByValue: true },
                  }),
                );

                const [message] = await reply;
                return JSON.parse(message.data).result?.result?.value;
              };

              await expect
                .poll(() =>
                  evaluate("Boolean(document.querySelector('#interactive-sign-in button'))"),
                )
                .toBe(true);

              const research = browserTool(command, [origin]);
              try {
                await expect(evaluate("document.visibilityState")).resolves.toBe("visible");

                await expect(
                  research.tool.run({ action: "open", url: origin + "/public-research" }, signal),
                ).resolves.toMatchObject({ text: "Public research result" });

                await expect(evaluate("document.visibilityState")).resolves.toBe("visible");
              } finally {
                await research.close(signal);
              }

              await expect(evaluate("document.visibilityState")).resolves.toBe("visible");
              await evaluate("document.querySelector('#interactive-sign-in button').click()");

              await expect
                .poll(() => evaluate("document.body?.innerText"))
                .toContain("Verified demo account");
            } finally {
              socket.close();
            }

            lease.resume();

            await expect(browser.tool.run({ action: "inspect" }, signal)).resolves.toMatchObject({
              url: origin + "/",
              authentication_required: false,
              text: expect.stringContaining("Verified demo account"),
            });

            await expect(
              browser.tool.run({ action: "follow", link: 0 }, signal),
            ).resolves.toMatchObject({
              url: origin + "/details",
              authentication_required: false,
            });

            expect(browser.verified.has(origin + "/details")).toBe(true);

            await expect(
              browser.tool.run({ action: "open", url: origin + "/same-origin" }, signal),
            ).resolves.toMatchObject({ url: origin + "/details" });

            await expect(
              browser.tool.run({ action: "open", url: origin + "/cross-origin" }, signal),
            ).rejects.toThrow("Shared Computer could not complete the browser operation");

            expect(received).toContainEqual({
              host: "browser-fixture.example",
              path: "/cross-origin",
            });

            expect(received.filter(({ host }) => host === "redirect-fixture.example")).toEqual([]);

            const userTabs = targets.filter(({ id }) => id !== lease!.tab);
            expect(userTabs).not.toHaveLength(0);
            const closed = await fetch(endpoint + "/json/close/" + lease.tab, { signal });
            expect(closed.ok).toBe(true);

            await expect
              .poll(async () => {
                const response = await fetch(endpoint + "/json/list", { signal });
                return (await response.json()).map(({ id }: { id: string }) => id);
              })
              .not.toContain(lease.tab);

            await expect(browser.tool.run({ action: "inspect" }, signal)).rejects.toThrow();
            await expect(lease.activate(signal)).rejects.toThrow();

            await expect(
              browser.tool.run({ action: "open", url: origin + "/details" }, signal),
            ).resolves.toMatchObject({ url: origin + "/details" });

            await browser.close(signal);
            const remaining = await fetch(endpoint + "/json/list", { signal });

            expect((await remaining.json()).map(({ id }: { id: string }) => id)).toEqual(
              expect.arrayContaining(userTabs.map(({ id }) => id)),
            );

            await expect(
              browser.tool.run({ action: "open", url: origin + "/begin-sign-in" }, signal),
            ).resolves.toMatchObject({ authentication_required: true, outside_scope: true });

            expect(received.some(({ path }) => path === "/oauth/login")).toBe(false);

            lease = browser.takeover();
            expect(lease.hostname).toBe("redirect-fixture.example");
            changedDestination = true;
            await expect(lease.activate(signal)).rejects.toThrow();
            expect(received.some(({ host }) => host === "redirect-changed.example")).toBe(false);
            expect(lease.signInOrigin()).toBeUndefined();
            changedDestination = false;
            await lease.activate(signal);
            await expect.poll(() => transactionVerified).toBe(true);
          } finally {
            await (lease ?? browser).close(AbortSignal.timeout(5000));
          }
        } finally {
          terminateChrome(chrome.pid);
          await exited;
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
