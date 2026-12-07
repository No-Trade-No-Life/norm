#!/usr/bin/env python3
"""Synthesize English neural voiceover & exact timeline.json from src/data/script.json.

Usage:
  uv run --with edge-tts --with av --with numpy python3 scripts/voiceover.py
"""
import asyncio
import json
import wave
from pathlib import Path
import av
import edge_tts
import numpy as np

PROMO_DIR = Path(__file__).resolve().parents[1]
SCRIPT_PATH = PROMO_DIR / "src" / "data" / "script.json"
TIMELINE_PATH = PROMO_DIR / "src" / "data" / "timeline.json"
OUT_WAV = PROMO_DIR / "output" / "narration.wav"
OUT_MP3 = PROMO_DIR / "public" / "audio" / "narration.mp3"
TMP_CLIPS = PROMO_DIR / "output" / "clips"
SR = 48000


async def synth_one(text: str, voice: str, rate: str, pitch: str, out_mp3: Path):
    for attempt in range(5):
        try:
            comm = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
            await comm.save(str(out_mp3))
            if out_mp3.exists() and out_mp3.stat().st_size > 1000:
                return
        except Exception as exc:
            print(f"Retry {attempt + 1} for {out_mp3.name}: {exc}")
            await asyncio.sleep(1.0 * (attempt + 1))
    raise RuntimeError(f"Failed to synthesize {out_mp3.name}")


def decode_and_trim(mp3_path: Path) -> np.ndarray:
    container = av.open(str(mp3_path))
    resampler = av.AudioResampler(format="flt", layout="mono", rate=SR)
    chunks = []
    for frame in container.decode(audio=0):
        for rframe in resampler.resample(frame):
            chunks.append(rframe.to_ndarray().reshape(-1))
    for rframe in resampler.resample(None):
        chunks.append(rframe.to_ndarray().reshape(-1))
    container.close()
    pcm = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)

    idx = np.where(np.abs(pcm) > 0.008)[0]
    if len(idx) > 0:
        pcm = pcm[max(0, idx[0] - int(0.035 * SR)) : min(len(pcm), idx[-1] + int(0.080 * SR))]

    fi = min(int(0.020 * SR), len(pcm) // 4)
    fo = min(int(0.035 * SR), len(pcm) // 4)
    if fi > 1:
        pcm[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)
    if fo > 1:
        pcm[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)

    rms = float(np.sqrt(np.mean(pcm ** 2) + 1e-12))
    target_rms = 10 ** (-18.0 / 20.0)
    gain = min(target_rms / rms, 0.92 / max(float(np.max(np.abs(pcm))), 1e-6))
    return np.clip(pcm * gain, -0.95, 0.95).astype(np.float32)


async def main():
    spec = json.loads(SCRIPT_PATH.read_text(encoding="utf-8"))
    voice, rate, pitch = spec["voice"], spec["rate"], spec["pitch"]
    TMP_CLIPS.mkdir(parents=True, exist_ok=True)
    OUT_MP3.parent.mkdir(parents=True, exist_ok=True)
    OUT_WAV.parent.mkdir(parents=True, exist_ok=True)

    sem = asyncio.Semaphore(3)

    async def run_lim(cue):
        async with sem:
            await synth_one(cue["tts"], voice, rate, pitch, TMP_CLIPS / f"{cue['id']}.mp3")

    await asyncio.gather(*[run_lim(c) for a in spec["acts"] for c in a["cues"]])

    timeline_acts, timeline_cues, segments = [], [], []
    cursor = 0
    for act in spec["acts"]:
        act_start = cursor / SR
        lead = int(round(act["leadIn"] * SR))
        if lead > 0:
            segments.append(np.zeros(lead, dtype=np.float32))
            cursor += lead
        for cue in act["cues"]:
            pcm = decode_and_trim(TMP_CLIPS / f"{cue['id']}.mp3")
            c_start = cursor / SR
            segments.append(pcm)
            cursor += len(pcm)
            c_end = cursor / SR
            timeline_cues.append(
                {
                    "id": cue["id"],
                    "actId": act["id"],
                    "start": round(c_start, 3),
                    "end": round(c_end, 3),
                    "en": cue["en"],
                    "zh": cue["zh"],
                }
            )
            gap = int(round(cue["gapAfter"] * SR))
            if gap > 0:
                segments.append(np.zeros(gap, dtype=np.float32))
                cursor += gap
        timeline_acts.append(
            {
                "id": act["id"],
                "index": act["index"],
                "start": round(act_start, 3),
                "end": round(cursor / SR, 3),
                "label": act["label"],
            }
        )

    full_pcm = np.concatenate(segments)
    total_dur = round(len(full_pcm) / SR, 3)

    pcm16 = (np.clip(full_pcm, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(str(OUT_WAV), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm16.tobytes())

    out_cont = av.open(str(OUT_MP3), mode="w")
    stream = out_cont.add_stream("mp3", rate=SR)
    stream.bit_rate = 128000
    stream.layout = "mono"
    for i in range(0, len(full_pcm), 1152):
        chunk = full_pcm[i : i + 1152]
        if len(chunk) < 1152:
            chunk = np.pad(chunk, (0, 1152 - len(chunk)))
        frame = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="fltp", layout="mono")
        frame.sample_rate = SR
        for pkt in stream.encode(frame):
            out_cont.mux(pkt)
    for pkt in stream.encode():
        out_cont.mux(pkt)
    out_cont.close()

    timeline = {"duration": total_dur, "voice": voice, "rate": rate, "acts": timeline_acts, "cues": timeline_cues}
    TIMELINE_PATH.write_text(json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Synthesized {len(timeline_cues)} cues ({total_dur}s) -> {OUT_WAV}, {OUT_MP3}, {TIMELINE_PATH}")


if __name__ == "__main__":
    asyncio.run(main())
