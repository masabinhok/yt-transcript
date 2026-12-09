# Transcript: YouTube to clean text

Paste a YouTube link (a video or a whole playlist), get the full transcript as clean text. Read it, search it, copy it, download it, or copy it with a ready-made prompt for your AI assistant.

Live: https://transcript.sabinshrestha3.com.np

## Features

- Works with `watch?v=`, `youtu.be`, Shorts, embed and live links
- Playlists: list every video, open any one, or fetch them all and copy or download them as one file
- Paragraph view or timestamp view (timestamps link to that moment in the video)
- Search inside the transcript
- Pick another caption language when the video has more than one
- Copy, "Copy for AI" (adds a short prompt), and download as `.txt`
- **Ask AI**: summarize a video or a whole playlist, or ask questions about it, with your own model (bring your own key). Answers link to the exact moment in the video
- Recent videos remembered in your browser
- Share a result: `https://transcript.sabinshrestha3.com.np/?v=VIDEO_ID` or `?list=PLAYLIST_ID`

## How it works

Browsers can't read YouTube captions directly (CORS), so a tiny
[Cloudflare Worker](src/worker.js) does it server-side:

1. Loads the watch page to get YouTube's public API key
2. Asks the player API for the caption tracks
3. Downloads the chosen track and turns it into plain text

For playlists it reads the video list from YouTube's browse API, page by page
(up to about 3,000 videos); the page then fetches each transcript, three at a time.
YouTube Mixes (`list=RD…`) are made per viewer and can't be read.

Transcripts are cached for a day, playlists for an hour. The UI is one static file: [public/index.html](public/index.html).

## Ask AI (bring your own model)

The AI features run entirely in the visitor's browser ([public/ai.js](public/ai.js)).
The visitor picks a provider in the settings panel and the browser calls it
directly; the key is kept in `localStorage` and never reaches this site's Worker.

| Provider | Cost | Notes |
| --- | --- | --- |
| Ollama | free, local | start it with `OLLAMA_ORIGINS="https://your-site" ollama serve` |
| LM Studio | free, local | turn on "Enable CORS" in its server settings |
| Google Gemini | free key | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| Groq | free key | small per-minute limits; long videos are read in parts with pauses |
| OpenRouter | free models | models ending in `:free` |
| OpenAI, Anthropic | paid key | |
| Other | | any OpenAI-compatible server that allows browser requests |

Local models need Chrome, Edge or Firefox; Safari blocks web pages from calling `localhost`.

How it works:

- Transcripts are cut into blocks of about a minute, each tagged with where it
  starts (`[12:34]`, or `[3 · 12:34]` for video 3 of a playlist). The model is
  asked to cite those tags, and the page turns them into links to that moment.
- **Summaries** send the whole transcript when it fits the model's context size.
  Longer videos and playlists are read in parts; the model writes notes on each
  part, then summarizes the notes.
- **Questions** send the whole transcript when it fits; otherwise the blocks
  that best match the question (BM25 keyword search, in the browser) are sent.
  Earlier questions in the conversation are included for follow-ups.

## Run locally

```bash
npm install
npm run dev     # http://localhost:8787
npm test
```

## Deploy (Cloudflare)

```bash
npx wrangler login
npm run deploy
```

Change the `routes` entry in `wrangler.jsonc` to your own domain (the domain's DNS must be on Cloudflare), or remove it to use the free `*.workers.dev` URL.

## Home relay (when YouTube blocks Cloudflare)

YouTube often blocks requests from cloud servers. To get around that without
any third-party service, run [relay/server.js](relay/server.js) on a computer
at home and expose it with a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/).
The Worker then asks the relay, which fetches from your home connection.
If the relay is offline, the Worker falls back to fetching directly.

```bash
# on the home machine
echo "RELAY_SECRET=$(openssl rand -hex 32)" > ~/.config/yt-transcript-relay.env
set -a; . ~/.config/yt-transcript-relay.env; set +a
node relay/server.js                         # listens on 127.0.0.1:8788

cloudflared tunnel login
cloudflared tunnel create yt-transcript-relay
cloudflared tunnel route dns yt-transcript-relay relay.example.com
cloudflared tunnel run --url http://127.0.0.1:8788 yt-transcript-relay

# tell the Worker about it
npx wrangler secret put RELAY_URL            # https://relay.example.com
npx wrangler secret put RELAY_SECRET         # same value as above
```

Run both `node relay/server.js` and `cloudflared` as services (e.g. systemd
user units) so they survive reboots.

## Command line version

No server needed, runs on your own internet:

```bash
pip install youtube-transcript-api
python cli/yt_transcript.py                # paste links one by one
python cli/yt_transcript.py <link> --times # keep timestamps
```

It saves each transcript to `transcripts/<id>.txt` and copies it to your clipboard.

## Limits

- Only videos with captions (auto-generated captions count).
- Age-restricted and private videos don't work.
- YouTube often blocks requests from cloud servers. Use the home relay above, or the command line version.
- Uses YouTube's unofficial endpoints, so it may break if YouTube changes them.

## License

MIT
