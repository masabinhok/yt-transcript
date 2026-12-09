// Home relay: fetches YouTube transcripts from your own internet connection,
// for when YouTube blocks Cloudflare's servers. The Worker calls it through a
// Cloudflare Tunnel. Listens on 127.0.0.1 only and needs a shared secret.
//
//   RELAY_SECRET=... node relay/server.js        (optional: RELAY_PORT, default 8788)

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { getTranscript, getVideoId, ApiError } from "../src/worker.js";

const SECRET = process.env.RELAY_SECRET || "";
const PORT = Number(process.env.RELAY_PORT || 8788);
if (SECRET.length < 32) {
  console.error("RELAY_SECRET must be set (at least 32 characters).");
  process.exit(1);
}

const send = (res, status, data) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
};
const authorized = (given) => {
  const a = Buffer.from(String(given || "")), b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://relay");
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname !== "/transcript" || req.method !== "GET") return send(res, 404, { error: "not_found" });
    if (!authorized(req.headers["x-relay-secret"])) return send(res, 401, { error: "unauthorized" });

    const id = getVideoId(url.searchParams.get("v"));
    if (!id) return send(res, 400, { error: "bad_link", message: "That does not look like a YouTube link." });
    const started = Date.now();
    try {
      const data = await getTranscript(id, url.searchParams.get("lang") || "");
      send(res, 200, data);
      console.log(`200 ${id} ${data.track} ${Date.now() - started}ms`);
    } catch (e) {
      if (e instanceof ApiError) {
        send(res, e.status, { error: e.code, message: e.message });
        console.log(`${e.status} ${id} ${e.code}`);
      } else {
        send(res, 502, { error: "relay_error", message: "Could not reach YouTube." });
        console.error(`502 ${id}`, e);
      }
    }
  })
  .listen(PORT, "127.0.0.1", () => console.log(`relay listening on 127.0.0.1:${PORT}`));
