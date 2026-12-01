/**
 * The review page: a small local server with no framework. It shows each ad's script and
 * claims, each beat's start frame beside its takes, and the cut, and lets you star a take and
 * keep a checked claim. It makes no paid calls: those run from the command line, where each
 * one prints its price first.
 *
 *   GET  /api/ads                    the ads in ads/
 *   GET  /api/ads/:id                one ad
 *   POST /api/ads/:id/star           { beat, take }
 *   POST /api/ads/:id/accept         { claim }
 *   GET  /ads/:id/<photos|stills|shots|takes>/<file>, /ads/:id/card.png, /ads/:id/ad.mp4
 *
 * It listens on 127.0.0.1 only.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { acceptClaim, AdStore, star, totalCost } from "./ad.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".mp4": "video/mp4",
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function createApp(opts: { root?: string; publicDir?: string } = {}) {
  const store = new AdStore(resolve(opts.root ?? "ads"));
  const publicDir = resolve(opts.publicDir ?? "public");

  const load = async (id: string) => {
    try {
      return await store.load(id);
    } catch {
      throw new HttpError(404, "No such ad.");
    }
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const refusal = foreignRequest(req);
    if (refusal) return json(res, 403, { error: refusal });

    if (req.method === "GET" && path === "/api/ads") {
      const ads = await Promise.all((await store.list()).map((id) => store.load(id)));
      return json(res, 200, {
        ads: ads.map((a) => ({ id: a.id, title: a.product.title, beats: a.beats.length, starred: a.beats.filter((b) => b.starred).length, cut: Boolean(a.cut), paidUsd: totalCost(a), createdAt: a.createdAt })),
      });
    }
    const m = path.match(/^\/api\/ads\/([a-z0-9-]+)(?:\/(star|accept))?$/);
    if (m) {
      const [, id, action] = m;
      if (req.method === "GET" && !action) {
        const ad = await load(id!);
        return json(res, 200, { ...ad, paidUsd: totalCost(ad) });
      }
      if (req.method === "POST" && action) {
        const ad = await load(id!);
        const body = await readJson(req);
        try {
          if (action === "star") star(ad, Number(body.beat), Number(body.take));
          else acceptClaim(ad, Number(body.claim));
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        await store.save(ad);
        return json(res, 200, { ...ad, paidUsd: totalCost(ad) });
      }
    }
    if (req.method === "GET" && path.startsWith("/ads/")) {
      const parts = path.slice("/ads/".length).split("/").map(decodeURIComponent);
      // Media only: never ad.json or the paid-job ledger.
      if (![".jpg", ".png", ".mp4"].includes(extname(parts.at(-1) ?? ""))) return json(res, 404, { error: "Not found." });
      return sendFile(req, res, safeJoin(store.root, ...parts));
    }
    if (req.method === "GET") return sendFile(req, res, safeJoin(publicDir, path === "/" ? "index.html" : path.slice(1)));
    return json(res, 405, { error: "Method not allowed." });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : err instanceof SyntaxError ? 400 : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) json(res, status, { error: (err as Error).message });
      else res.end();
    });
  });
  return { server, store };
}

function safeJoin(root: string, ...parts: string[]): string | null {
  const full = normalize(join(root, ...parts));
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string | null) {
  if (!file || !existsSync(file) || !(await stat(file)).isFile()) return json(res, 404, { error: "Not found." });
  const size = (await stat(file)).size;
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  // Safari will not play an mp4 without range requests.
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" });
  createReadStream(file).pipe(res);
}

/** Refuses other hosts (DNS rebinding), other sites' origins, and writes that are not JSON. */
function foreignRequest(req: IncomingMessage): string | null {
  const port = req.socket.localPort;
  const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (!allowed.has(String(req.headers.host ?? "").toLowerCase())) return `Open the app at http://localhost:${port}.`;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let host = "";
    try {
      const o = new URL(origin);
      if (o.protocol === "http:") host = o.host.toLowerCase();
    } catch {}
    if (!allowed.has(host)) return "Requests from other sites are refused.";
  }
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    return "Send JSON (Content-Type: application/json).";
  }
  return null;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, limit = 10_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "Request too large.");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}
