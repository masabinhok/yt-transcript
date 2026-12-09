// Bring-your-own-model summaries and questions over transcripts.
//
// Everything here runs in the visitor's browser. Requests go straight from the
// browser to the provider the visitor picked (their own local model, or a
// cloud API with their own key); the key is kept in localStorage and never
// sent to this site's server.
//
// This file has no DOM code so it can be unit-tested in Node.

export const PROVIDERS = {
  ollama: {
    name: "Ollama (on this computer)", kind: "ollama", base: "http://localhost:11434", key: false, ctx: 8192, local: true,
    prefer: /^(qwen|llama|gemma|mistral|phi|deepseek|granite)/,
    help: "Free and private. Use Chrome, Edge or Firefox (Safari blocks it), and allow local network access if the browser asks. Ollama must allow this site: quit it, then start it with\nOLLAMA_ORIGINS=\"{origin}\" ollama serve",
  },
  lmstudio: {
    name: "LM Studio (on this computer)", kind: "openai", base: "http://localhost:1234/v1", key: false, ctx: 8192, local: true,
    help: "Free and private. Use Chrome, Edge or Firefox (Safari blocks it). In LM Studio, start the local server and turn on \"Enable CORS\". Set the context length there too.",
  },
  gemini: {
    name: "Google Gemini (free key)", kind: "openai", base: "https://generativelanguage.googleapis.com/v1beta/openai", key: true, ctx: 200000,
    keyUrl: "https://aistudio.google.com/apikey", prefer: /^gemini-[\d.]+-flash$/, avoid: /embed|image|tts|audio|live|aqa|imagen|veo/,
  },
  groq: {
    name: "Groq (free key)", kind: "openai", base: "https://api.groq.com/openai/v1", key: true, ctx: 6000,
    keyUrl: "https://console.groq.com/keys", prefer: /llama-3\.3-70b/, avoid: /whisper|guard|tts|orpheus/,
    help: "The free tier allows only a few thousand tokens a minute, so long videos are read in small parts and may pause between them.",
  },
  openrouter: {
    name: "OpenRouter (free models)", kind: "openai", base: "https://openrouter.ai/api/v1", key: true, ctx: 32000,
    keyUrl: "https://openrouter.ai/settings/keys", prefer: /:free$/,
  },
  openai: {
    name: "OpenAI", kind: "openai", base: "https://api.openai.com/v1", key: true, ctx: 100000,
    keyUrl: "https://platform.openai.com/api-keys", prefer: /mini/, avoid: /embed|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|search/,
  },
  anthropic: {
    name: "Anthropic Claude", kind: "anthropic", base: "https://api.anthropic.com/v1", key: true, ctx: 150000,
    keyUrl: "https://console.anthropic.com/settings/keys", prefer: /haiku/,
  },
  custom: {
    name: "Other (OpenAI-compatible)", kind: "openai", base: "", key: "optional", ctx: 8192,
    help: "Any server with an OpenAI-style /chat/completions endpoint that allows browser requests.",
  },
};

const OUTPUT_TOKENS = 1500;
const CHARS_PER_TOKEN = 3.5; // conservative, so we rarely overflow a context window

// How many characters of transcript fit in one request.
export function budgetChars(ctx, reserveTokens = OUTPUT_TOKENS + 700) {
  return Math.max(3000, Math.floor((ctx - reserveTokens) * CHARS_PER_TOKEN));
}

/* ---------- Transcript -> timed blocks ---------- */

export const fmt = (sec) => {
  sec = Math.floor(sec); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
};
export const toSeconds = (t) => t.split(":").reduce((n, p) => n * 60 + Number(p), 0);

// Group caption lines into blocks of about a minute, each tagged with where it
// starts: "[12:34]" for a single video, "[3 · 12:34]" for video 3 of a playlist.
export function toBlocks(d, n = null, maxWords = 130, maxSeconds = 60) {
  const out = [];
  let cur = null;
  for (const g of d.segments) {
    if (!cur) cur = { videoId: d.videoId, n, s: g.s, words: 0, parts: [] };
    cur.parts.push(g.t); cur.words += g.t.split(/\s+/).length;
    if (cur.words >= maxWords || g.s - cur.s >= maxSeconds) { out.push(done(cur)); cur = null; }
  }
  if (cur) out.push(done(cur));
  return out;
  function done(b) {
    return { videoId: b.videoId, n: b.n, s: b.s, tag: tagFor(b.n, b.s), text: b.parts.join(" ") };
  }
}
export const tagFor = (n, s) => `[${n ? n + " · " : ""}${fmt(s)}]`;

// A "doc" is one video in the scope: { n, title, author, videoId, blocks }.
export function docHeader(doc, part = "") {
  return `### ${doc.n ? doc.n + ". " : ""}${doc.title || "Untitled video"}${doc.author ? " (" + doc.author + ")" : ""}${part}`;
}
const blockLine = (b) => `${b.tag} ${b.text}`;
export const docText = (doc) => docHeader(doc) + "\n" + doc.blocks.map(blockLine).join("\n");

// Split docs into pieces that each fit in `limit` characters. A piece never
// mixes two videos' halves, but several short videos can share one piece.
export function packDocs(docs, limit) {
  const pieces = [];
  for (const doc of docs) {
    const full = docText(doc);
    if (full.length <= limit) { pieces.push(full); continue; }
    const parts = [];
    let cur = [], len = 0;
    for (const b of doc.blocks) {
      const l = blockLine(b);
      if (cur.length && len + l.length + 1 > limit - 200) { parts.push(cur); cur = []; len = 0; }
      cur.push(l); len += l.length + 1;
    }
    if (cur.length) parts.push(cur);
    parts.forEach((p, i) => pieces.push(docHeader(doc, ` (part ${i + 1} of ${parts.length})`) + "\n" + p.join("\n")));
  }
  return group(pieces, limit);
}
// Greedily join consecutive pieces while they fit.
export function group(pieces, limit) {
  const out = [];
  for (const p of pieces) {
    if (out.length && out[out.length - 1].length + p.length + 2 <= limit) out[out.length - 1] += "\n\n" + p;
    else out.push(p);
  }
  return out;
}

/* ---------- Retrieval (BM25 over blocks) ---------- */

const STOP = new Set(("a an and are as at be but by can could did do does for from had has have how i if in into is it its " +
  "just me my no not of on or our so than that the their them then there these they this those to was we were what when where " +
  "which who whom why will with would you your about also any all more most some such only very he she his her him us do say said " +
  "video talk talks tell explain mention mentioned").split(" "));

export function tokenize(s) {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w) ? w.slice(0, -1) : w));
}

export function buildIndex(blocks) {
  const docs = blocks.map((b) => tokenize(b.text));
  const df = new Map();
  for (const toks of docs) for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  const avg = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  return { blocks, docs, df, avg };
}

export function search(index, query, k1 = 1.4, b = 0.75) {
  const q = [...new Set(tokenize(query))];
  const N = index.docs.length;
  return index.docs.map((toks, i) => {
    if (!q.length) return { i, score: 0 };
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const t of q) {
      const f = tf.get(t); if (!f) continue;
      const idf = Math.log(1 + (N - index.df.get(t) + 0.5) / (index.df.get(t) + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * toks.length / index.avg));
    }
    return { i, score };
  }).filter((r) => r.score > 0).sort((x, y) => y.score - x.score);
}

// Pick the blocks to show the model for a question: everything if it fits,
// otherwise the best matches (each with the block after it, since answers
// often run on), or an even spread if nothing matches.
export function selectContext(docs, query, limit) {
  const all = docs.flatMap((d) => d.blocks);
  const fullText = docs.map(docText).join("\n\n");
  if (fullText.length <= limit) return { text: fullText, mode: "all", blocks: all.length };

  const index = buildIndex(all);
  const hits = search(index, query);
  const chosen = new Set();
  let len = 0;
  const take = (i) => {
    if (i < 0 || i >= all.length || chosen.has(i)) return true;
    const l = all[i].text.length + 20;
    if (len + l > limit) return false;
    chosen.add(i); len += l; return true;
  };
  if (hits.length) {
    for (const h of hits) {
      if (!take(h.i)) break;
      if (all[h.i + 1]?.videoId === all[h.i].videoId) take(h.i + 1);
    }
  } else {
    const avg = all.reduce((n, b) => n + b.text.length + 20, 0) / all.length;
    const step = Math.max(1, all.length / Math.max(1, Math.floor(limit / avg)));
    for (let x = 0; x < all.length; x += step) if (!take(Math.floor(x))) break;
  }

  // Back in video order, grouped under each video's header.
  const byDoc = docs.map((doc) => ({ doc, lines: [] }));
  let offset = 0;
  docs.forEach((doc, di) => {
    doc.blocks.forEach((blk, bi) => { if (chosen.has(offset + bi)) byDoc[di].lines.push(blockLine(blk)); });
    offset += doc.blocks.length;
  });
  const text = byDoc.filter((x) => x.lines.length).map((x) => docHeader(x.doc, " (excerpts)") + "\n" + x.lines.join("\n")).join("\n\n");
  return { text, mode: hits.length ? "search" : "spread", blocks: chosen.size };
}

/* ---------- Prompts ---------- */

const SYSTEM = `You help people understand YouTube videos by reading their transcripts.
Transcripts come from captions and can contain recognition mistakes; read past them.
Each transcript line starts with a tag saying where it is: [12:34] means 12 minutes 34 seconds into the video, and [3 · 12:34] means video 3 of the playlist at 12:34.
When you refer to a specific moment, put its tag in square brackets right after the sentence, exactly as written, for example "... uses Git [7:04]." The reader clicks it to jump there. Cite only tags that appear in the transcript.
Use only what the transcript says. If it does not cover something, say so plainly instead of guessing.
Use Markdown: short paragraphs, "-" bullets, "###" headings. Do not wrap the answer in a code block.`;

export const TASKS = {
  summary: {
    label: "Summarize",
    one: "Summarize this video. Start with a two or three sentence overview. Then a \"### Key points\" section: bullets in the order the video covers them, each ending with the tag where it is discussed. Finish with \"### Takeaways\" only if the video gives practical advice.",
    many: "Summarize this playlist. Start with a short overview of what the series covers as a whole. Then one \"### <number>. <title>\" section per video with two to four bullets, each ending with the tag where it is discussed. Finish with \"### Overall takeaways\".",
  },
  takeaways: {
    label: "Key takeaways",
    one: "List the most useful, concrete takeaways from this video as bullets: things a viewer should remember or do. Each ends with the tag where it comes up. No introduction.",
    many: "List the most useful, concrete takeaways from this playlist as bullets: things a viewer should remember or do. Each ends with the tag where it comes up. No introduction.",
  },
  simple: {
    label: "Explain simply",
    one: "Explain what this video is about to someone new to the topic, in plain language. Define any jargon it uses. Keep it short and cite tags for the main ideas.",
    many: "Explain what this playlist teaches to someone new to the topic, in plain language, in the order the videos go. Define any jargon. Keep it short and cite tags for the main ideas.",
  },
};

const NOTES = "Below is part of the material. Write dense notes in \"-\" bullets covering every important point, claim, example and number in it, in order. Keep the tag of the line each point comes from at the end of its bullet, and keep the \"###\" video headings. No introduction, no conclusion.";

const ASK = (q, mode) =>
  `${mode === "all" ? "Above is the full transcript." : "Above are the parts of the transcript that best match the question; other parts are left out."}
Answer the question using only that material, and cite tags for what you use. If the answer is not in it, say that the transcript does not cover it${mode === "all" ? "" : " (or that it may be in a part not shown)"}.

Question: ${q}`;

/* ---------- Running tasks ---------- */

const scopeLine = (docs) => docs.length === 1
  ? `Video: "${docs[0].title}"${docs[0].author ? " by " + docs[0].author : ""}`
  : `Playlist of ${docs.length} videos`;

// Summaries and other whole-scope tasks. Short material goes in one request;
// long material is read in parts (notes), then the notes are summarized.
export async function runTask(cfg, docs, taskKey, { signal, onStatus = () => {}, onDelta }) {
  const task = TASKS[taskKey];
  const instruction = docs.length === 1 ? task.one : task.many;
  const limit = budgetChars(cfg.ctx);
  let pieces = packDocs(docs, limit);
  let round = 0;
  while (pieces.length > 1) {
    round++;
    const notes = [];
    for (let i = 0; i < pieces.length; i++) {
      onStatus(`Reading part ${i + 1} of ${pieces.length}${round > 1 ? " (combining notes)" : ""}…`);
      notes.push(await complete(cfg, [
        { role: "system", content: SYSTEM },
        { role: "user", content: `${scopeLine(docs)}\n\n${pieces[i]}\n\n${NOTES}` },
      ], { signal, onStatus }));
    }
    const next = group(notes, limit);
    if (next.length >= pieces.length) { pieces = [notes.join("\n\n").slice(0, limit)]; break; } // not shrinking: cut
    pieces = next;
    if (round >= 4) { pieces = [pieces.join("\n\n").slice(0, limit)]; break; }
  }
  onStatus("Writing…");
  const intro = round ? "Below are notes taken from the transcript, in order." : "Below is the transcript.";
  return stream(cfg, [
    { role: "system", content: SYSTEM },
    { role: "user", content: `${scopeLine(docs)}\n${intro}\n\n${pieces[0]}\n\n${instruction}` },
  ], { signal, onStatus, onDelta });
}

// A question, with earlier turns of the conversation for follow-ups.
export async function runAsk(cfg, docs, question, history, { signal, onStatus = () => {}, onDelta }) {
  const past = history.slice(-6).map((m) => ({ role: m.role, content: m.content.slice(0, 2500) }));
  const pastChars = past.reduce((n, m) => n + m.content.length, 0);
  const limit = Math.max(2500, budgetChars(cfg.ctx) - pastChars);
  const lastQ = [...history].reverse().find((m) => m.role === "user")?.content || "";
  onStatus("Finding the relevant parts…");
  const ctx = selectContext(docs, question + " " + question + " " + lastQ, limit);
  onStatus("Writing…");
  return stream(cfg, [
    { role: "system", content: SYSTEM },
    ...past,
    { role: "user", content: `${scopeLine(docs)}\n\n${ctx.text}\n\n${ASK(question, ctx.mode)}` },
  ], { signal, onStatus, onDelta });
}

/* ---------- Provider calls ---------- */

const trimBase = (b) => (b || "").trim().replace(/\/+$/, "");

function headers(cfg) {
  const h = { "content-type": "application/json" };
  if (cfg.kind === "anthropic") {
    h["x-api-key"] = cfg.key;
    h["anthropic-version"] = "2023-06-01";
    h["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (cfg.key) {
    h.authorization = `Bearer ${cfg.key}`;
  }
  if (cfg.provider === "openrouter") { h["HTTP-Referer"] = globalThis.location?.origin || ""; h["X-Title"] = "Transcript"; }
  return h;
}

export class AiError extends Error {}

function networkError(cfg, e) {
  if (e.name === "AbortError") return e;
  const p = PROVIDERS[cfg.provider] || {};
  if (p.local) {
    return new AiError(`Could not reach ${p.name.replace(/ \(.*/, "")} at ${trimBase(cfg.base)}. Check that it is running` +
      (cfg.kind === "ollama" ? " and was started with OLLAMA_ORIGINS set (see settings)." : " with CORS enabled."));
  }
  return new AiError(`Could not reach ${trimBase(cfg.base) || "the server"}. Check your connection and the address. ` +
    "(Some servers do not accept requests from web pages.)");
}

async function errorFrom(r) {
  let msg = "";
  try {
    const t = await r.text();
    try { const j = JSON.parse(t); const e = Array.isArray(j) ? j[0]?.error : j.error; msg = e?.message || (typeof e === "string" ? e : "") || j.message || t; }
    catch { msg = t; }
  } catch {}
  msg = String(msg).slice(0, 300);
  if (r.status === 401 || r.status === 403) return new AiError(`The provider rejected the API key (${r.status}). ${msg}`);
  if (r.status === 404) return new AiError(`Model or address not found (404). ${msg}`);
  return new AiError(`The provider returned an error (${r.status}). ${msg}`);
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("Stopped", "AbortError")); }, { once: true });
});

// POST with retries on rate limits (free tiers hit these often).
async function post(cfg, url, body, { signal, onStatus }) {
  for (let attempt = 0; ; attempt++) {
    let r;
    try { r = await fetch(url, { method: "POST", headers: headers(cfg), body: JSON.stringify(body), signal }); }
    catch (e) { throw networkError(cfg, e); }
    if ((r.status === 429 || r.status === 503 || r.status === 529) && attempt < 4) {
      const after = Number(r.headers.get("retry-after")) || 0;
      const wait = Math.min(65, Math.max(after, 5 * 2 ** attempt));
      onStatus?.(`Rate limited by the provider, waiting ${Math.round(wait)}s…`);
      await sleep(wait * 1000, signal);
      continue;
    }
    if (!r.ok) throw await errorFrom(r);
    return r;
  }
}

export function requestFor(cfg, messages, maxTokens = OUTPUT_TOKENS) {
  const base = trimBase(cfg.base);
  if (cfg.kind === "ollama") {
    return { url: `${base}/api/chat`, body: { model: cfg.model, messages, stream: true, options: { num_ctx: cfg.ctx, temperature: 0.3 } } };
  }
  if (cfg.kind === "anthropic") {
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    return {
      url: `${base}/messages`,
      body: { model: cfg.model, max_tokens: maxTokens, system, messages: messages.filter((m) => m.role !== "system"), stream: true, temperature: 0.3 },
    };
  }
  return { url: `${base}/chat/completions`, body: { model: cfg.model, messages, stream: true, max_tokens: maxTokens, temperature: 0.3 } };
}

// Pull the text out of one streamed line, whatever the provider. Reasoning
// ("thinking") output is not part of the answer; onThink is told it is there.
export function deltaFrom(line, kind, onThink = () => {}) {
  line = line.trim();
  if (!line) return "";
  if (kind !== "ollama") {
    if (!line.startsWith("data:")) return "";
    line = line.slice(5).trim();
    if (line === "[DONE]") return "";
  }
  let j;
  try { j = JSON.parse(line); } catch { return ""; }
  if (j.error) throw new AiError(typeof j.error === "string" ? j.error : j.error.message || "The provider reported an error.");
  if (kind === "ollama") {
    if (j.message?.thinking) onThink();
    return j.message?.content || "";
  }
  if (j.type === "content_block_delta") {
    if (j.delta?.type === "thinking_delta") onThink();
    return j.delta?.text || "";
  }
  const d = j.choices?.[0]?.delta || {};
  if (d.reasoning || d.reasoning_content) onThink();
  return d.content || "";
}

export async function stream(cfg, messages, { signal, onStatus, onDelta = () => {} } = {}) {
  const { url, body } = requestFor(cfg, messages);
  const r = await post(cfg, url, body, { signal, onStatus });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "", out = "", thinking = false;
  const onThink = () => { if (!thinking && !out) { thinking = true; onStatus?.("Thinking…"); } };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const l of lines) { const d = deltaFrom(l, cfg.kind, onThink); if (d) { out += d; onDelta(out); } }
    }
    const d = deltaFrom(buf, cfg.kind, onThink); if (d) { out += d; onDelta(out); }
  } catch (e) {
    if (e.name === "AbortError" || e instanceof AiError) throw e;
    throw networkError(cfg, e);
  }
  if (!out.trim()) throw new AiError("The model returned an empty answer. Try again, or pick another model.");
  return out;
}

// Non-streamed use (notes): same request, collected. Thinking is stripped.
const complete = async (cfg, messages, opts) => stripThinking(await stream(cfg, messages, { ...opts, onDelta: () => {} }));

export async function listModels(cfg) {
  const base = trimBase(cfg.base);
  const url = cfg.kind === "ollama" ? `${base}/api/tags` : `${base}/models`;
  const h = headers(cfg); delete h["content-type"];
  let r;
  try { r = await fetch(url, { headers: h }); } catch (e) { throw networkError(cfg, e); }
  if (!r.ok) throw await errorFrom(r);
  const j = await r.json();
  if (cfg.kind === "ollama") {
    return (j.models || [])
      .filter((m) => !/bert|embed/i.test(m.details?.family || "") && !/embed|bge|minilm/i.test(m.name))
      .map((m) => m.name);
  }
  const p = PROVIDERS[cfg.provider] || {};
  const ids = (j.data || j.models || []).map((m) => String(m.id || m.name || "").replace(/^models\//, "")).filter(Boolean);
  return ids.filter((id) => !(p.avoid && p.avoid.test(id))).sort();
}

export function preferredModel(provider, models) {
  const p = PROVIDERS[provider] || {};
  return (p.prefer && models.find((m) => p.prefer.test(m))) || models[0] || "";
}

/* ---------- Rendering answers ---------- */

export function stripThinking(s) {
  return s.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").replace(/^\s+/, "");
}

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Minimal, safe Markdown: everything is escaped first, then a few constructs
// are turned back on. Timestamp tags become links; `link(n, seconds)` maps a
// tag to a URL (n is null for single-video tags) or returns "" for no link.
export function renderMarkdown(src, link) {
  src = stripThinking(src).replace(/^```(?:markdown|md)?\n([\s\S]*?)\n?```\s*$/, "$1");
  const inline = (t) => escHtml(t)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
    // Tags as asked for ([12:34], [3 · 12:34]), and bare times small models
    // write instead ("at 12:34"); `link` returns "" for times not in the video.
    .replace(/\[(?:(\d+)\s*[·•|,\-]\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\]|(?<![\w:.\/])(\d{1,2}:\d{2}(?::\d{2})?)(?![\w:])/g, (m, n, t, bare) => {
      const href = link(n ? Number(n) : null, toSeconds(t || bare));
      if (bare) return href ? `<a class="ts" href="${escHtml(href)}" target="_blank" rel="noopener">${bare}</a>` : m;
      return href ? `<a class="ts" href="${escHtml(href)}" target="_blank" rel="noopener">${n ? n + " · " : ""}${t}</a>` : `<span class="ts">${m.slice(1, -1)}</span>`;
    });
  const out = [];
  let list = null, para = [], code = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of src.split("\n")) {
    const line = raw.trimEnd();
    let m;
    if (/^\s*```/.test(line)) {
      if (code) { out.push(`<pre><code>${escHtml(code.lines.join("\n"))}</code></pre>`); code = null; }
      else { flushPara(); code = { indent: line.match(/^\s*/)[0].length, lines: [] }; }
      continue;
    }
    if (code) { code.lines.push(raw.slice(Math.min(code.indent, raw.match(/^\s*/)[0].length))); continue; }
    if (!line.trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); closeList(); continue; }
    if ((m = line.match(/^\s*#{1,6}\s+(.*)$/))) { flushPara(); closeList(); out.push(`<h4>${inline(m[1].replace(/\s*#+$/, ""))}</h4>`); continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      const kind = /^\s*\d/.test(line) ? "ol" : "ul";
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    if (list && /^\s{2,}\S/.test(raw)) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, " " + inline(line.trim()) + "</li>"); continue; }
    closeList();
    para.push(line.trim());
  }
  if (code) out.push(`<pre><code>${escHtml(code.lines.join("\n"))}</code></pre>`);
  flushPara(); closeList();
  return out.join("");
}
