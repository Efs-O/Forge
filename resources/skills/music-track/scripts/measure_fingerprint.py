#!/usr/bin/env python3
"""measure_fingerprint.py — optional fingerprint helper for the music-track skill.

Measures one or more audio files (librosa + numpy) and prints one JSON object
keyed by the FULL PATH you passed, so two files with the same basename never
collide. Estimates only: tempo, beat density, onset (drum-proxy) density per
10 s window, loudness range, brightness, and a chroma-based key estimate with
its runner-up.

Needs: pip install librosa numpy  (optional helper — the skill renders fine
without it).
"""

import json
import sys
import warnings

sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")

import numpy as np
import librosa

MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 5.33, 2.52, 3.66, 2.25, 5.16, 2.33, 2.88, 3.16])
MINOR = np.array([6.33, 2.23, 3.48, 2.33, 5.16, 2.53, 3.66, 2.25, 5.16, 2.33, 2.88, 3.16])
NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def corr(a, b):
    c = np.corrcoef(a, b)[0, 1]
    return 0.0 if np.isnan(c) else float(c)


def key_estimate(chroma_mean):
    results = []
    for i in range(12):
        # Shift chroma LEFT by i so pitch class NOTES[i] aligns with tonic index 0.
        roll = np.roll(chroma_mean, -i)
        results.append((corr(roll, MAJOR), f"{NOTES[i]} major"))
        results.append((corr(roll, MINOR), f"{NOTES[i]} minor"))
    results.sort(reverse=True)
    return {
        "top": results[0][1],
        "top_score": round(results[0][0], 3),
        "second": results[1][1],
        "second_score": round(results[1][0], 3),
    }


def measure(path):
    y, sr = librosa.load(path, sr=22050)
    dur = librosa.get_duration(y=y, sr=sr)
    if dur <= 0:
        raise ValueError(f"Audio file has zero duration: {path}")
    tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
    tempo = float(np.atleast_1d(tempo)[0])
    onset_env = librosa.onset.onset_strength(y=y, sr=sr)
    win_s = 10.0
    fps = len(onset_env) / dur
    counts = []
    thr = np.median(onset_env) + np.std(onset_env)
    for start in np.arange(0, dur - 4.9, win_s):
        idx0, idx1 = int(start * fps), int((start + win_s) * fps)
        seg = onset_env[idx0:idx1]
        counts.append(int((seg > thr).sum()))
    if not counts:
        # A file shorter than one window has no per-window density to report.
        counts = [0]
    rms = librosa.feature.rms(y=y)[0]
    db = librosa.amplitude_to_db(rms, ref=max(float(np.max(rms)), 1e-12))
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr).mean(axis=1)
    cent = librosa.feature.spectral_centroid(y=y, sr=sr)[0]
    return {
        "duration_s": round(dur, 1),
        "tempo_bpm": round(tempo, 1),
        "beats_per_min": round(len(beats) / dur * 60, 1),
        "onset_counts_per_10s": counts,
        "onset_mean_per_10s": round(float(np.mean(counts)), 1),
        "onset_std": round(float(np.std(counts)), 1),
        "onset_max": int(max(counts)),
        "rms_db_range_p95_p10": round(float(np.percentile(db, 95) - np.percentile(db, 10)), 1),
        "centroid_mean_hz": int(cent.mean()),
        "key": key_estimate(chroma),
    }


def main(argv=None):
    paths = list(sys.argv[1:] if argv is None else argv)
    if not paths:
        print("usage: measure_fingerprint.py <audio-file> [more files...]", file=sys.stderr)
        return 2
    out = {}
    for f in paths:
        # Key by the full path passed, never the basename: two same-named files
        # in different folders must stay two entries.
        out[f] = measure(f)
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())