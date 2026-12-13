---
name: music-track
description: Plan a local music track with the user, then render it with generate_music.
requires_tools: generate_music
---

# Music track

Use `ask_user` to ask about the style and lyrics before calling
`generate_music`. Do not start a render in an unattended turn.

1. Ask for genre, mood, instruments and arrangement, and ask which lyrics
   choice they want: their own words (`user`), new words drafted by the agent
   (`agent`), or no lyrics (`none`). Use the request's source audio duration as
   the default length when available; otherwise the configured duration applies.
   Do not ask for a tempo, a key or a time signature. Choose `bpm`, `key` and
   `time_signature` yourself from the user's words (fast and dark → `bpm: 150`,
   `key: "D minor"`; a waltz → `time_signature: "3"`), let a value the user
   named outright win, and leave a field out when nothing hints at it, so the
   engine decides.
2. For `user`, ask for the lyrics file path. For `agent`, draft original lyrics,
   save them to a workspace file with `write_file`, show the complete text to
   the user, and wait for explicit approval before calling `generate_music`.
   Pass the approved file as `lyrics_path`. For `none`, do not create a lyrics
   file and use `lyrics: "none"`.
3. If the request includes an audio path, pass it as `source_audio_path`. This
   runs the configured analysis engine first; it uses the description and
   duration to guide a new track. It is not a cover, audio-to-audio edit,
   transcription, or voice clone. Do not present guessed lyric fragments as a
   transcript. If analysis is unavailable, explain that and ask whether the user
   wants to continue with a style prompt and `analyze: false`; do not invent
   analysis text or lyric text.
4. The tool routes lyrics modes to the configured engine for words or
   instrumentals. Use the engine the tool names for words. The tool already
   passes BPM and key from audio analysis, labelled as estimates; a `bpm`,
   `key` or `time_signature` you sent overrides them. Keep any BPM or key
   returned by audio analysis labelled as estimates when you mention it. Do not
   silently change the lyrics choice to fit an engine.
5. Confirm the user's style and lyrics choices before the call. The render runs
   in the background and may unload the chat model from its GPU. When it ends,
   report the output and invite the user to listen; duration and silence checks
   are technical checks, not a judgment of musical quality.

Use the tools directly. Do not run adapters or model programs through `shell`.
If a skill for the configured engine exists, load it first. The helpers below
are plain scripts, not model programs, so running those through `shell` is fine.

## Optional reference helpers

Each one is optional; every render works without them.

- **Fetch** (`yt-dlp`): when the user gives a video link instead of an audio
  file, fetch the audio first with `yt-dlp`, then pass the downloaded file as
  `source_audio_path`.
- **Fingerprint**: run
  `python resources/skills/music-track/scripts/measure_fingerprint.py <audio>`
  (needs `librosa` and `numpy`) for measured duration, tempo, onset density per
  10 s, loudness range, brightness and a key estimate. Use it to choose
  `bpm`/`key` and to compare takes objectively; its numbers are estimates.
- **Stems** (`Demucs`): separates vocals/drums/bass from a reference. The
  heavy one (torch plus a GPU minute or more); reach for it only when the user
  asks for stems.

## Caption practice

- Trust the analysis engine for structure, dynamics and instrumentation facts.
  Its genre and mood reads can be wrong; for style words, identity and artist
  reference, look the source up (a web search or the user's own words) instead
  of trusting the analyzer's genre label.
- A bare `bpm` tag moves the grid, not the feel. Perceived pace and density are
  set by caption words: "fast driving breakbeat with double-time hi-hats,
  urgent energetic pace" raised onset density ~60% at an unchanged grid. To
  change how a track feels, edit the caption words, not just the tempo.
- Long tracks: arc prompts are officially blessed — "set a realistic duration
  that fits what you're describing". Describe the arc (intro → build → peak →
  outro) in the caption instead of hoping one static mood carries 3+ minutes.

## Seed lottery

The instrumental engine follows a prompt loosely: identical prompt and settings
still land as different songs. The seed lottery is a necessity, not a habit —
for a track that matters, render 2+ takes (or re-render) and let the user pick.
The `seed` field pins the starting noise: seed + prompt + seconds reproduce a
song exactly; changing any one re-rolls everything downstream. To A/B one
caption word, keep the seed fixed from a previous take so the drift is
attributable to that word.

## Cover scope

The singing engine's cover workflow is trustworthy only for its home turf:
guitar/vocal folk-rock sources. For electronic sources it reinterprets toward
its training center even at strength 0.9; use the SA3 analysis-guided path
(`source_audio_path` + `analyze`) instead.

## Edit modes

Instrumental only, on the engine that supports edit modes; refused elsewhere and
with lyrics.

- **Continuation/inpainting**: `init_audio_path` with `mask_start_seconds` /
  `mask_end_seconds` regenerates only that region and preserves the rest. With
  no mask bounds the edit continues past the source end — the official answer
  to "hold this style for 5 minutes". Chains past the per-call cap.
- **Whole-track variation (audio-to-audio)**: `init_audio_path` with `denoise`
  and NO mask bounds. `0.8` is the recommended value; lower stays closer to the
  source. Mask bounds together with `denoise` are refused as ambiguous.

## Tone (eq)

Optional `eq` on the engine that supports edit modes, all its modes:
`"bright"` (high shelf +3 dB at 5 kHz — the recommended pick) or `"warm"`
(low shelf +2 dB at 100 Hz). Absent means off and every existing render stays
byte-identical. Ask the user which fit they want; never default it silently.

## Naming and delivery

Pass `label` when the user names the track: the run then lands as
`<label>.flac` / `<label>.mp3` in the run folder instead of `track.*`. When no
label is used and you send the file yourself with `send_file`, copy/rename it
to a descriptive name BEFORE `send_file`, so the remote chat and the disk do not
both show `track.mp3`. The tool queues the finished track to a chat that is
bound to the user's remote chat; if your own chat is not bound — worker chats
usually are not — nothing arrives and you must `send_file` it yourself. When
auto-delivery does reach a bound chat, do not also `send_file` the same file.