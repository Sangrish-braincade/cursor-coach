"""
Whisper local STT sidecar. Loads `small` model once, then loops on stdin:
each line is a path to an audio file; transcription is printed as one line of JSON.

Protocol (line-delimited JSON over stdio):
  IN:  {"audio_path": "C:/tmp/clip.webm"}
  OUT: {"text": "How do I export this as PDF?", "duration_ms": 312}
  ERR: {"error": "..."}

Run with --prefetch to download the model and exit (used at install time).
"""
import json
import sys
import time
from pathlib import Path

try:
    from faster_whisper import WhisperModel
except ImportError:
    print(json.dumps({"error": "faster-whisper not installed. Run: pip install faster-whisper"}), flush=True)
    sys.exit(1)


def log(msg):
    print(json.dumps({"log": msg}), flush=True)


MODEL_SIZE = "small.en"


def prefetch():
    """Download model weights so first launch is instant."""
    print(f"[cursor-coach] prefetching whisper '{MODEL_SIZE}' (~480 MB)...", flush=True)
    t0 = time.time()
    WhisperModel(MODEL_SIZE, device="auto", compute_type="int8")
    print(f"[cursor-coach] model ready ({time.time() - t0:.1f}s)", flush=True)


def main():
    if "--prefetch" in sys.argv:
        prefetch()
        return

    log(f"loading whisper {MODEL_SIZE}...")
    # int8 keeps it CPU-friendly; bumps to GPU automatically if cuda available
    model = WhisperModel(MODEL_SIZE, device="auto", compute_type="int8")
    log("ready")

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            print(json.dumps({"error": f"bad json: {e}"}), flush=True)
            continue

        audio_path = req.get("audio_path")
        if not audio_path or not Path(audio_path).exists():
            print(json.dumps({"error": f"audio not found: {audio_path}"}), flush=True)
            continue

        try:
            t0 = time.time()
            segments, info = model.transcribe(audio_path, beam_size=1, language="en")
            text = " ".join(seg.text.strip() for seg in segments).strip()
            dur_ms = int((time.time() - t0) * 1000)
            print(json.dumps({"text": text, "duration_ms": dur_ms}), flush=True)
        except Exception as e:
            print(json.dumps({"error": str(e)}), flush=True)


if __name__ == "__main__":
    main()
