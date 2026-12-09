// Cloudflare Worker: serves the UI (from /public) and a small API that
// fetches YouTube captions server-side (browsers can't, because of CORS).
//
// YouTube often blocks Cloudflare's IPs. If RELAY_URL and RELAY_SECRET are set
// (as Worker secrets), the Worker asks a relay running on a home connection
// (relay/server.js behind a Cloudflare Tunnel) instead, and only fetches
// directly when the relay is unreachable.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const INNERTUBE_CONTEXT = { client: { clientName: "ANDROID", clientVersion: "20.10.38" } };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/transcript") {
      return handleTranscript(request, url, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

export function getVideoId(input) {
  if (!input) return null;
  input = input.trim();
  if (/^[\w-]{11}$/.test(input)) return input;
  const m = input.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/);
  return m ? m[1] : null;
}

export class ApiError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function handleTranscript(request, url, env, ctx) {
  const id = getVideoId(url.searchParams.get("v") || url.searchParams.get("url"));
  if (!id) return json({ error: "bad_link", message: "That does not look like a YouTube link." }, 400);
  const lang = url.searchParams.get("lang") || "";

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/t2/${id}/${lang}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  try {
    const data = await fetchTranscript(env, id, lang);
    const res = json(data, 200, { "cache-control": "public, max-age=86400" });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.code, message: e.message }, e.status);
    return json({ error: "upstream", message: "Could not reach YouTube. Please try again." }, 502);
  }
}

async function fetchTranscript(env, id, lang) {
  if (!env.RELAY_URL || !env.RELAY_SECRET) return getTranscript(id, lang);
  try {
    return await viaRelay(env, id, lang);
  } catch (e) {
    if (e instanceof ApiError) throw e; // the relay reached YouTube and got a real answer
    return getTranscript(id, lang); // relay down: try directly
  }
}

async function viaRelay(env, id, lang) {
  const u = new URL("/transcript", env.RELAY_URL);
  u.searchParams.set("v", id);
  if (lang) u.searchParams.set("lang", lang);
  const r = await fetch(u, {
    headers: { "x-relay-secret": env.RELAY_SECRET },
    signal: AbortSignal.timeout(20000),
  });
  if (!(r.headers.get("content-type") || "").includes("application/json")) {
    throw new Error(`relay unavailable (${r.status})`); // e.g. tunnel down -> Cloudflare HTML error page
  }
  const d = await r.json();
  if (r.ok) return d;
  if (r.status === 401 || d.error === "relay_error") throw new Error(`relay: ${d.error}`);
  throw new ApiError(d.error || "upstream", d.message || "Something went wrong.", r.status);
}

export async function getTranscript(id, lang) {
  const cookie = "CONSENT=YES+cb; SOCS=CAI";
  const watch = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, {
    headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9", cookie },
  });
  const html = await watch.text();
  if (html.includes('class="g-recaptcha"')) {
    throw new ApiError("blocked", "YouTube is blocking this server right now. Try again later.", 503);
  }
  const key = html.match(/"INNERTUBE_API_KEY":\s*"([\w-]+)"/)?.[1];
  if (!key) throw new ApiError("upstream", "YouTube page could not be read.", 502);

  const playerRes = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${key}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA, cookie },
    body: JSON.stringify({ context: INNERTUBE_CONTEXT, videoId: id }),
  });
  if (!playerRes.ok) throw new ApiError("upstream", "YouTube did not answer.", 502);
  const player = await playerRes.json();

  const ps = player.playabilityStatus || {};
  if (ps.status && ps.status !== "OK") {
    const reason = ps.reason || "";
    if (/bot/i.test(reason)) throw new ApiError("blocked", "YouTube is blocking this server right now. Try again later.", 503);
    if (/age/i.test(reason)) throw new ApiError("age", "This video is age-restricted, so its transcript can't be read.", 403);
    throw new ApiError("unavailable", reason || "This video is not available.", 404);
  }

  const vd = player.videoDetails || {};
  const rawTracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (!rawTracks.length) throw new ApiError("no_captions", "This video has no captions, so there is no transcript.", 404);

  const tracks = rawTracks.map((t) => ({
    id: (t.kind === "asr" ? "a." : "") + t.languageCode,
    code: t.languageCode,
    name: t.name?.runs?.[0]?.text || t.name?.simpleText || t.languageCode,
    auto: t.kind === "asr",
    baseUrl: t.baseUrl.replace("&fmt=srv3", ""),
  }));

  const pick = pickTrack(tracks, lang);

  const xmlRes = await fetch(pick.baseUrl, { headers: { "user-agent": UA, cookie } });
  const xml = await xmlRes.text();
  const segments = parseXml(xml);
  if (!segments.length) throw new ApiError("empty", "The transcript came back empty. Try again later.", 502);

  return {
    videoId: id,
    title: vd.title || "",
    author: vd.author || "",
    lengthSeconds: Number(vd.lengthSeconds || 0),
    track: pick.id,
    language: pick.code,
    languageName: pick.name,
    auto: pick.auto,
    tracks: tracks.map(({ baseUrl, ...t }) => t),
    segments,
  };
}

// Pick: exact track id ("en" manual, "a.en" auto) > language code (manual first)
// > manual English > auto English > first.
export function pickTrack(tracks, lang) {
  const byCode = (t) => t.code === lang;
  return (
    (lang && tracks.find((t) => t.id === lang)) ||
    (lang && (tracks.find((t) => byCode(t) && !t.auto) || tracks.find(byCode))) ||
    tracks.find((t) => t.code.startsWith("en") && !t.auto) ||
    tracks.find((t) => t.code.startsWith("en")) ||
    tracks[0]
  );
}

export function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseXml(xml) {
  const out = [];
  const re = /<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(xml))) {
    // Entities are double-encoded in YouTube XML (&amp;#39;), so decode twice.
    const text = decode(decode(m[3])).replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    if (text) out.push({ s: +m[1], t: text });
  }
  return out;
}
