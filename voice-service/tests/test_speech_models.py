"""The real speech models, with no microphone or speakers. Run with: pytest -m models"""
import numpy as np
import pytest

import main

pytestmark = pytest.mark.models


def test_whisper_understands_what_piper_says():
    from tts import speak
    voice = speak._get_model()
    said = np.concatenate([np.frombuffer(c.audio_int16_bytes, dtype=np.int16) for c in voice.synthesize("Open the settings and search for printers.")])
    said = said.astype(np.float32) / 32768
    # Whisper wants 16 kHz
    positions = np.arange(0, len(said), voice.config.sample_rate / main.SAMPLE_RATE)
    text, _ = main.transcribe(np.interp(positions, np.arange(len(said)), said).astype(np.float32))
    assert {"open", "settings", "search", "printers"} <= set(text.lower().replace(".", "").split())


def test_wake_word_model_ignores_silence():
    model = main.init_wakeword()
    scores = [max(model.predict(np.zeros(main.CHUNK_SIZE, dtype=np.float32)).values()) for _ in range(20)]
    assert max(scores) < main.WAKE_THRESHOLD
