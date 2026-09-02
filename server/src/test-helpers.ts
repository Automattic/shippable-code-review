import type { Server } from "node:http";
import { vi } from "vitest";

import { initDb } from "./db/index.ts";

// Shared scaffolding for server tests. The integration tier from
// docs/plans/test-strategy.md — boot a real createApp() in-process — without
// each test file hand-rolling listen()/address() boilerplate.

export interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

/** Boots createApp() on an ephemeral loopback port with a fresh in-memory DB. */
export async function startTestServer(): Promise<TestServer> {
  // Imported lazily so test files that only need captureStats don't pull in
  // index.ts (and its @anthropic-ai/sdk import) at module-eval time, which
  // would race a hoisted vi.mock of the SDK.
  const { createApp } = await import("./index.ts");
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
  const server: Server = createApp();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no server address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

export interface InjectResponse {
  status: number;
  body: Record<string, unknown>;
  /** Response headers, lower-cased — both setHeader() and writeHead()'s
   *  header bag are captured. */
  headers: Record<string, string>;
}

export interface InjectedApp {
  inject: (opts: {
    method: string;
    url: string;
    body?: unknown;
    headers?: Record<string, string>;
  }) => Promise<InjectResponse>;
  close: () => void;
}

/**
 * The socket-free variant of startTestServer: the same real createApp(), but
 * driven by invoking its request listener directly with synthetic req/res
 * streams instead of binding a port. Exists because sandboxed agent sessions
 * cannot bind 127.0.0.1 (`listen EPERM`); the production routing and
 * validation still run unchanged, one layer below TCP.
 */
export async function startInjectedApp(): Promise<InjectedApp> {
  const [{ createApp }, http, net] = await Promise.all([
    import("./index.ts"),
    import("node:http"),
    import("node:net"),
  ]);
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
  const server = createApp();
  const handle = server.listeners("request")[0] as (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void;

  const inject: InjectedApp["inject"] = (opts) => {
    const req = new http.IncomingMessage(new net.Socket());
    req.method = opts.method;
    req.url = opts.url;
    req.headers = {
      host: "127.0.0.1",
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    };
    const res = new http.ServerResponse(req);
    return new Promise((resolve, reject) => {
      let status = 0;
      let payload = "";
      const writtenHeaders: Record<string, string> = {};
      res.writeHead = ((code: number, headers?: Record<string, unknown>) => {
        status = code;
        if (headers && typeof headers === "object") {
          for (const [k, v] of Object.entries(headers)) {
            writtenHeaders[k.toLowerCase()] = String(v);
          }
        }
        return res;
      }) as typeof res.writeHead;
      res.write = ((chunk: unknown) => {
        payload += String(chunk);
        return true;
      }) as typeof res.write;
      res.end = ((chunk?: unknown) => {
        if (chunk !== undefined && chunk !== null) payload += String(chunk);
        try {
          // setHeader() writes land on the real ServerResponse; merge them
          // under the writeHead() bag (writeHead wins, matching Node).
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.getHeaders())) {
            headers[k.toLowerCase()] = String(v);
          }
          Object.assign(headers, writtenHeaders);
          resolve({
            status: status || res.statusCode,
            body: payload ? JSON.parse(payload) : {},
            headers,
          });
        } catch (err) {
          reject(err);
        }
        return res;
      }) as typeof res.end;

      handle(req, res);
      if (opts.body !== undefined) req.push(JSON.stringify(opts.body));
      req.push(null);
    });
  };

  return { inject, close: () => server.closeAllConnections?.() };
}

export interface StatCapture {
  /** Stat bumps observed on the LogSink, in order. */
  calls: Array<{ name: string; count: number }>;
  names: () => string[];
  restore: () => void;
}

/**
 * Spies `console.log` and collects LogSink bumps — the real-sink way to assert
 * a stat fired, with no test-only injection in production code. Use with
 * undecided consent (the default) so `recordStat` routes to the LogSink;
 * call `restore()` in an afterEach.
 */
export function captureStats(): StatCapture {
  const calls: Array<{ name: string; count: number }> = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    // Extracts the stat id and count; tolerant of whatever the LogSink puts
    // between them — the exact line format is sink.test.ts's to assert.
    const m = /^\[stat] (\S+).* \+(\d+)$/.exec(String(args[0]));
    if (m) calls.push({ name: m[1], count: Number(m[2]) });
  });
  return {
    calls,
    names: () => calls.map((c) => c.name),
    restore: () => spy.mockRestore(),
  };
}
