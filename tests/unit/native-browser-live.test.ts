import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { browserScript, browserTool } from "../../apps/core/tools/computer/browser";

const execute = promisify(execFile);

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
        "-keyout",
        key,
        "-out",
        cert,
      ]);

      const server = createServer(
        { key: await readFile(key), cert: await readFile(cert) },
        (req, res) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");

          if (req.url === "/authenticate") {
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
              '<form action="/authenticate"><input type="password" value="fixture-secret"><button>Sign in</button></form>',
            );
          }
        },
      );

      server.listen({ host: "127.0.0.1", port: 0 });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Fixture listener did not bind.");
      }

      const origin = "https://browser-fixture.example";

      const chrome = spawn(
        "google-chrome",
        [
          "--headless",
          "--disable-gpu",
          "--no-first-run",
          "--no-proxy-server",
          "--ignore-certificate-errors",
          "--disable-background-networking",
          "--remote-debugging-port=0",
          `--user-data-dir=${dir}`,
          `--host-resolver-rules=MAP browser-fixture.example 127.0.0.1:${address.port}`,
          "about:blank",
        ],
        { stdio: "ignore" },
      );

      const exited = once(chrome, "exit");
      try {
        let port = "";

        await expect
          .poll(
            async () => {
              port = (
                await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => "")
              ).split("\n")[0];

              return port;
            },
            { timeout: 10000 },
          )
          .toMatch(/^\d+$/);

        const script = browserScript.replace(":9222", `:${port}`);

        const command = async (args: string[], signal: AbortSignal) =>
          (await execute(process.execPath, ["-e", script, "--", ...args], { signal })).stdout;

        const browser = browserTool(command, [origin]);
        const signal = AbortSignal.timeout(15000);
        const first = await browser.tool.run({ action: "open", url: origin }, signal);
        expect(first).toMatchObject({ authentication_required: true, text: "", links: [] });
        expect(JSON.stringify(first)).not.toContain("fixture-secret");
        expect(browser.takeover()).toBe("browser-fixture.example");

        await expect(browser.tool.run({ action: "inspect" }, signal)).rejects.toThrow(
          "user takeover",
        );

        // Drive the fixture sign-in separately from the tool, as the desktop user would.
        const fixturePage = await command(["open", "", origin + "/authenticate", origin], signal);
        await command(["close", JSON.parse(fixturePage).id, ""], signal);
        browser.resume();

        await expect(
          browser.tool.run({ action: "open", url: origin }, signal),
        ).resolves.toMatchObject({
          authentication_required: false,
          text: expect.stringContaining("Verified demo account"),
        });

        await browser.close(signal);
      } finally {
        chrome.kill("SIGTERM");
        await exited;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
