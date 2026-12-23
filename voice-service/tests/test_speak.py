import time
from types import SimpleNamespace

import numpy as np
import pytest

from tts import speak


def test_a_missing_voice_says_how_to_get_it(monkeypatch, tmp_path):
    monkeypatch.setattr(speak, "MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(speak, "_model", None)
    with pytest.raises(FileNotFoundError, match="download-voices"):
        speak.speak_piper("hello")


def test_speech_is_played_at_the_voices_sample_rate(monkeypatch):
    played = []
    voice = SimpleNamespace(
        config=SimpleNamespace(sample_rate=22050),
        synthesize=lambda text, syn_config: [SimpleNamespace(audio_int16_bytes=np.array([0, 16384], dtype=np.int16).tobytes())] * 2,
    )
    monkeypatch.setattr(speak, "_model", voice)
    monkeypatch.setattr(speak.sd, "play", lambda audio, samplerate: played.append((audio.tolist(), samplerate)))
    speak.speak_piper("hello")
    speak.speak_piper("   ")
    assert played == [([0.0, 0.5, 0.0, 0.5], 22050)]


def test_speech_ends_early_when_it_is_interrupted(monkeypatch):
    calls, interrupted = [], iter([False, False, True])
    minute = np.zeros(60 * 22050, dtype=np.int16).tobytes()
    voice = SimpleNamespace(config=SimpleNamespace(sample_rate=22050), synthesize=lambda text, syn_config: [SimpleNamespace(audio_int16_bytes=minute)])
    monkeypatch.setattr(speak, "_model", voice)
    monkeypatch.setattr(speak.sd, "play", lambda audio, samplerate: calls.append("play"))
    monkeypatch.setattr(speak.sd, "stop", lambda: calls.append("stop"))
    start = time.monotonic()
    speak.speak_piper("a long story", interrupted=lambda: next(interrupted))
    assert calls == ["play", "stop"]
    assert time.monotonic() - start < 30
