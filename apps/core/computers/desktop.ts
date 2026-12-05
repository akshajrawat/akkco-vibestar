import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Duplex, type Readable, type Writable } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { AdeError } from "../domain";
import { cleanEnvironment } from "../execution/runtime/process";
import type { DesktopSession } from "./contracts";
import type { ComputerDocker } from "./docker";
import { vncPasswordFile, websockifyPort } from "./image";
import { guestExec } from "./services";

type Target = { socket: string; id: string; startedAt: string; bootToken: string };

interface Session extends DesktopSession {
  key: string;
  token: string;
  target: Target;
  server: WebSocketServer;
  client?: WebSocket;
  upstream?: WebSocket;
  process?: ChildProcessByStdio<Writable, Readable, null>;
  timer?: ReturnType<typeof setTimeout>;
}

const idleConnectionMs = 20000;
const reconnectGraceMs = 15000;
const streamStartupMs = 10000;
const passwordPattern = /^[A-Za-z0-9]{16,32}$/;
const maxMessageBytes = 2 * 1024 * 1024;
const maxBufferedBytes = 4 * 1024 * 1024;

export class ComputerDesktop {
  private session?: Session;

  private acquiringKey?: string;

  private generation = 0;

  private closing?: Promise<void>;

  constructor(
    private readonly docker: ComputerDocker,
    private readonly running: () => Promise<Target>,
  ) {}

  connect = async (key: string): Promise<DesktopSession> => {
    if (this.acquiringKey !== undefined || this.closing) {
      throw new AdeError("desktop_busy", "Wait for the Shared Computer desktop connection.");
    }

    if (this.session && this.session.key !== key) {
      throw new AdeError("desktop_busy", "Another window is controlling Shared Computer.");
    }

    this.acquiringKey = key;
    const generation = this.generation;

    const assertCurrent = () => {
      if (generation !== this.generation) {
        throw new AdeError("desktop_disconnected", "Reconnect to the Shared Computer desktop.");
      }
    };

    try {
      // Revalidate the boot before handing a reconnect the previous password.
      const target = await this.running();
      assertCurrent();

      const current = this.session;
      if (current) {
        if (
          current.target.id === target.id &&
          current.target.startedAt === target.startedAt &&
          current.target.bootToken === target.bootToken
        ) {
          return { url: current.url, password: current.password };
        }

        await this.drop(current);
        assertCurrent();
      }

      const created = await this.create(key, target, assertCurrent);
      try {
        assertCurrent();
      } catch (error) {
        await this.closeSession(created).catch(() => undefined);
        throw error;
      }

      this.session = created;
      return { url: created.url, password: created.password };
    } finally {
      this.acquiringKey = undefined;
    }
  };

  close = async (key?: string): Promise<void> => {
    if (!key || this.acquiringKey === key) {
      this.generation++;
    }

    const session = this.session;
    if (!session || (key && session.key !== key)) {
      await this.closing;
      return;
    }

    await this.drop(session);
  };

  private drop = (session: Session) => {
    this.session = undefined;

    this.closing = this.closeSession(session).finally(() => {
      this.closing = undefined;
    });

    return this.closing;
  };

  private password = async (target: Target) => {
    const value = await this.docker.command(
      target.socket,
      guestExec(target, ["cat", vncPasswordFile]),
      { timeoutMs: 5000 },
    );

    if (!passwordPattern.test(value)) {
      throw new AdeError("desktop_unavailable", "The Shared Computer desktop is not ready.");
    }

    return value;
  };

  private create = async (
    key: string,
    target: Target,
    assertCurrent: () => void,
  ): Promise<Session> => {
    const password = await this.password(target);
    assertCurrent();
    const token = randomBytes(32).toString("hex");

    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      path: `/${token}`,
      perMessageDeflate: false,
      maxPayload: maxMessageBytes,
      clientTracking: true,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });

      const address = server.address();
      if (!address || typeof address === "string") {
        throw new AdeError("desktop_unavailable", "Could not open the shared desktop stream.");
      }

      const session: Session = {
        key,
        token,
        url: `ws://127.0.0.1:${address.port}/${token}`,
        password,
        target,
        server,
      };

      server.on("connection", (client) => this.attach(session, client));

      server.on("error", () => {
        if (this.session === session) {
          this.session = undefined;
        }

        void this.closeSession(session).catch(() => undefined);
      });

      this.refresh(session, idleConnectionMs);
      return session;
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw error;
    }
  };

  private attach = (session: Session, client: WebSocket) => {
    if (this.session !== session) {
      client.terminate();
      return;
    }

    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }

    session.client?.terminate();
    session.client = client;

    const child = spawn(
      "docker",
      this.docker.args(
        session.target.socket,
        guestExec(session.target, [
          "socat",
          "STDIO",
          `TCP4:127.0.0.1:${websockifyPort},connect-timeout=3`,
        ]),
      ),
      { env: cleanEnvironment(), stdio: ["pipe", "pipe", "ignore"] },
    );

    session.process = child;

    const channel = Duplex.from({ readable: child.stdout, writable: child.stdin });

    const upstream = new WebSocket("ws://127.0.0.1:6080/", [], {
      createConnection: (() => channel) as unknown as typeof import("node:net").createConnection,
      perMessageDeflate: false,
      maxPayload: maxMessageBytes,
      handshakeTimeout: 5000,
    });

    session.upstream = upstream;

    let open = false;
    let pending = 0;
    const queued: { data: RawData; binary: boolean }[] = [];

    const size = (data: RawData) =>
      Array.isArray(data)
        ? data.reduce((total, chunk) => total + chunk.length, 0)
        : data.byteLength;

    const fail = () => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close(1011, "Desktop stream unavailable");
      }

      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close();
      }
    };

    const terminate = () => {
      client.terminate();
      upstream.terminate();
      child.kill("SIGKILL");
    };

    const startup = setTimeout(terminate, streamStartupMs);

    startup.unref();

    upstream.on("open", () => {
      open = true;
      pending = 0;
      for (const message of queued.splice(0)) {
        upstream.send(message.data, { binary: message.binary });
      }
    });

    upstream.on("message", (data, binary) => {
      if (size(data)) {
        clearTimeout(startup);
      }

      if (client.readyState === WebSocket.OPEN) {
        if (client.bufferedAmount + size(data) > maxBufferedBytes) {
          // RFB is a byte stream; dropping a frame would desynchronize it.
          client.close(1013, "Desktop stream is too slow");
        } else {
          client.send(data, { binary });
        }
      }
    });

    upstream.on("close", () => {
      if (client.readyState === WebSocket.OPEN) {
        client.close(1011, "Desktop stream closed");
      }
    });

    upstream.on("error", fail);

    client.on("message", (data, binary) => {
      if (upstream.readyState === WebSocket.OPEN && open) {
        if (upstream.bufferedAmount + size(data) > maxBufferedBytes) {
          terminate();
          return;
        }

        upstream.send(data, { binary });
      } else if (queued.length < 64 && pending + size(data) <= 256 * 1024) {
        pending += size(data);
        queued.push({ data, binary });
      } else {
        terminate();
      }
    });

    client.on("close", () => {
      clearTimeout(startup);
      upstream.terminate();
      child.kill("SIGKILL");

      // A replaced client stops its own tunnel without ending the newer session.
      if (session.client !== client) {
        return;
      }

      session.client = undefined;
      if (this.session === session) {
        this.refresh(session, reconnectGraceMs);
      }
    });

    client.on("error", () => client.terminate());
    child.on("error", fail);
  };

  private refresh = (session: Session, delay?: number) => {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }

    if (!delay) {
      return;
    }

    session.timer = setTimeout(() => {
      session.timer = undefined;
      if (this.session === session) {
        this.session = undefined;
        void this.closeSession(session).catch(() => undefined);
      }
    }, delay);

    session.timer.unref();
  };

  private closeSession = async (session: Session) => {
    this.refresh(session);
    for (const client of session.server.clients) {
      client.terminate();
    }

    session.client?.terminate();
    session.upstream?.terminate();
    session.process?.kill("SIGKILL");

    await new Promise<void>((resolve) => {
      try {
        session.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };
}
