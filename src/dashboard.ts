#!/usr/bin/env node
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";
import { loadConfig, type AppConfig } from "./config.js";
import { MemoryStore } from "./store.js";
import { parseSettings, writeSettings } from "./settings.js";
import {
  candidateAction,
  collectActivityState,
  startDrain,
  startLlmReview,
  stopLlmReview
} from "./dashboard-actions.js";
import { collectReadState, settingsPayload } from "./dashboard-state.js";
import { DASHBOARD_PAGE } from "./dashboard-page.js";
import type { DashboardReadState, DrainState, ReviewState } from "./dashboard-state.js";

export type DashboardState = Omit<DashboardReadState, "openCandidateIds"> & {
  drain: DrainState;
  review: ReviewState;
};

export async function collectState(config: AppConfig): Promise<DashboardState> {
  const { openCandidateIds, ...state } = await collectReadState(config);
  return { ...state, ...collectActivityState(openCandidateIds) };
}

const MAX_POST_BODY = 64 * 1024;

function postGuard(req: { headers: Record<string, string | string[] | undefined> }): string | undefined {
  const host = String(req.headers.host ?? "");
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return "Host must be loopback";
  const origin = req.headers.origin;
  if (origin) {
    let hostname: string | undefined;
    try {
      hostname = new URL(String(origin)).hostname;
    } catch {
      hostname = undefined;
    }
    if (hostname === undefined || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname)) return "cross-origin requests are refused";
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return "content-type must be application/json";
  return undefined;
}

function readBody(req: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += bytes.length;
      if (receivedBytes > MAX_POST_BODY) {
        settled = true;
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(bytes);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        reject(new Error("request body must be valid UTF-8"));
      }
    });
    req.on("error", reject);
  });
}

export function createDashboard(config: AppConfig): Server {
  let store: MemoryStore | undefined;
  const getStore = () => (store ??= new MemoryStore(config));

  return createServer(async (req, res) => {
    try {
      const url = req.url ?? "/";
      if (req.method === "POST") {
        const refusal = postGuard(req);
        if (refusal) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: refusal }));
          return;
        }
        res.setHeader("content-type", "application/json");
        const body = await readBody(req);
        if (url === "/api/drain") {
          const started = startDrain(config);
          res.statusCode = started ? 202 : 409;
          res.end(JSON.stringify(started ? { started: true } : { error: "drain already running" }));
          return;
        }
        if (url === "/api/llm-review") {
          let reviewBody: { stop?: boolean } = {};
          try {
            reviewBody = JSON.parse(body || "{}") as typeof reviewBody;
          } catch {
            // Preserve the existing behavior: invalid review JSON is a plain start request.
          }
          if (reviewBody.stop === true) {
            const accepted = stopLlmReview();
            res.statusCode = accepted ? 202 : 409;
            res.end(JSON.stringify(accepted ? { stopping: true } : { error: "no review running" }));
            return;
          }
          const review = startLlmReview(config);
          res.statusCode = review.started ? 202 : 409;
          res.end(JSON.stringify(review.started ? { started: true } : { error: review.error }));
          return;
        }
        if (url === "/api/candidate-action") {
          let action: { id?: string; action?: string; reason?: string };
          try {
            action = JSON.parse(body) as typeof action;
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: "body must be JSON" }));
            return;
          }
          if (!action.id || (action.action !== "promote" && action.action !== "reject")) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'need { id, action: "promote" | "reject", reason? }' }));
            return;
          }
          try {
            const reason = action.reason?.trim() || `${action.action} via dashboard review`;
            const result = await candidateAction(getStore(), action.id, action.action, reason);
            if (result.error) res.statusCode = 400;
            res.end(JSON.stringify(result));
          } catch (error) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
          return;
        }
        if (url === "/api/settings") {
          let raw: unknown;
          try {
            raw = JSON.parse(body);
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: "body must be JSON" }));
            return;
          }
          const { settings, errors } = parseSettings(raw);
          if (errors.length > 0) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: errors.join("; ") }));
            return;
          }
          await writeSettings(config.dataDir, settings);
          res.end(await settingsPayload(config));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (url === "/api/state") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(await collectState(config)));
      } else if (url === "/api/settings" && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(await settingsPayload(config));
      } else if (url === "/" || url === "/index.html") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(DASHBOARD_PAGE);
      } else {
        res.statusCode = 404;
        res.end("not found");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.statusCode = message === "request body too large"
        ? 413
        : message === "request body must be valid UTF-8"
          ? 400
          : 500;
      res.end(`dashboard error: ${message}`);
    }
  });
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const config = loadConfig();
  const rawPort = Number(process.env.SELF_IMPROVE_DASHBOARD_PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 4859;
  createDashboard(config).listen(port, "127.0.0.1", () => {
    process.stdout.write(`MM dashboard: http://127.0.0.1:${port}/ (read-only, loopback only)\n`);
  });
}
