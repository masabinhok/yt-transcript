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
    if (url.pathname === "/api/playlist") {
      return handlePlaylist(request, url, env, ctx);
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

// Playlist ids start with PL, UU, OL, FL, LL, RD... and are 13+ characters.
export function getPlaylistId(input) {
  if (!input) return null;
  input = input.trim();
  const m = input.match(/[?&]list=([\w-]{10,})/);
  if (m) return m[1];
  return /^(PL|UU|OL|FL|RD)[\w-]{10,}$/.test(input) ? input : null;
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
  const params = { v: id };
  if (lang) params.lang = lang;
  return cached(ctx, `t2/${id}/${lang}`, 86400, () =>
    viaRelayOr(env, "/transcript", params, () => getTranscript(id, lang)));
}

async function handlePlaylist(request, url, env, ctx) {
  const id = getPlaylistId(url.searchParams.get("list") || url.searchParams.get("url"));
  if (!id) return json({ error: "bad_link", message: "That does not look like a YouTube playlist link." }, 400);
  // Playlists change more often than captions: cache for an hour.
  return cached(ctx, `p1/${id}`, 3600, () =>
    viaRelayOr(env, "/playlist", { list: id }, () => getPlaylist(id)));
}

async function cached(ctx, key, maxAge, produce) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/${key}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  try {
    const data = await produce();
    const res = json(data, 200, { "cache-control": `public, max-age=${maxAge}` });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.code, message: e.message }, e.status);
    return json({ error: "upstream", message: "Could not reach YouTube. Please try again." }, 502);
  }
}

async function viaRelayOr(env, path, params, direct) {
  if (!env.RELAY_URL || !env.RELAY_SECRET) return direct();
  try {
    return await viaRelay(env, path, params);
  } catch (e) {
    if (e instanceof ApiError) throw e; // the relay reached YouTube and got a real answer
    return direct(); // relay down: try directly
  }
}

async function viaRelay(env, path, params) {
  const u = new URL(path, env.RELAY_URL);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, {
    headers: { "x-relay-secret": env.RELAY_SECRET },
    signal: AbortSignal.timeout(20000),
  });
  if (!(r.headers.get("content-type") || "").includes("application/json")) {
    throw new Error(`relay unavailable (${r.status})`); // e.g. tunnel down -> Cloudflare HTML error page
  }
  const d = await r.json();
  if (r.ok) return d;
  if (r.status === 401 || d.error === "relay_error" || d.error === "not_found") throw new Error(`relay: ${d.error}`);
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

const MAX_PLAYLIST_PAGES = 30; // ~100 videos a page

export async function getPlaylist(id) {
  if (id.startsWith("RD")) {
    throw new ApiError("mix", "YouTube Mixes are generated for each viewer and can't be read. Use a regular playlist.", 400);
  }
  const browse = async (body) => {
    const r = await fetch("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA, cookie: "CONSENT=YES+cb; SOCS=CAI" },
      body: JSON.stringify({ context: WEB_CONTEXT, ...body }),
    });
    if (!r.ok) {
      if (r.status === 400 || r.status === 404) throw new ApiError("unavailable", "This playlist does not exist or is private.", 404);
      throw new ApiError("upstream", "YouTube did not answer.", 502);
    }
    return r.json();
  };

  const first = await browse({ browseId: "VL" + id });
  const alert = (first.alerts || []).map((a) => a.alertRenderer || a.alertWithButtonRenderer).find(Boolean);
  const page = parsePlaylistPage(first);
  if (!page.videos.length && !page.next) {
    const msg = alert ? textOf(alert.text) : "";
    throw new ApiError("unavailable", msg || "This playlist is empty, private or does not exist.", 404);
  }

  const seen = new Set();
  const videos = [];
  const add = (list) => { for (const v of list) if (!seen.has(v.id)) { seen.add(v.id); videos.push(v); } };
  add(page.videos);
  let next = page.next;
  for (let i = 0; next && i < MAX_PLAYLIST_PAGES; i++) {
    const p = parsePlaylistPage(await browse({ continuation: next }));
    add(p.videos);
    next = p.next;
  }

  const meta = first.metadata?.playlistMetadataRenderer || {};
  return {
    playlistId: id,
    title: meta.title || "",
    author: playlistAuthor(first),
    truncated: Boolean(next),
    videos,
  };
}

const WEB_CONTEXT = { client: { clientName: "WEB", clientVersion: "2.20241126.01.00", hl: "en" } };

const textOf = (t) => (t ? t.content ?? t.simpleText ?? (t.runs || []).map((r) => r.text).join("") : "");

// "1:02:03" -> 3723
export function parseDuration(s) {
  if (!s || !/^\d+(:\d{1,2})+$/.test(s.trim())) return 0;
  return s.trim().split(":").reduce((n, p) => n * 60 + Number(p), 0);
}

function* walk(o) {
  if (Array.isArray(o)) for (const v of o) yield* walk(v);
  else if (o && typeof o === "object") {
    yield o;
    for (const v of Object.values(o)) yield* walk(v);
  }
}

// Read videos and the next-page token out of a browse (or continuation)
// response. YouTube sends either the older playlistVideoRenderer or the newer
// lockupViewModel, so handle both.
export function parsePlaylistPage(data) {
  const roots = [data.contents, data.onResponseReceivedActions, data.onResponseReceivedEndpoints];
  const videos = [];
  let next = null;
  for (const o of walk(roots)) {
    const pv = o.playlistVideoRenderer;
    if (pv?.videoId) {
      videos.push({
        id: pv.videoId,
        title: textOf(pv.title),
        lengthSeconds: Number(pv.lengthSeconds || 0),
        playable: pv.isPlayable !== false,
      });
    }
    const lv = o.lockupViewModel;
    if (lv?.contentId && lv.contentType === "LOCKUP_CONTENT_TYPE_VIDEO") {
      let badge = "";
      for (const b of walk(lv.contentImage)) if (b.thumbnailBadgeViewModel) { badge = b.thumbnailBadgeViewModel.text; break; }
      videos.push({
        id: lv.contentId,
        title: textOf(lv.metadata?.lockupMetadataViewModel?.title),
        lengthSeconds: parseDuration(badge),
        playable: true,
      });
    }
    const token = (o.continuationItemRenderer || o.continuationItemViewModel) &&
      [...walk(o)].find((x) => x.continuationCommand?.token)?.continuationCommand.token;
    if (token) next = token;
  }
  return { videos, next };
}

function playlistAuthor(data) {
  const h = data.header || {};
  const old = h.playlistHeaderRenderer?.ownerText;
  if (old) return textOf(old);
  for (const o of walk(h.pageHeaderRenderer?.content?.pageHeaderViewModel?.metadata)) {
    const c = o.text?.content;
    if (typeof c === "string" && c.startsWith("by ")) return c.slice(3);
  }
  return "";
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
