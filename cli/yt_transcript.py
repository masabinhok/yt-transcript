"""
YouTube transcript fetcher.

Paste a YouTube link, get the transcript as plain text.
It is also saved to a .txt file and copied to your clipboard (if possible),
so you can paste it straight into Claude.

Setup (one time):
    pip install youtube-transcript-api

Run:
    python yt_transcript.py                 (then paste links one by one)
    python yt_transcript.py <link>          (one video)
    python yt_transcript.py <link> --times  (keep [mm:ss] timestamps)
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

try:
    from youtube_transcript_api import YouTubeTranscriptApi
    from youtube_transcript_api import (
        TranscriptsDisabled, NoTranscriptFound, VideoUnavailable,
        RequestBlocked, CouldNotRetrieveTranscript,
    )
except ImportError:
    sys.exit("Missing library. Run this first:  pip install youtube-transcript-api")

OUT_DIR = Path("transcripts")


def get_video_id(link: str) -> str | None:
    """Find the 11-character video id in any kind of YouTube link."""
    link = link.strip()
    if re.fullmatch(r"[\w-]{11}", link):
        return link
    m = re.search(r"(?:v=|youtu\.be/|shorts/|embed/|live/)([\w-]{11})", link)
    return m.group(1) if m else None


def fetch(video_id: str, with_times: bool) -> str:
    api = YouTubeTranscriptApi()
    tlist = api.list(video_id)
    try:
        t = tlist.find_transcript(["en", "en-US", "en-GB"])
    except NoTranscriptFound:
        t = next(iter(tlist))  # first available language
        if t.is_translatable:
            try:
                t = t.translate("en")
            except Exception:
                pass
    lines = []
    for s in t.fetch():
        text = s.text.replace("\n", " ").strip()
        if not text:
            continue
        if with_times:
            mm, ss = divmod(int(s.start), 60)
            lines.append(f"[{mm:02d}:{ss:02d}] {text}")
        else:
            lines.append(text)
    body = "\n".join(lines) if with_times else " ".join(lines)
    return f"(Transcript language: {t.language})\n\n{body}"


def copy_to_clipboard(text: str) -> bool:
    for cmd in (["pbcopy"], ["clip"], ["wl-copy"], ["xclip", "-selection", "clipboard"]):
        try:
            subprocess.run(cmd, input=text.encode("utf-16" if cmd == ["clip"] else "utf-8"),
                           check=True, capture_output=True)
            return True
        except Exception:
            continue
    return False


def handle(link: str, with_times: bool) -> None:
    vid = get_video_id(link)
    if not vid:
        print("That does not look like a YouTube link. Try again.\n")
        return
    print(f"Fetching transcript for {vid} ...")
    try:
        text = fetch(vid, with_times)
    except TranscriptsDisabled:
        print("This video has no captions, so there is no transcript.\n"); return
    except VideoUnavailable:
        print("Video not found or private.\n"); return
    except RequestBlocked:
        print("YouTube blocked the request (common on cloud/VPN networks). "
              "Try from home Wi-Fi or mobile hotspot.\n"); return
    except CouldNotRetrieveTranscript as e:
        print(f"Could not get transcript: {type(e).__name__}\n"); return
    except Exception as e:
        print(f"Network problem, could not reach YouTube ({type(e).__name__}). "
              "Check your internet and try again.\n"); return

    OUT_DIR.mkdir(exist_ok=True)
    path = OUT_DIR / f"{vid}.txt"
    path.write_text(f"Video: https://www.youtube.com/watch?v={vid}\n{text}\n", encoding="utf-8")
    copied = copy_to_clipboard(text)
    print(text[:500] + (" ..." if len(text) > 500 else ""))
    print(f"\nSaved to {path.resolve()}")
    print("Copied to clipboard. Paste it into Claude.\n" if copied
          else "(Could not copy to clipboard; open the file above.)\n")


def main() -> None:
    args = sys.argv[1:]
    with_times = "--times" in args
    links = [a for a in args if a != "--times"]
    if links:
        for link in links:
            handle(link, with_times)
        return
    print("Paste a YouTube link and press Enter (empty line to quit).")
    while True:
        try:
            link = input("> ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not link:
            break
        handle(link, with_times)


if __name__ == "__main__":
    main()
