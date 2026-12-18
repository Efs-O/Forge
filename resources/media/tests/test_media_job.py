import json
from pathlib import Path

import pytest

import media_job
from media_job import MediaJobError, load_job, run_job, validate_job, write_json_atomic


def _job(base_dir):
    run_dir = base_dir / "test-run_1"
    run_dir.mkdir(exist_ok=True)
    return {
        "schema_version": 1,
        "run_id": "test-run_1",
        "run_dir": str(run_dir),
        "kind": "video",
        "engine": "ltx25",
        "prompt": "A neutral scene with gentle camera movement.",
        "seconds": 5,
        "seed": 7,
        "cuda_devices": [2],
        "ffmpeg": "ffmpeg",
        "ffprobe": "ffprobe",
    }


def test_job_accepts_known_version_and_absolute_existing_run_folder(tmp_path):
    assert validate_job(_job(tmp_path))["engine"] == "ltx25"


def test_job_rejects_unknown_fields_and_invalid_engine_kind(tmp_path):
    value = _job(tmp_path)
    value["config_yaml"] = "not allowed"
    with pytest.raises(MediaJobError, match="unsupported fields"):
        validate_job(value)

    value = _job(tmp_path)
    value["kind"] = "music"
    with pytest.raises(MediaJobError, match="cannot run job kind"):
        validate_job(value)


def test_job_rejects_duplicate_devices_and_ace_caption_but_accepts_long_sa3_prompt(tmp_path):
    value = _job(tmp_path)
    value["cuda_devices"] = [2, 2]
    with pytest.raises(MediaJobError, match="duplicate"):
        validate_job(value)

    value = _job(tmp_path)
    value.update(kind="music", engine="ace_step", prompt="x" * 513)
    with pytest.raises(MediaJobError, match="512-character"):
        validate_job(value)

    value = _job(tmp_path)
    value.update(kind="music", engine="stable_audio", prompt="x" * 10_000)
    assert len(validate_job(value)["prompt"]) == 10_000


def test_load_job_reports_path_and_json_errors(tmp_path):
    with pytest.raises(MediaJobError, match="Could not read media job JSON"):
        load_job(tmp_path / "missing.json")
    malformed = tmp_path / "malformed.json"
    malformed.write_text("{", encoding="utf-8")
    with pytest.raises(MediaJobError, match="Could not read media job JSON"):
        load_job(malformed)


def test_manifest_json_write_is_atomic_and_utf8(tmp_path):
    destination = tmp_path / "nested" / "manifest.json"
    write_json_atomic(destination, {"status": "completed", "note": "café"})
    assert json.loads(destination.read_text(encoding="utf-8"))["note"] == "café"
    assert not list(destination.parent.glob("*.tmp"))


def test_local_process_environment_forces_utf8_stdio(tmp_path):
    # ACE-Step 1.5 prints "×" (KV cache) and "✅ Generation successful!" — the second
    # after the audio is saved — so on this PC's cp1253 console the child raises
    # UnicodeEncodeError and a successful render exits 1.
    environment = media_job.local_process_environment(_job(tmp_path))
    assert environment["PYTHONIOENCODING"] == "utf-8"


def test_runner_writes_manifest_only_after_fake_output_validation(tmp_path, monkeypatch):
    job = _job(tmp_path)
    job["tool_reports"] = ['Removed vocal sentence: "A singer enters."']
    output = Path(job["run_dir"]) / "output" / "clip.mp4"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(b"fake video")
    events = []

    def fake_adapter(received_job):
        events.append("adapter")
        return {"output_files": [str(output)], "details": {"test": True}}

    def fake_validation(path, received_job):
        events.append("validation")
        assert not (Path(job["run_dir"]) / "manifest.json").exists()
        return {"path": str(path), "duration_seconds": 5.0, "silence": {"result": "not_applicable"}}

    monkeypatch.setattr(media_job, "_adapter", fake_adapter)
    monkeypatch.setattr(media_job, "validate_media_file", fake_validation)
    manifest_path = run_job(job)
    assert events == ["adapter", "validation"]
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["status"] == "completed"
    assert manifest["tool_reports"] == job["tool_reports"]


def test_label_renames_track_outputs_before_validation_and_manifest(tmp_path, monkeypatch):
    job = _job(tmp_path)
    job.update(kind="music", engine="stable_audio")
    job["label"] = "demo-take_2"
    out_dir = Path(job["run_dir"]) / "output"
    out_dir.mkdir(parents=True, exist_ok=True)
    flac = out_dir / "track.flac"
    mp3 = out_dir / "track.mp3"
    flac.write_bytes(b"fake flac")
    mp3.write_bytes(b"fake mp3")
    validated = []

    def fake_adapter(received_job):
        return {"output_files": [str(flac), str(mp3)], "details": {}}

    def fake_validation(path, received_job):
        validated.append(Path(path).name)
        return {"path": str(path), "duration_seconds": 5.0, "silence": {"result": "not_applicable"}}

    monkeypatch.setattr(media_job, "_adapter", fake_adapter)
    monkeypatch.setattr(media_job, "validate_media_file", fake_validation)
    manifest_path = run_job(job)
    # The rename happened before validation: the validator sees the labeled names.
    assert validated == ["demo-take_2.flac", "demo-take_2.mp3"]
    assert not flac.exists() and not mp3.exists()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert [Path(item["path"]).name for item in manifest["outputs"]] == [
        "demo-take_2.flac",
        "demo-take_2.mp3",
    ]


def test_label_is_refused_when_the_rule_breaks_or_nothing_was_renamed(tmp_path, monkeypatch):
    job = _job(tmp_path)
    job.update(kind="music", engine="stable_audio")
    bad = dict(job, label="../escape")
    with pytest.raises(MediaJobError, match="label"):
        validate_job(bad)

    job["label"] = "demo"
    out_dir = Path(job["run_dir"]) / "output"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "clip.mp4").write_bytes(b"fake video")

    def fake_adapter(received_job):
        return {"output_files": [str(out_dir / "clip.mp4")], "details": {}}

    monkeypatch.setattr(media_job, "_adapter", fake_adapter)
    monkeypatch.setattr(
        media_job,
        "validate_media_file",
        lambda path, received_job: {"path": str(path), "duration_seconds": 5.0},
    )
    with pytest.raises(MediaJobError, match="no track.* output to rename"):
        run_job(job)


def test_label_track_renames_nothing_and_completes(tmp_path, monkeypatch):
    # label "track" passes the regex and the adapter lands track.*, so the
    # rename destination equals the source: no overwrite guard trip, and the
    # file is still treated as renamed so validation and the manifest run.
    job = _job(tmp_path)
    job.update(kind="music", engine="stable_audio")
    job["label"] = "track"
    out_dir = Path(job["run_dir"]) / "output"
    out_dir.mkdir(parents=True, exist_ok=True)
    mp3 = out_dir / "track.mp3"
    mp3.write_bytes(b"fake mp3")

    def fake_adapter(received_job):
        return {"output_files": [str(mp3)], "details": {}}

    validated: list[str] = []

    def fake_validation(path, received_job):
        validated.append(Path(path).name)
        return {"path": str(path), "duration_seconds": 5.0, "silence": {"result": "not_applicable"}}

    monkeypatch.setattr(media_job, "_adapter", fake_adapter)
    monkeypatch.setattr(media_job, "validate_media_file", fake_validation)
    manifest_path = run_job(job)
    assert validated == ["track.mp3"]
    assert mp3.exists()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert [Path(item["path"]).name for item in manifest["outputs"]] == ["track.mp3"]


class _FakeCompleted:
    """The three fields `subprocess.run` answers with, and nothing else."""

    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def _ffprobe_json(duration, streams):
    return json.dumps({"format": {"duration": str(duration)}, "streams": streams})


def test_ffprobe_names_the_audio_track_the_file_carries(tmp_path, monkeypatch):
    # F-11 (2026-12-14): the wake showed `no_silence_detected` and nothing else,
    # which reads like a quality check that passed. What is really there — a track,
    # its codec, its length — comes off the same probe, so it is read here.
    calls = []

    def fake_run(command, **kwargs):
        calls.append(command)
        return _FakeCompleted(
            stdout=_ffprobe_json(
                5.042,
                [
                    {"codec_type": "video", "codec_name": "h264"},
                    {"codec_type": "audio", "codec_name": "aac", "duration": "5.010"},
                ],
            )
        )

    monkeypatch.setattr(media_job.subprocess, "run", fake_run)
    facts = media_job.run_ffprobe(tmp_path / "clip.mp4", "ffprobe")
    assert facts == {
        "duration_seconds": 5.042,
        "has_audio": True,
        "audio_codec": "aac",
        "audio_duration_seconds": 5.01,
    }
    # The fields these facts answer with have to be the ones the probe asks for.
    show_entries = calls[0].index("-show_entries") + 1
    assert "codec_name" in calls[0][show_entries]
    assert "duration" in calls[0][show_entries]


def test_ffprobe_says_no_audio_rather_than_guessing_a_codec(tmp_path, monkeypatch):
    # A stream-less probe is a real answer, not a missing one: the manifest has to
    # say "no audio track" and the silence check has to be skipped, not reported.
    monkeypatch.setattr(
        media_job.subprocess,
        "run",
        lambda command, **kwargs: _FakeCompleted(
            stdout=_ffprobe_json(3.0, [{"codec_type": "video", "codec_name": "h264"}])
        ),
    )
    facts = media_job.run_ffprobe(tmp_path / "clip.mp4", "ffprobe")
    assert facts == {
        "duration_seconds": 3.0,
        "has_audio": False,
        "audio_codec": None,
        "audio_duration_seconds": None,
    }


def test_ffprobe_keeps_going_when_the_audio_stream_reports_no_duration(tmp_path, monkeypatch):
    monkeypatch.setattr(
        media_job.subprocess,
        "run",
        lambda command, **kwargs: _FakeCompleted(
            stdout=_ffprobe_json(
                4.0, [{"codec_type": "audio", "codec_name": "opus", "duration": "N/A"}]
            )
        ),
    )
    facts = media_job.run_ffprobe(tmp_path / "clip.ogg", "ffprobe")
    assert facts["has_audio"] is True
    assert facts["audio_codec"] == "opus"
    assert facts["audio_duration_seconds"] is None


def test_validate_media_file_skips_silence_when_there_is_no_audio(tmp_path, monkeypatch):
    probes = []

    def fake_run(command, **kwargs):
        if "-show_entries" in command:
            return _FakeCompleted(stdout=_ffprobe_json(2.0, [{"codec_type": "video"}]))
        probes.append(command)
        return _FakeCompleted(stderr="silence_start: 0.0\n")

    monkeypatch.setattr(media_job.subprocess, "run", fake_run)
    result = media_job.validate_media_file(
        tmp_path / "clip.mp4", {"ffprobe": "ffprobe", "ffmpeg": "ffmpeg"}
    )
    assert probes == [], "a file with no audio stream must not be silence-checked"
    assert result["has_audio"] is False
    assert result["silence"] == {"result": "not_applicable", "reason": "no audio stream"}


def test_manifest_warning_says_what_the_silence_check_actually_does(tmp_path, monkeypatch):
    # "gross checks, not a quality judgment" left an agent reading
    # `no_silence_detected` as a passed quality gate; the warning now states the
    # threshold, so the only claim a reader can make from it is the true one.
    job = _job(tmp_path)
    output = Path(job["run_dir"]) / "output" / "clip.mp4"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(b"fake video")
    monkeypatch.setattr(media_job, "_adapter", lambda received_job: {"output_files": [str(output)]})
    monkeypatch.setattr(
        media_job,
        "validate_media_file",
        lambda path, received_job: {
            "path": str(path),
            "duration_seconds": 5.0,
            "has_audio": True,
            "audio_codec": "aac",
            "audio_duration_seconds": 5.01,
            "silence": {"result": "no_silence_detected"},
        },
    )
    manifest = json.loads(run_job(job).read_text(encoding="utf-8"))
    warning = manifest["warnings"][0]
    assert "-45 dB" in warning and "2 s" in warning
    assert "not a quality judgment" in warning


def test_main_names_the_analysis_stage_for_the_analysis_engine(tmp_path, monkeypatch, capsys):
    job = _job(tmp_path)
    job.update(kind="music", engine="flamingo_dlt")
    job_path = tmp_path / "job.json"
    job_path.write_text(json.dumps(job), encoding="utf-8")
    manifest = Path(job["run_dir"]) / "manifest.json"
    monkeypatch.setattr(media_job, "run_job", lambda received_job: manifest)
    assert media_job.main([str(job_path)]) == 0
    out = capsys.readouterr().out
    assert "Analysis stage completed" in out
    assert "analysis-manifest.json" in out
    assert "Media job completed" not in out


def test_main_keeps_the_plain_completion_wording_for_render_engines(tmp_path, monkeypatch, capsys):
    job = _job(tmp_path)
    job.update(kind="music", engine="stable_audio")
    job_path = tmp_path / "job.json"
    job_path.write_text(json.dumps(job), encoding="utf-8")
    manifest = Path(job["run_dir"]) / "manifest.json"
    monkeypatch.setattr(media_job, "run_job", lambda received_job: manifest)
    assert media_job.main([str(job_path)]) == 0
    out = capsys.readouterr().out
    assert "Media job completed" in out
    assert "Analysis stage completed" not in out
