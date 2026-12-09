import { test } from "node:test";
import assert from "node:assert/strict";
import { getVideoId, getPlaylistId, parseDuration, parsePlaylistPage, parseXml, pickTrack } from "../src/worker.js";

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

test("getPlaylistId finds the list in playlist and watch links", () => {
  const id = "PL4cUxeGkcC9jLYyp2Aoh6hcWuxFDX6PBJ";
  assert.equal(getPlaylistId(`https://www.youtube.com/playlist?list=${id}`), id);
  assert.equal(getPlaylistId(`https://youtube.com/watch?v=dQw4w9WgXcQ&list=${id}&index=3`), id);
  assert.equal(getPlaylistId(id), id);
  assert.equal(getPlaylistId("https://youtu.be/dQw4w9WgXcQ"), null);
  assert.equal(getPlaylistId("dQw4w9WgXcQ"), null);
});

test("parseDuration", () => {
  assert.equal(parseDuration("1:30"), 90);
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration("LIVE"), 0);
});

test("parsePlaylistPage reads both item formats and the next-page token", () => {
  const data = {
    contents: [
      { playlistVideoRenderer: { videoId: "aaaaaaaaaaa", title: { runs: [{ text: "Old" }] }, lengthSeconds: "61" } },
      { lockupViewModel: {
        contentId: "bbbbbbbbbbb", contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
        contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: "2:05" } }] } }] } },
        metadata: { lockupMetadataViewModel: { title: { content: "New" } } },
      } },
      { lockupViewModel: { contentId: "PLzzzzzzzzzz", contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST" } },
      { continuationItemViewModel: { continuationCommand: { innertubeCommand: { continuationCommand: { token: "TOK" } } } } },
    ],
  };
  const p = parsePlaylistPage(data);
  assert.deepEqual(p.videos.map((v) => [v.id, v.title, v.lengthSeconds]), [["aaaaaaaaaaa", "Old", 61], ["bbbbbbbbbbb", "New", 125]]);
  assert.equal(p.next, "TOK");
});
