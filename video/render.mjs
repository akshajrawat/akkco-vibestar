// Renders the intro. `node video/render.mjs` makes the film, `--stills 1.2,3` only those frames.
// Needs ffmpeg and Chrome (set CHROME to override the executable).
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { build } from "esbuild";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const chrome = process.env.CHROME ?? "google-chrome";
const work = await mkdtemp(path.join(tmpdir(), "vibestar-intro-"));
const workers = 5;

const bundle = async (entry, outfile, options) => {
  await build({
    entryPoints: [path.join(here, "src", entry)],
    outfile: path.join(work, outfile),
    bundle: true,
    logLevel: "error",
    ...options,
  });
};

const openPage = async (index) => {
  const child = spawn(
    chrome,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${path.join(work, `chrome-${index}`)}`,
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--no-first-run",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  const exited = new Promise((resolve) => child.once("exit", resolve));

  const endpoint = await new Promise((resolve, reject) => {
    let log = "";
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`Chrome exited early: ${log}`)));

    child.stderr.on("data", (chunk) => {
      log += chunk;
      const match = log.match(/DevTools listening on (ws:\S+)/);
      if (match) {
        resolve(match[1]);
      }
    });
  });

  const pages = await (await fetch(`http://${new URL(endpoint).host}/json`)).json();
  const socket = new WebSocket(pages.find(({ type }) => type === "page").webSocketDebuggerUrl);

  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

  const pending = new Map();
  const loaded = Promise.withResolvers();
  let id = 0;

  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Page.loadEventFired") {
      loaded.resolve();
    }

    const call = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      call?.reject(new Error(message.error.message));
    } else {
      call?.resolve(message.result);
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");

  await send("Emulation.setDeviceMetricsOverride", {
    width: 1920,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await send("Page.navigate", { url: pathToFileURL(path.join(work, "index.html")).href });
  await loaded.promise;

  return {
    capture: async (time, file) => {
      const { exceptionDetails } = await send("Runtime.evaluate", {
        expression: `renderAt(${time})`,
        awaitPromise: true,
      });

      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      }

      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(file, Buffer.from(data, "base64"));
    },
    close: async () => {
      socket.close();
      child.kill();
      await exited;
    },
  };
};

const captureAll = async (jobs) => {
  const queue = [...jobs];

  await Promise.all(
    Array.from({ length: Math.min(workers, jobs.length) }, async (_, index) => {
      const page = await openPage(index);
      try {
        for (let job = queue.shift(); job; job = queue.shift()) {
          await page.capture(job.time, job.file);
        }
      } finally {
        await page.close();
      }
    }),
  );
};

try {
  await Promise.all([
    bundle("page.tsx", "page.js", {
      jsx: "automatic",
      loader: { ".woff2": "dataurl" },
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    bundle("score.ts", "score.mjs", { platform: "node", format: "esm" }),
    bundle("timeline.ts", "timeline.mjs", { platform: "node", format: "esm" }),
    writeFile(
      path.join(work, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="page.css"><body><script src="page.js"></script>',
    ),
  ]);

  const load = (file) => import(pathToFileURL(path.join(work, file)).href);
  const { duration, fps } = await load("timeline.mjs");
  const stills = process.argv.indexOf("--stills");

  if (stills > 0) {
    const folder = path.resolve(process.argv[stills + 2] ?? "stills");
    await mkdir(folder, { recursive: true });

    await captureAll(
      process.argv[stills + 1].split(",").map((time) => ({
        time: Number(time),
        file: path.join(folder, `${time}.png`),
      })),
    );
  } else {
    const { renderScore } = await load("score.mjs");
    const audio = path.join(here, "vibestar-intro.wav");
    await writeFile(audio, renderScore());

    await captureAll(
      Array.from({ length: duration * fps }, (_, frame) => ({
        time: frame / fps,
        file: path.join(work, `${String(frame).padStart(4, "0")}.png`),
      })),
    );

    // Fine grain keeps the near-black gradients from banding.
    await run("ffmpeg", [
      ...["-y", "-v", "error", "-framerate", String(fps), "-i", path.join(work, "%04d.png")],
      ...["-i", audio],
      ...["-vf", "noise=c0s=5:c0f=t+u:all_seed=7,scale=out_color_matrix=bt709,format=yuv420p"],
      ...["-af", "volume=1dB,alimiter=limit=0.8:level=false", "-ar", "48000"],
      ...["-c:v", "libx264", "-preset", "slow", "-crf", "16"],
      ...["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"],
      ...["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", "-t", String(duration)],
      path.join(here, "vibestar-intro.mp4"),
    ]);
  }
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 5 });
}
