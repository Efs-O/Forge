---
name: qwen-image
description: Qwen-Image-only rules for local renders and reference-path edits with generate_image. Load only when the configured image backend is Qwen-Image.
requires_tools: generate_image
---

# Qwen-Image

Only for the Qwen-Image image backend. If the configured backend is a different
model, skip this skill.

- A local Qwen-Image render can take minutes per image. Tell the user to expect
  a long wait before a multi-image or multi-variation run.
- Reference images are PNG, JPEG, GIF, BMP or WEBP. A HEIC or TIFF phone photo
  must be converted first.
- With `reference_paths`, Qwen-Image usually keeps the first image as the base.
  Put the picture to be edited first.
- For an edit, describe the change to picture 1, for example "Replace the man in
  picture 1 with the man from picture 2", and name what should carry over and
  what should stay.
- Do not describe the subject of picture 2 in the pose of picture 1: in tests,
  that wording usually ignored picture 1.
