import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toBlocks, packDocs, selectContext, search, buildIndex, tokenize,
  renderMarkdown, deltaFrom, requestFor, budgetChars, stripThinking, preferredModel,
} from "../public/ai.js";

const video = (id, n, lines) => ({
  videoId: id, title: "T" + id, author: "A",
  segments: lines.map((t, i) => ({ s: i * 20, t })),
});
const doc = (d, n = null) => ({ n, title: d.title, author: d.author, videoId: d.videoId, blocks: toBlocks(d, n) });

test("toBlocks groups captions into tagged blocks of about a minute", () => {
  const d = video("x", null, Array.from({ length: 9 }, (_, i) => `line ${i}`));
  const b = toBlocks(d);
  assert.deepEqual(b.map((x) => x.tag), ["[0:00]", "[1:20]", "[2:40]"]);
  assert.equal(toBlocks(d, 3)[1].tag, "[3 · 1:20]");
});

test("packDocs keeps pieces under the limit and splits long videos", () => {
  const long = doc(video("a", null, Array.from({ length: 200 }, (_, i) => "word ".repeat(20) + i)));
  const short = [doc(video("b", null, ["hi"]), 1), doc(video("c", null, ["yo"]), 2)];
  const pieces = packDocs([long], 3000);
  assert.ok(pieces.length > 3);
  for (const p of pieces) assert.ok(p.length <= 3000, p.length);
  assert.match(pieces[0], /\(part 1 of \d+\)/);
  assert.equal(packDocs(short, 3000).length, 1); // short videos share a piece
});

test("BM25 search ranks the block that mentions the query", () => {
  const blocks = [{ text: "we talk about cats and dogs" }, { text: "installing flutter on windows needs git" }, { text: "the weather today" }];
  const r = search(buildIndex(blocks), "How do I install Flutter?");
  assert.equal(r[0].i, 1);
  assert.deepEqual(tokenize("The Cats are installing"), ["cat", "installing"]);
});

test("selectContext sends everything when it fits, else the best matches", () => {
  const lines = Array.from({ length: 120 }, (_, i) => (i === 70 ? "the secret password is banana" : "filler sentence number " + i + " about nothing much at all"));
  const d = [doc(video("v", null, lines))];
  assert.equal(selectContext(d, "anything", 1e6).mode, "all");
  const c = selectContext(d, "what is the secret password?", 1500);
  assert.equal(c.mode, "search");
  assert.match(c.text, /banana/);
  assert.ok(c.text.length < 1800);
  assert.equal(selectContext(d, "zzzz", 1500).mode, "spread");
});

test("renderMarkdown escapes HTML and links timestamp tags", () => {
  const link = (n, s) => `https://y/${n ?? "v"}?t=${s}`;
  const html = renderMarkdown("### Key points\n- **Bold** <script>x</script> [1:05]\n- in video 2 [2 · 0:30]\n\nDone.", link);
  assert.match(html, /<h4>Key points<\/h4>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /href="https:\/\/y\/v\?t=65"/);
  assert.match(html, /href="https:\/\/y\/2\?t=30"/);
  const bare = renderMarkdown("He says so at 0:34 and 1:14. Version 3.10:5 and 99:00 stay.", (n, s) => (s < 3600 && s !== 5940 ? `https://y/v?t=${s}` : ""));
  assert.equal((bare.match(/<a /g) || []).length, 2);
  assert.match(bare, /99:00 stay/);
  assert.doesNotMatch(renderMarkdown("a\n\n---\n\nb", link), /---/);
  assert.match(renderMarkdown("```sh\nflutter doctor\n```", link), /<pre><code>flutter doctor<\/code><\/pre>/);
  assert.equal(stripThinking("<think>hmm</think>\nAnswer"), "Answer");
  assert.equal(stripThinking("<think>still going"), "");
});

test("deltaFrom reads OpenAI, Anthropic and Ollama stream lines", () => {
  assert.equal(deltaFrom('data: {"choices":[{"delta":{"content":"Hi"}}]}', "openai"), "Hi");
  assert.equal(deltaFrom("data: [DONE]", "openai"), "");
  assert.equal(deltaFrom('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Yo"}}', "anthropic"), "Yo");
  assert.equal(deltaFrom('{"message":{"content":"Ok"},"done":false}', "ollama"), "Ok");
  assert.throws(() => deltaFrom('data: {"error":{"message":"bad key"}}', "openai"), /bad key/);
  let thought = 0;
  assert.equal(deltaFrom('{"message":{"content":"","thinking":"hmm"}}', "ollama", () => thought++), "");
  assert.equal(deltaFrom('data: {"choices":[{"delta":{"reasoning":"hmm"}}]}', "openai", () => thought++), "");
  assert.equal(thought, 2);
});

test("requestFor builds each provider's request", () => {
  const msgs = [{ role: "system", content: "S" }, { role: "user", content: "U" }];
  const o = requestFor({ kind: "ollama", base: "http://localhost:11434/", model: "m", ctx: 8192 }, msgs);
  assert.equal(o.url, "http://localhost:11434/api/chat");
  assert.equal(o.body.options.num_ctx, 8192);
  const a = requestFor({ kind: "anthropic", base: "https://api.anthropic.com/v1", model: "m", ctx: 1 }, msgs);
  assert.equal(a.body.system, "S");
  assert.deepEqual(a.body.messages, [{ role: "user", content: "U" }]);
  assert.equal(requestFor({ kind: "openai", base: "https://x/v1", model: "m" }, msgs).url, "https://x/v1/chat/completions");
  assert.ok(budgetChars(8192) > 15000);
  assert.equal(preferredModel("openrouter", ["a/b", "c/d:free"]), "c/d:free");
});
