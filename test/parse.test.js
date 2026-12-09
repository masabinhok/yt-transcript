import { test } from "node:test";
import assert from "node:assert/strict";
import { getVideoId, parseXml, pickTrack } from "../src/worker.js";

test("getVideoId handles common link shapes", () => {
  for (const l of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s",
    "https://youtu.be/dQw4w9WgXcQ?si=abc",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://m.youtube.com/embed/dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
  ]) assert.equal(getVideoId(l), "dQw4w9WgXcQ");
  assert.equal(getVideoId("hello"), null);
});

test("parseXml decodes entities and drops empty lines", () => {
  const xml = `<?xml version="1.0"?><transcript><text start="0.5" dur="2">It&amp;#39;s a &lt;b&gt;Delta&lt;/b&gt; table</text><text start="3" dur="1"></text><text start="4.2" dur="1">Spark &amp;amp; SQL</text></transcript>`;
  assert.deepEqual(parseXml(xml), [
    { s: 0.5, t: "It's a Delta table" },
    { s: 4.2, t: "Spark & SQL" },
  ]);
});

test("pickTrack tells manual and auto tracks of the same language apart", () => {
  const tracks = [
    { id: "a.en", code: "en", auto: true },
    { id: "en", code: "en", auto: false },
    { id: "de-DE", code: "de-DE", auto: false },
  ];
  assert.equal(pickTrack(tracks, "a.en").id, "a.en");
  assert.equal(pickTrack(tracks, "en").id, "en");
  assert.equal(pickTrack(tracks, "de-DE").id, "de-DE");
  assert.equal(pickTrack(tracks, "").id, "en");
  assert.equal(pickTrack([{ id: "a.en", code: "en", auto: true }], "").id, "a.en");
  assert.equal(pickTrack([{ id: "fr", code: "fr", auto: false }], "xx").id, "fr");
});
