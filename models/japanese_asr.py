"""Offline ASR-Mac ja-t3-160 adapter. All offsets are relative to the requested PCM interval."""
import json
import sys
import unicodedata
import wave

import numpy as np

RATE = 16000
HOP = RATE // 50


def cut_at_pause(audio, earliest, latest):
    """Cut at a quiet 200 ms interval without dropping or duplicating samples."""
    part = audio[earliest:latest]
    energy = np.mean(part[:len(part) // HOP * HOP].reshape(-1, HOP) ** 2, axis=1)
    if len(energy) < 10:
        return (earliest + latest) // 2
    smooth = np.convolve(energy, np.ones(10), mode="valid")
    return earliest + (len(smooth) - 1 - int(np.argmin(smooth[::-1])) + 5) * HOP


def load_engine(req):
    if req["backend"] == "mlx":
        from mlx_qwen3_asr import Session
        from mlx_qwen3_asr.forced_aligner import ForcedAligner

        session = Session(model=req["model"])
        aligner = ForcedAligner(req["aligner"]) if req.get("aligner") else None

        def recognize(samples):
            result = session.transcribe(samples, language="Japanese", context=req.get("context", ""),
                                        max_new_tokens=512)
            return result.text.strip(), result.truncated

        return recognize, aligner

    import torch
    from qwen_asr import Qwen3ASRModel

    torch.set_num_threads(min(torch.get_num_threads(), 6))
    session = Qwen3ASRModel.from_pretrained(
        req["model"], dtype=torch.float32, device_map="cpu", local_files_only=True,
        attn_implementation="sdpa", max_inference_batch_size=1, max_new_tokens=4096,
    )

    def recognize(samples):
        with torch.inference_mode():
            result = session.transcribe(audio=(samples, RATE), language="Japanese", context=req.get("context", ""))
        return result[0].text.strip(), False

    return recognize, None


def timed_lines(text, alignment, start, end):
    """Use the original characters (including punctuation) and the aligner's word boundaries."""
    normalized = unicodedata.normalize("NFKC", text).casefold()
    if len(normalized) != len(text):
        return []
    tokens = []
    offset = 0
    for word in alignment:
        term = unicodedata.normalize("NFKC", word.text).casefold()
        idx = normalized.find(term, offset)
        if idx < 0 or not term:
            continue
        offset = idx + len(term)
        a = max(start, start + word.start_time)
        b = min(end, start + word.end_time)
        if a < b and (not tokens or a >= tokens[-1][2]):
            tokens.append((idx, a, b))
    if not tokens or len(tokens) * 2 < len(alignment):
        return []
    lines, words = [], []
    for i, (pos, a, b) in enumerate(tokens):
        last = i + 1 == len(tokens)
        stop = len(text) if last else tokens[i + 1][0]
        part = text[pos if i else 0:stop]
        words.append({"word": part, "start": a, "end": b})
        if (last or tokens[i + 1][1] - b >= .65 or part.rstrip().endswith(("。", "？", "！", "?", "!"))
                or b - words[0]["start"] >= 10):
            lines.append({"start": words[0]["start"], "end": b,
                          "text": "".join(w["word"] for w in words).strip(), "words": words})
            words = []
    return lines


def run(req):
    recognize, aligner = load_engine(req)
    segments = []
    fallback = 0

    def decode(samples, at):
        nonlocal fallback
        if not len(samples) or np.max(np.abs(samples)) < .002:
            return
        text, truncated = recognize(samples)
        if truncated:
            if len(samples) < 2 * RATE:
                raise ValueError("ASR token limit reached even on a short interval")
            split = cut_at_pause(samples, len(samples) * 2 // 5, len(samples) * 3 // 5)
            decode(samples[:split], at)
            decode(samples[split:], at + split)
            return
        if not text:
            return
        start, end = at / RATE, (at + len(samples)) / RATE
        lines = []
        if aligner:
            lines = timed_lines(text, aligner.align(samples, text, "Japanese"), start, end)
        if not lines:
            fallback += 1
            lines = [{"start": start, "end": end, "text": text}]
        segments.extend(lines)

    with wave.open(req["path"], "rb") as src:
        if (src.getframerate(), src.getnchannels(), src.getsampwidth()) != (RATE, 1, 2):
            raise ValueError("Expected mono 16 kHz PCM16")
        first = round(req["startUs"] * RATE / 1e6)
        limit = min(src.getnframes(), round(req["endUs"] * RATE / 1e6))
        current = first
        while current < limit:
            src.setpos(current)
            length = min(limit - current, (28 if aligner else 12) * RATE)
            samples = np.frombuffer(src.readframes(length), dtype="<i2").astype(np.float32) / 32768
            if len(samples) != length:
                raise ValueError("Incomplete WAV data")
            if current + length < limit:
                length = cut_at_pause(samples, length * 2 // 3, length)
            decode(samples[:length], current - first)
            current += length
            print("KI_ASR", current - first, limit - first, file=sys.stderr, flush=True)
    return {"segments": segments, "fallback": fallback}


if __name__ == "__main__":
    print("KI_JSON " + json.dumps(run(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
