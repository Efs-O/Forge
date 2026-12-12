import pytest

from media_job import MediaJobError
import music_ace
from music_ace import _ace_settings
from music_analyze import _analyzer_settings


def _settings():
    return {
        "root": "C:/ACE-Step-1.5",
        "python": "C:/ACE-Step-1.5/.venv/Scripts/python.exe",
        "checkpoints_dir": "C:/models/ACE-Step-1.5",
        "config_path": "acestep-v15-turbo",
        "task_type": "text2music",
        "instrumental": False,
        "vocal_language": "en",
        "bpm": 120,
        "keyscale": "B Major",
        "timesignature": "4",
        "inference_steps": 8,
        "thinking": False,
        "use_cot_metas": False,
        "use_cot_caption": False,
        "use_cot_language": False,
        "offload_to_cpu": True,
        "offload_dit_to_cpu": False,
        "batch_size": 1,
        "audio_format": "flac",
        "mp3_bitrate_kbps": 320,
        "timeout_seconds": 3600,
    }


def test_ace_settings_match_vocal_recipe_and_require_single_flac_output():
    assert _ace_settings({"ace": _settings()})["task_type"] == "text2music"
    bad = _settings()
    bad["task_type"] = "cover"
    with pytest.raises(MediaJobError, match="text2music vocal"):
        _ace_settings({"ace": bad})
    bad = _settings()
    bad["batch_size"] = 2
    with pytest.raises(MediaJobError, match="one output track"):
        _ace_settings({"ace": bad})


def test_ace_settings_allow_automatic_tempo_key_and_time_signature():
    automatic = _settings()
    automatic["bpm"] = None
    automatic["keyscale"] = ""
    automatic["timesignature"] = ""
    value = _ace_settings({"ace": automatic})
    assert value["bpm"] is None
    assert value["keyscale"] == ""
    assert value["timesignature"] == ""


@pytest.mark.parametrize(
    "name,bad",
    [
        ("bpm", 0),
        ("bpm", 301),
        ("bpm", True),
        ("bpm", "120"),
        ("timesignature", "5"),
        ("keyscale", None),
        ("timesignature", None),
    ],
)
def test_ace_settings_refuse_bad_tempo_key_and_time_signature(name, bad):
    value = _settings()
    value[name] = bad
    with pytest.raises(MediaJobError):
        _ace_settings({"ace": value})


def test_flamingo_settings_require_one_job_and_a_timeout():
    value = {
        "launcher": "C:/Flamingo/Start-DLT.ps1",
        "python": "C:/Flamingo/.venv/Scripts/python.exe",
        "powershell": "powershell.exe",
        "limit": 1,
        "timeout_seconds": 3600,
    }
    assert _analyzer_settings({"analyzer": value})["limit"] == 1
    value["limit"] = 2
    with pytest.raises(MediaJobError, match="exactly one"):
        _analyzer_settings({"analyzer": value})


class _FakedRun:
    """One ACE render with the worker, the mp3 export and the environment faked out:
    the result it reported and the environment the worker child was given."""

    def __init__(self, tmp_path, monkeypatch, ace_overrides=None):
        self.run_dir = tmp_path / "ace-test"
        self.run_dir.mkdir()
        self.root = tmp_path / "ACE-Step-1.5"
        self.root.mkdir()
        self.checkpoints = tmp_path / "ace-checkpoints"
        self.checkpoints.mkdir()
        self.python = tmp_path / "python.exe"
        self.python.write_text("fake", encoding="utf-8")
        lyrics = self.run_dir / "lyrics.txt"
        lyrics.write_text("A new song in generic words.", encoding="utf-8")
        self.job = {
            "run_id": self.run_dir.name,
            "run_dir": str(self.run_dir),
            "engine": "ace_step",
            "seconds": 30,
            "seed": 12,
            "cuda_devices": [2],
            "prompt": "Gentle indie folk with piano and soft percussion.",
            "inputs": {"lyrics_path": str(lyrics)},
            "ace": {
                **_settings(),
                "root": str(self.root),
                "python": str(self.python),
                "checkpoints_dir": str(self.checkpoints),
                **(ace_overrides or {}),
            },
        }
        self.worker_command = []
        self.env = {}
        monkeypatch.setattr(music_ace, "require_cuda_environment", lambda _: None)
        monkeypatch.setattr(music_ace, "local_process_environment", lambda _: {})
        monkeypatch.setattr(music_ace, "run_checked", self._fake_worker)
        monkeypatch.setattr(music_ace, "transcode_mp3", self._fake_mp3)

    def _fake_worker(self, command, **kwargs):
        self.worker_command = list(command)
        self.env = kwargs["env"]
        (self.run_dir / "output").mkdir(exist_ok=True)
        (self.run_dir / "output" / "track.flac").write_bytes(b"fake audio")

    def _fake_mp3(self, source, received_job, bitrate):
        assert source.name == "track.flac"
        assert bitrate == 320
        destination = self.run_dir / "output" / "track.mp3"
        destination.write_bytes(b"fake mp3")
        return destination

    def run(self):
        return music_ace.run(self.job)


def test_ace_run_uses_fake_worker_and_mp3_export(tmp_path, monkeypatch):
    faked = _FakedRun(tmp_path, monkeypatch)
    result = faked.run()
    assert faked.worker_command[0] == str(faked.python)
    assert faked.env["ACESTEP_CHECKPOINTS_DIR"] == str(faked.checkpoints)
    assert result["output_files"] == [
        str(faked.run_dir / "output" / "track.flac"),
        str(faked.run_dir / "output" / "track.mp3"),
    ]


def test_ace_run_points_the_progress_cache_at_the_engine_root(tmp_path, monkeypatch):
    """ACE writes `.cache/acestep/progress_estimates.json` under `ACESTEP_PROJECT_ROOT`,
    falling back to its working directory when unset, so an unset variable scattered a
    throwaway copy into every run folder and let a hand-run script write into the Forge
    workspace (2026-12-12). The engine root is where one shared cache belongs."""
    faked = _FakedRun(tmp_path, monkeypatch)
    faked.run()
    assert faked.env["ACESTEP_PROJECT_ROOT"] == str(faked.root)


def test_whitespace_only_key_and_time_signature_are_automatic(tmp_path, monkeypatch):
    """`keyscale: "  "` used to reach the engine verbatim (so the run reported `"  "` as
    the key that was sent) while `timesignature: "  "` was refused outright. Both now
    mean automatic, and the forwarded value is ""."""
    faked = _FakedRun(tmp_path, monkeypatch, {"keyscale": "  ", "timesignature": "  "})
    result = faked.run()
    assert result["details"]["keyscale"] == ""
    assert result["details"]["timesignature"] == ""
    # The same normalisation reaches the worker job file, since it dumps this dict.
    assert faked.job["ace"]["keyscale"] == ""
    assert faked.job["ace"]["timesignature"] == ""
