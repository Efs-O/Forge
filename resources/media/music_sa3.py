"""Stable Audio 3 Medium post-trained ComfyUI graph adapter."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from media_comfy import remove_staged_input, stage_input, start_owned_comfyui
from media_job import MediaJobError, require_file, transcode_mp3


_MUSIC_KEYS = {
    "mode",
    "steps",
    "cfg",
    "sampler_name",
    "scheduler",
    "tile_size",
    "overlap",
    "mp3_bitrate_kbps",
    "negative_prompt",
    "max_seconds",
    "batch_size",
    "denoise",
    "clip_type",
    "clip_device",
    "save_format",
    "eq",
}
# `eq` is optional so every text2music job written before it stays valid; the
# required set is exactly the keys an old job always carried.
_OPTIONAL_MUSIC_KEYS = {"eq"}
_EQ_PRESETS = {
    # The measured knob-sweep arms: bright = high shelf +3 dB @ 5 kHz, warm =
    # low shelf +2 dB @ 100 Hz; the mid band stays at the node's own defaults.
    "bright": {
        "low_gain_dB": 0.0,
        "low_freq": 100,
        "mid_gain_dB": 0.0,
        "mid_freq": 1000,
        "mid_q": 0.707,
        "high_gain_dB": 3.0,
        "high_freq": 5000,
    },
    "warm": {
        "low_gain_dB": 2.0,
        "low_freq": 100,
        "mid_gain_dB": 0.0,
        "mid_freq": 1000,
        "mid_q": 0.707,
        "high_gain_dB": 0.0,
        "high_freq": 5000,
    },
}


def _settings(job: dict[str, Any]) -> dict[str, Any]:
    value = job.get("music")
    if not isinstance(value, dict):
        raise MediaJobError("Job field music must be an object for Stable Audio 3.")
    missing = (_MUSIC_KEYS - _OPTIONAL_MUSIC_KEYS) - value.keys()
    extra = value.keys() - _MUSIC_KEYS
    if missing:
        raise MediaJobError(f"Job field music is missing: {', '.join(sorted(missing))}.")
    if extra:
        raise MediaJobError(f"Job field music has unsupported keys: {', '.join(sorted(extra))}.")
    if "eq" in value and value["eq"] not in _EQ_PRESETS:
        raise MediaJobError('Job field music.eq must be "bright" or "warm".')
    if value["mode"] != "instrumental":
        raise MediaJobError("Stable Audio 3 adapter supports instrumental jobs only.")
    if not isinstance(value["negative_prompt"], str):
        raise MediaJobError("Job field music.negative_prompt must be a string.")
    for name in ("steps", "tile_size", "mp3_bitrate_kbps", "max_seconds", "batch_size"):
        if isinstance(value[name], bool) or not isinstance(value[name], int) or value[name] <= 0:
            raise MediaJobError(f"Job field music.{name} must be a positive integer.")
    if isinstance(value["overlap"], bool) or not isinstance(value["overlap"], int) or value["overlap"] < 0:
        raise MediaJobError("Job field music.overlap must be a nonnegative integer.")
    if value["overlap"] >= value["tile_size"]:
        raise MediaJobError("Job field music.overlap must be smaller than tile_size.")
    if value["max_seconds"] > 380:
        raise MediaJobError("Stable Audio 3 Medium max_seconds cannot exceed 380 seconds.")
    if value["batch_size"] != 1:
        raise MediaJobError("Stable Audio 3 adapter supports one output track per job.")
    if isinstance(value["denoise"], bool) or not isinstance(value["denoise"], (int, float)):
        raise MediaJobError("Job field music.denoise must be numeric.")
    if not 0 < float(value["denoise"]) <= 1:
        raise MediaJobError("Job field music.denoise must be greater than 0 and at most 1.")
    if isinstance(value["cfg"], bool) or not isinstance(value["cfg"], (int, float)) or value["cfg"] < 0:
        raise MediaJobError("Job field music.cfg must be a nonnegative number.")
    for name in ("sampler_name", "scheduler"):
        if not isinstance(value[name], str) or not value[name].strip():
            raise MediaJobError(f"Job field music.{name} must be a non-empty string.")
    for name in ("clip_type", "clip_device", "save_format"):
        if not isinstance(value[name], str) or not value[name].strip():
            raise MediaJobError(f"Job field music.{name} must be a non-empty string.")
    if value["save_format"] != "flac":
        raise MediaJobError("Stable Audio 3 must save FLAC before MP3 export.")
    return value


def _model_name(value: Any, name: str, folder: Path) -> str:
    path = require_file(value, f"models.{name}").resolve()
    if folder.name == "checkpoints" and path.name != "stable_audio_3_medium.safetensors":
        raise MediaJobError(
            "Configured Stable Audio checkpoint must be the post-trained "
            "stable_audio_3_medium.safetensors file."
        )
    return path.name


def _edit_inputs(job: dict[str, Any]) -> dict[str, Any]:
    inputs = job.get("inputs")
    if not isinstance(inputs, dict):
        return {}
    return inputs


def _edit_mode(job: dict[str, Any], inputs: dict[str, Any]) -> str | None:
    """The mode contract, selected by field presence (the tool refuses the
    ambiguous combinations before a job is written): `init_audio_path` with mask
    bounds is continuation/inpainting; `init_audio_path` without them is
    audio-to-audio. Branching on the mask bounds keeps `denoise: 1.0` in an
    audio-to-audio job unambiguous, because `music.denoise` always exists."""
    if "init_audio_path" not in inputs:
        return None
    has_start = "mask_start_seconds" in inputs
    has_end = "mask_end_seconds" in inputs
    if has_start != has_end:
        raise MediaJobError(
            "Job inputs mask_start_seconds and mask_end_seconds must be given together."
        )
    return "continuation" if has_start and has_end else "audio_to_audio"


def _edit_bounds(job: dict[str, Any], music: dict[str, Any]) -> tuple[float, float]:
    inputs = _edit_inputs(job)
    start = inputs.get("mask_start_seconds")
    end = inputs.get("mask_end_seconds")
    for name, value in (("mask_start_seconds", start), ("mask_end_seconds", end)):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise MediaJobError(f"Job field inputs.{name} must be numeric for a continuation.")
    start_value = float(start)
    end_value = float(end)
    if start_value < 0 or end_value <= start_value:
        raise MediaJobError(
            "Job inputs mask region must satisfy 0 <= mask_start_seconds < mask_end_seconds."
        )
    if end_value > float(music["max_seconds"]):
        raise MediaJobError(
            f"Job inputs mask_end_seconds {end_value} exceeds max_seconds {music['max_seconds']}."
        )
    return start_value, end_value


def build_graph(job: dict[str, Any], staged_audio: str | None = None) -> dict[str, Any]:
    music = _settings(job)
    prompt = job.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise MediaJobError("Job field prompt is required for Stable Audio 3.")
    seconds = job.get("seconds")
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or seconds <= 0:
        raise MediaJobError("Job field seconds must be a positive number for Stable Audio 3.")
    if seconds > music["max_seconds"]:
        raise MediaJobError(
            f"Stable Audio 3 duration {seconds}s exceeds the configured max_seconds {music['max_seconds']}s."
        )
    seed = job.get("seed")
    if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
        raise MediaJobError("Job field seed must be a nonnegative integer for Stable Audio 3.")
    models = job.get("models")
    if not isinstance(models, dict) or set(models) != {"checkpoint", "text_encoder"}:
        raise MediaJobError("Stable Audio 3 models must contain exactly checkpoint and text_encoder paths.")
    comfyui = job.get("comfyui")
    if not isinstance(comfyui, dict) or not isinstance(comfyui.get("root"), str):
        raise MediaJobError("Job field comfyui.root is required to resolve Stable Audio model filenames.")
    models_root = Path(comfyui["root"]) / "models"
    checkpoint = _model_name(models["checkpoint"], "checkpoint", models_root / "checkpoints")
    text_encoder = _model_name(models["text_encoder"], "text_encoder", models_root / "text_encoders")
    if Path(checkpoint).name != "stable_audio_3_medium.safetensors":
        raise MediaJobError(
            "Stable Audio 3 must use the configured post-trained "
            "stable_audio_3_medium.safetensors checkpoint; "
            "the post-trained checkpoint path is required for this adapter."
        )
    mode = _edit_mode(job, _edit_inputs(job))
    if mode is not None and staged_audio is None:
        raise MediaJobError(
            "An init_audio_path job must stage its source into the ComfyUI input folder first."
        )
    graph: dict[str, Any] = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}},
        "2": {
            "class_type": "CLIPLoader",
            "inputs": {"clip_name": text_encoder, "type": music["clip_type"], "device": music["clip_device"]},
        },
        "3": {
            "class_type": "CLIPTextEncode",
            "inputs": {"clip": ["2", 0], "text": prompt},
        },
        "4": {
            "class_type": "CLIPTextEncode",
            "inputs": {"clip": ["2", 0], "text": music["negative_prompt"]},
        },
    }
    if mode is None:
        graph["5"] = {
            "class_type": "EmptyLatentAudio",
            "inputs": {"seconds": float(seconds), "batch_size": music["batch_size"]},
        }
        latent_image: list[Any] = ["5", 0]
        conditioning: tuple[list[Any], list[Any]] = (["3", 0], ["4", 0])
        denoise = float(music["denoise"])
    elif mode == "continuation":
        # The pack's example workflow shape: LoadAudio -> InpaintRegion ->
        # InpaintConditioning (autogrow key "regions.region_0"; seconds_total is
        # computed there as max(audio_duration, region ends), never passed).
        # KSampler denoise stays at the example's 1.0.
        start_value, end_value = _edit_bounds(job, music)
        graph["5"] = {"class_type": "LoadAudio", "inputs": {"audio": staged_audio}}
        graph["9"] = {
            "class_type": "StableAudio3InpaintRegion",
            "inputs": {"start_seconds": start_value, "end_seconds": end_value},
        }
        # The InpaintConditioning node carries the conditioned prompt through
        # its outputs 0/1 (positive/negative) with concat_latent_image,
        # concat_mask and seconds_total appended; the KSampler must take its
        # conditioning from THIS node, not the raw CLIPTextEncode nodes.
        conditioning: tuple[list[Any], list[Any]] = (["10", 0], ["10", 1])
        graph["10"] = {
            "class_type": "StableAudio3InpaintConditioning",
            "inputs": {
                "positive": ["3", 0],
                "negative": ["4", 0],
                "vae": ["1", 2],
                "audio": ["5", 0],
                "regions.region_0": ["9", 0],
                "preserve_outside_mask": True,
            },
        }
        latent_image = ["10", 2]
        denoise = 1.0
    else:
        # Audio-to-audio: the whole source is conditioned, and the requested
        # length (clamped to the adapter cap) is the node's seconds_total. The
        # 0.8 recommendation lives in the tool schema; the value here is whatever
        # the job carried, because music.denoise always exists. The node carries
        # the conditioned prompt through its outputs 0/1, so the KSampler must
        # take positive/negative from it as well.
        graph["5"] = {"class_type": "LoadAudio", "inputs": {"audio": staged_audio}}
        conditioning = (["9", 0], ["9", 1])
        graph["9"] = {
            "class_type": "StableAudio3AudioToAudio",
            "inputs": {
                "positive": ["3", 0],
                "negative": ["4", 0],
                "vae": ["1", 2],
                "audio": ["5", 0],
                "seconds_total": min(float(seconds), float(music["max_seconds"])),
            },
        }
        latent_image = ["9", 2]
        denoise = float(music["denoise"])
    graph["6"] = {
        "class_type": "KSampler",
        "inputs": {
            "model": ["1", 0],
            "seed": seed,
            "steps": music["steps"],
            "cfg": float(music["cfg"]),
            "sampler_name": music["sampler_name"],
            "scheduler": music["scheduler"],
            "positive": conditioning[0],
            "negative": conditioning[1],
            "latent_image": latent_image,
            "denoise": denoise,
        },
    }
    graph["7"] = {
        "class_type": "VAEDecodeAudioTiled",
        "inputs": {
            "samples": ["6", 0],
            "vae": ["1", 2],
            "tile_size": music["tile_size"],
            "overlap": music["overlap"],
        },
    }
    if "eq" in music:
        # Forge's own decode/save tail stays (the pack's examples end at
        # PreviewAudio); the equalizer sits between decode and save.
        graph["11"] = {
            "class_type": "AudioEqualizer3Band",
            "inputs": {"audio": ["7", 0], **_EQ_PRESETS[music["eq"]]},
        }
        save_audio: list[Any] = ["11", 0]
    else:
        save_audio = ["7", 0]
    graph["8"] = {
        "class_type": "SaveAudioAdvanced",
        "inputs": {
            "audio": save_audio,
            "filename_prefix": f"forge-media/music/{job['run_id']}/track",
            "format": music["save_format"],
        },
    }
    return graph


def _stage_init_audio(job: dict[str, Any]) -> str | None:
    """Copy the edit source into ComfyUI's input folder for this run; the staged
    name is what `LoadAudio` reads. Returns None for a text2music job."""
    inputs = _edit_inputs(job)
    if "init_audio_path" not in inputs:
        return None
    return stage_input(job, inputs["init_audio_path"], "inputs.init_audio_path")


def run(job: dict[str, Any]) -> dict[str, Any]:
    staged_audio = _stage_init_audio(job)
    try:
        graph = build_graph(job, staged_audio)
        with start_owned_comfyui(job) as client:
            flac = client.execute(job, graph, ".flac", "track.flac")
    finally:
        if staged_audio is not None:
            remove_staged_input(job, staged_audio)
    settings = _settings(job)
    mp3 = transcode_mp3(flac, job, settings["mp3_bitrate_kbps"])
    details: dict[str, Any] = {
        "checkpoint": str(job["models"]["checkpoint"]),
        "text_encoder": str(job["models"]["text_encoder"]),
        "sampler": settings["sampler_name"],
        "scheduler": settings["scheduler"],
        "steps": settings["steps"],
        "cfg": settings["cfg"],
        "tile_size": settings["tile_size"],
        "overlap": settings["overlap"],
        "mp3_bitrate_kbps": settings["mp3_bitrate_kbps"],
    }
    mode = _edit_mode(job, _edit_inputs(job))
    if mode is not None:
        details["edit_mode"] = mode
    if "eq" in settings:
        details["eq"] = settings["eq"]
    return {
        "output_files": [str(flac), str(mp3)],
        "details": details,
    }
