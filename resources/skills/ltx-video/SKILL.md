---
name: ltx-video
description: LTX-2.5 and MiniMax H3-only rules for generate_video. Load only when the configured video engine is LTX-2.5 or MiniMax H3.
requires_tools: generate_video
---

# LTX-2.5 video

Only for the LTX-2.5 and MiniMax H3 video engines. If the configured engines are
different, skip this skill.

- Pass `engine` only when the user names an engine; otherwise omit it and use
  the default the tool names. Never pick an engine from engine order or because
  it "might look better". If the named engine is not configured, report the
  tool's setup message instead of switching. When the tool says no default
  engine is configured, name the configured one instead of omitting `engine`.
- Use the configured defaults for length, size and frame rate unless the user
  chooses otherwise. Ask before changing them when the request does not make
  the choice clear.
- For LTX-2.5 both width and height must be multiples of 64. Round a requested
  size to the nearest multiple of 64 and tell the user, rather than letting the
  tool refuse.
- LTX-2.5 refuses a duration and frame rate whose duration times fps is not a
  multiple of 8, because the frame count is that plus one. At 24 fps any whole
  number of seconds works; at 30 fps use multiples of 4 seconds.
- Write the prompt as visible motion plus camera behavior; the still (given or
  made first) fixes the subject and framing.
