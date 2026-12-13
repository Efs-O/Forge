from contextlib import nullcontext
import json
from pathlib import Path

import pytest

from media_job import MediaJobError
import music_sa3
from music_analyze import _extract_fields, _source_audio
from music_sa3 import build_graph


def _sa3_job(tmp_path, checkpoint_name="stable_audio_3_medium.safetensors"):
    run_dir = tmp_path / "sa3-test"
    run_dir.mkdir(exist_ok=True)
    root = tmp_path / "comfyui"
    checkpoint = root / "models" / "checkpoints" / checkpoint_name
    encoder = root / "models" / "text_encoders" / "t5gemma.safetensors"
    for path in (checkpoint, encoder):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture", encoding="utf-8")
    return {
        "run_id": "sa3-test",
        "run_dir": str(run_dir),
        "engine": "stable_audio",
        "prompt": "Instrumental synth pop with a steady midtempo groove.",
        "seconds": 30,
        "seed": 19,
        "comfyui": {"root": str(root)},
        "models": {"checkpoint": str(checkpoint), "text_encoder": str(encoder)},
        "music": {
            "mode": "instrumental",
            "steps": 8,
            "cfg": 1,
            "sampler_name": "lcm",
            "scheduler": "simple",
            "tile_size": 256,
            "overlap": 32,
            "mp3_bitrate_kbps": 192,
            "negative_prompt": "vocals, singing, spoken words, lyrics",
            "max_seconds": 380,
            "batch_size": 1,
            "denoise": 1,
            "clip_type": "stable_audio",
            "clip_device": "default",
            "save_format": "flac",
        },
    }


def test_sa3_graph_uses_post_trained_checkpoint_and_proven_settings(tmp_path):
    graph = build_graph(_sa3_job(tmp_path))
    assert graph["1"]["inputs"]["ckpt_name"] == "stable_audio_3_medium.safetensors"
    assert graph["5"]["inputs"] == {"seconds": 30.0, "batch_size": 1}
    assert graph["6"]["inputs"]["steps"] == 8
    assert graph["6"]["inputs"]["cfg"] == 1.0
    assert graph["6"]["inputs"]["sampler_name"] == "lcm"
    assert graph["6"]["inputs"]["scheduler"] == "simple"
    assert graph["7"]["inputs"]["tile_size"] == 256
    assert graph["7"]["inputs"]["overlap"] == 32
    assert graph["8"]["inputs"]["format"] == "flac"
    # text2music conditions straight from the raw CLIPTextEncode nodes.
    assert graph["6"]["inputs"]["positive"] == ["3", 0]
    assert graph["6"]["inputs"]["negative"] == ["4", 0]


def test_sa3_rejects_base_checkpoint_and_duration_over_configured_cap(tmp_path):
    with pytest.raises(MediaJobError, match="post-trained"):
        build_graph(_sa3_job(tmp_path, "stable_audio_3_medium_base.safetensors"))
    job = _sa3_job(tmp_path)
    job["seconds"] = 381
    with pytest.raises(MediaJobError, match="exceeds the configured"):
        build_graph(job)


def test_flamingo_analysis_extracts_estimated_fields_without_claiming_transcription():
    fields = _extract_fields(
        "Tempo: 118 BPM\nKey: A minor\nMood: reflective\nInstruments: synths, guitar",
        [],
    )
    assert fields == {
        "tempo_bpm": 118,
        "key": "A minor",
        "mood": "reflective",
        "instruments": "synths, guitar",
    }


def test_flamingo_accepts_supported_audio_containers_and_refuses_other_files(tmp_path):
    source = tmp_path / "voice.ogg"
    source.write_bytes(b"audio")
    assert _source_audio({"inputs": {"source_audio_path": str(source)}}) == source

    unsupported = tmp_path / "notes.txt"
    unsupported.write_text("not audio", encoding="utf-8")
    with pytest.raises(MediaJobError, match="supported audio source"):
        _source_audio({"inputs": {"source_audio_path": str(unsupported)}})


def test_sa3_run_uses_fake_comfy_and_fake_mp3_export(tmp_path, monkeypatch):
    job = _sa3_job(tmp_path)
    output = Path(job["run_dir"]) / "output" / "track.flac"

    class FakeClient:
        def execute(self, received_job, graph, suffix, name):
            assert graph["1"]["inputs"]["ckpt_name"] == "stable_audio_3_medium.safetensors"
            assert suffix == ".flac"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(b"fake audio")
            return output

    def fake_mp3(source, received_job, bitrate):
        assert source == output
        assert bitrate == 192
        destination = output.parent / "track.mp3"
        destination.write_bytes(b"fake mp3")
        return destination

    monkeypatch.setattr(music_sa3, "start_owned_comfyui", lambda _: nullcontext(FakeClient()))
    monkeypatch.setattr(music_sa3, "transcode_mp3", fake_mp3)
    result = music_sa3.run(job)
    assert result["output_files"] == [str(output), str(output.parent / "track.mp3")]


def _sa3_edit_job(tmp_path, **extra_inputs):
    job = _sa3_job(tmp_path)
    source = tmp_path / "edit-source.mp3"
    source.write_bytes(b"fake source audio")
    job["inputs"] = {"init_audio_path": str(source), **extra_inputs}
    return job


def test_sa3_continuation_graph_inpaints_the_marked_region(tmp_path):
    job = _sa3_edit_job(tmp_path, mask_start_seconds=10, mask_end_seconds=25)
    graph = build_graph(job, staged_audio="forge_sa3-test_edit-source.mp3")
    assert graph["5"]["class_type"] == "LoadAudio"
    assert graph["5"]["inputs"]["audio"] == "forge_sa3-test_edit-source.mp3"
    assert graph["9"]["class_type"] == "StableAudio3InpaintRegion"
    assert graph["9"]["inputs"] == {"start_seconds": 10.0, "end_seconds": 25.0}
    conditioning = graph["10"]
    assert conditioning["class_type"] == "StableAudio3InpaintConditioning"
    # The autogrow key is "regions.region_0", and seconds_total is never passed:
    # the node computes it from the audio and the region ends.
    assert conditioning["inputs"]["regions.region_0"] == ["9", 0]
    assert "seconds_total" not in conditioning["inputs"]
    assert graph["6"]["inputs"]["latent_image"] == ["10", 2]
    # The conditioned prompt comes from the InpaintConditioning outputs, not
    # the raw CLIPTextEncode nodes: its outputs 0/1 are positive/negative.
    assert graph["6"]["inputs"]["positive"] == ["10", 0]
    assert graph["6"]["inputs"]["negative"] == ["10", 1]
    # KSampler denoise stays at the example's 1.0 even when music.denoise differs.
    assert graph["6"]["inputs"]["denoise"] == 1.0
    assert graph["8"]["inputs"]["audio"] == ["7", 0]


def test_sa3_audio_to_audio_conditions_the_whole_source_at_job_denoise(tmp_path):
    job = _sa3_edit_job(tmp_path)
    job["music"]["denoise"] = 0.8
    graph = build_graph(job, staged_audio="forge_sa3-test_edit-source.mp3")
    assert graph["9"]["class_type"] == "StableAudio3AudioToAudio"
    assert graph["9"]["inputs"]["seconds_total"] == 30.0
    assert graph["6"]["inputs"]["latent_image"] == ["9", 2]
    # The conditioned prompt comes from the AudioToAudio outputs, not the raw
    # CLIPTextEncode nodes.
    assert graph["6"]["inputs"]["positive"] == ["9", 0]
    assert graph["6"]["inputs"]["negative"] == ["9", 1]
    assert graph["6"]["inputs"]["denoise"] == 0.8
    # No mask bounds means no inpaint nodes: the mode is unambiguous even with
    # denoise 1.0, because the branch keys on the bounds' presence.
    assert "10" not in graph


def test_sa3_edit_bounds_are_validated_and_mask_without_source_is_ignored(tmp_path):
    job = _sa3_edit_job(tmp_path, mask_start_seconds=25, mask_end_seconds=10)
    with pytest.raises(MediaJobError, match="mask_start_seconds < mask_end_seconds"):
        build_graph(job, staged_audio="staged.mp3")

    job = _sa3_edit_job(tmp_path, mask_start_seconds=0, mask_end_seconds=381)
    with pytest.raises(MediaJobError, match="exceeds max_seconds"):
        build_graph(job, staged_audio="staged.mp3")

    # Mask bounds without init_audio_path never select an edit mode: the tool
    # refuses that combination, and the adapter treats it as text2music.
    plain = _sa3_job(tmp_path)
    plain["inputs"] = {"mask_start_seconds": 5, "mask_end_seconds": 20}
    graph = build_graph(plain)
    assert graph["5"]["class_type"] == "EmptyLatentAudio"

    # An edit job must be staged before its graph is built.
    with pytest.raises(MediaJobError, match="stage its source"):
        build_graph(_sa3_edit_job(tmp_path))


def test_sa3_eq_inserts_the_equalizer_between_decode_and_save(tmp_path):
    plain = _sa3_job(tmp_path)
    assert "11" not in build_graph(plain)
    assert build_graph(plain)["8"]["inputs"]["audio"] == ["7", 0]

    bright = _sa3_job(tmp_path)
    bright["music"]["eq"] = "bright"
    graph = build_graph(bright)
    node = graph["11"]
    assert node["class_type"] == "AudioEqualizer3Band"
    assert node["inputs"] == {
        "audio": ["7", 0],
        "low_gain_dB": 0.0,
        "low_freq": 100,
        "mid_gain_dB": 0.0,
        "mid_freq": 1000,
        "mid_q": 0.707,
        "high_gain_dB": 3.0,
        "high_freq": 5000,
    }
    assert graph["8"]["inputs"]["audio"] == ["11", 0]

    warm = _sa3_job(tmp_path)
    warm["music"]["eq"] = "warm"
    node = build_graph(warm)["11"]
    assert node["inputs"]["low_gain_dB"] == 2.0
    assert node["inputs"]["high_gain_dB"] == 0.0

    # The tone stage applies to every SA3 mode: both edit modes keep the
    # equalizer between decode and save exactly as text2music does.
    continuation = _sa3_edit_job(tmp_path, mask_start_seconds=10, mask_end_seconds=25)
    continuation["music"]["eq"] = "bright"
    cont_graph = build_graph(continuation, staged_audio="forge_sa3-test_edit-source.mp3")
    assert cont_graph["11"]["class_type"] == "AudioEqualizer3Band"
    assert cont_graph["11"]["inputs"]["audio"] == ["7", 0]
    assert cont_graph["8"]["inputs"]["audio"] == ["11", 0]

    a2a = _sa3_edit_job(tmp_path)
    a2a["music"]["eq"] = "warm"
    a2a_graph = build_graph(a2a, staged_audio="forge_sa3-test_edit-source.mp3")
    assert a2a_graph["11"]["class_type"] == "AudioEqualizer3Band"
    assert a2a_graph["11"]["inputs"]["audio"] == ["7", 0]
    assert a2a_graph["8"]["inputs"]["audio"] == ["11", 0]

    bad = _sa3_job(tmp_path)
    bad["music"]["eq"] = "loud"
    with pytest.raises(MediaJobError, match="bright.*warm"):
        build_graph(bad)


def test_sa3_edit_run_stages_the_source_and_removes_it_afterwards(tmp_path, monkeypatch):
    job = _sa3_edit_job(tmp_path, mask_start_seconds=10, mask_end_seconds=25)
    output = Path(job["run_dir"]) / "output" / "track.flac"
    staged: list[str] = []
    removed: list[str] = []

    def fake_stage(received_job, source_value, name):
        assert name == "inputs.init_audio_path"
        staged.append(str(source_value))
        return "forge_sa3-test_edit-source.mp3"

    def fake_remove(received_job, name):
        removed.append(name)

    class FakeClient:
        def execute(self, received_job, graph, suffix, name):
            assert graph["5"]["inputs"]["audio"] == "forge_sa3-test_edit-source.mp3"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(b"fake audio")
            return output

    monkeypatch.setattr(music_sa3, "stage_input", fake_stage)
    monkeypatch.setattr(music_sa3, "remove_staged_input", fake_remove)
    monkeypatch.setattr(music_sa3, "start_owned_comfyui", lambda _: nullcontext(FakeClient()))
    monkeypatch.setattr(
        music_sa3,
        "transcode_mp3",
        lambda source, received_job, bitrate: output.with_suffix(".mp3"),
    )
    result = music_sa3.run(job)
    assert staged == [str(tmp_path / "edit-source.mp3")]
    assert removed == ["forge_sa3-test_edit-source.mp3"]
    assert result["details"]["edit_mode"] == "continuation"


def test_sa3_edit_run_removes_the_staged_source_even_when_render_fails(tmp_path, monkeypatch):
    job = _sa3_edit_job(tmp_path)
    removed: list[str] = []

    class BrokenClient:
        def execute(self, received_job, graph, suffix, name):
            raise RuntimeError("comfyui died")

    monkeypatch.setattr(music_sa3, "stage_input", lambda j, s, n: "forge_sa3-test_edit-source.mp3")
    monkeypatch.setattr(music_sa3, "remove_staged_input", lambda j, name: removed.append(name))
    monkeypatch.setattr(music_sa3, "start_owned_comfyui", lambda _: nullcontext(BrokenClient()))
    with pytest.raises(RuntimeError, match="comfyui died"):
        music_sa3.run(job)
    assert removed == ["forge_sa3-test_edit-source.mp3"]


def test_flamingo_fields_come_from_the_parsed_dict_line_not_repr_fragments():
    # The analyzer prints one Python dict-repr line; the old regexes sliced
    # values from their first quote and returned packaging fragments.
    raw = (
        "Analysis complete.\n"
        "{'tempo_bpm': 118, 'key': 'A minor', 'mood': ['Intense', 'Driving'], "
        "'instruments': ['synth', 'guitar'], 'structure': 'verse-chorus'}\n"
    )
    fields = _extract_fields(raw, [])
    assert fields["tempo_bpm"] == 118
    assert fields["key"] == "A minor"
    assert fields["mood"] == "Intense, Driving"
    assert fields["instruments"] == "synth, guitar"
    assert fields["structure"] == "verse-chorus"


def _load_fingerprint_script():
    import importlib.util
    import sys

    script = (
        Path(__file__).resolve().parents[2]
        / "skills"
        / "music-track"
        / "scripts"
        / "measure_fingerprint.py"
    )
    spec = importlib.util.spec_from_file_location("measure_fingerprint", script)
    module = importlib.util.module_from_spec(spec)
    # exec_module writes __pycache__/*.pyc next to the SHIPPED script unless
    # bytecode writing is off, which would dirty the skill folder (the VSIX
    # allow-list and ShippedSkills.test.ts refuse stray files there).
    previous = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = previous
    return module


def _write_tone_wav(path, freq_hz, seconds=6):
    # A real, readable tone: the script measures with librosa, and the onset
    # window needs at least ~5 s of audio (the window loop skips short files).
    import math
    import wave

    rate = 22_050
    samples = bytearray()
    for i in range(rate * seconds):
        value = int(12_000 * math.sin(2 * math.pi * freq_hz * i / rate))
        samples += int(value).to_bytes(2, "little", signed=True)
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(bytes(samples))


def test_fingerprint_keys_output_by_full_path_not_basename(tmp_path, capsys):
    # Two same-basename files in different folders must stay two entries: the
    # old scratch script keyed by basename and one silently overwrote the other.
    module = _load_fingerprint_script()
    first = tmp_path / "take-a" / "song.wav"
    second = tmp_path / "take-b" / "song.wav"
    first.parent.mkdir()
    second.parent.mkdir()
    _write_tone_wav(first, 220)
    _write_tone_wav(second, 440)
    assert module.main([str(first), str(second)]) == 0
    data = json.loads(capsys.readouterr().out)
    assert set(data) == {str(first), str(second)}
    assert data[str(first)]["duration_s"] > 5
    assert data[str(second)]["duration_s"] > 5
    # The two tones measure differently, so the entries are distinct records.
    assert data[str(first)]["centroid_mean_hz"] < data[str(second)]["centroid_mean_hz"]


def test_fingerprint_key_estimate_aligns_non_c_keys_without_mirroring():
    import numpy as np

    module = _load_fingerprint_script()
    # Rolling the C-major profile right by +2 puts the tonic at index 2 (D), and
    # rolling C-minor right by +9 puts the tonic at index 9 (A). The old +i roll
    # mirrored these to A# major and D# minor.
    d_major = np.roll(module.MAJOR, 2)
    a_minor = np.roll(module.MINOR, 9)
    assert module.key_estimate(d_major)["top"] == "D major"
    assert module.key_estimate(a_minor)["top"] == "A minor"


def test_sa3_rejects_zero_denoise(tmp_path):
    job = _sa3_job(tmp_path)
    job["music"]["denoise"] = 0
    with pytest.raises(MediaJobError, match="greater than 0 and at most 1"):
        music_sa3.build_graph(job)
