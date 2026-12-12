---
name: ace-stable-audio-music
description: ACE-Step and Stable Audio 3-only rules for generate_music. Load only when the configured music engines are ACE-Step or Stable Audio 3.
requires_tools: generate_music
---

# ACE-Step / Stable Audio music

Only for the ACE-Step and Stable Audio 3 music engines and the Music Flamingo
analyzer. If the configured engines are different, skip this skill.

- The lyrics choice routes the engine: `user`, `agent` and `analysis` go to the
  ACE-Step engine (it can sing); `none` goes to Stable Audio 3 (instrumental
  only). Stable Audio refuses any other lyrics mode; ACE-Step with `none`
  renders an instrumental. Never change the user's lyrics choice to fit an
  engine.
- ACE-Step takes `bpm`, `key` and `time_signature` as real settings, not caption
  text: `C minor` in the style line alone does not set its key. A field you
  leave out is left to ACE-Step. `key` must be a note letter, an optional `#`
  or `b`, then the word `major` or `minor` (`Am` is refused). Stable Audio 3 has
  no such settings, so the tool writes whatever you sent into the end of the
  prompt and reports that it did.
- ACE-Step takes a style caption of at most 512 characters and refuses a longer
  style; only a replicated caption is trimmed, at that same limit. Stable Audio
  has no caption length ceiling.
- With `replicate: true`, ACE-Step gets the analyzer caption unchanged apart
  from the 512-character trim, and reports any trim. Stable Audio removes
  vocal-related sentences and appends "instrumental music throughout"; every
  removed sentence is reported, so pass that on to the user.
- A Music Flamingo analysis is an estimate, not a transcript. Its lyric text is
  a partial hearing: never present it as the song's real lyrics. Keep its BPM
  and key labelled as estimates.
