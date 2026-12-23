"""The real speech models, with no microphone or speakers. Run with: pytest -m models"""
import numpy as np
import pytest

import main

pytestmark = pytest.mark.models


def say(text):
    """What Piper says, at the 16 kHz that the microphone and both models use."""
    from tts import speak
    voice = speak._get_model()
    said = np.concatenate([np.frombuffer(c.audio_int16_bytes, dtype=np.int16) for c in voice.synthesize(text)])
    positions = np.arange(0, len(said), voice.config.sample_rate / main.SAMPLE_RATE)
    return (np.interp(positions, np.arange(len(said)), said) / 32768).astype(np.float32)


def test_whisper_understands_what_piper_says():
    text, _ = main.transcribe(say("Open the settings and search for printers."))
    assert {"open", "settings", "search", "printers"} <= set(text.lower().replace(".", "").split())
    text, _ = main.transcribe(say("Jarwizz, what time is it?"))
    assert text == "Jarwizz, what time is it?"


@pytest.mark.parametrize("text, wakes", [
    ("Hey Jarvis.", 1), ("Open the settings and search for printers.", 0), ("Jarvis was the butler of the Avengers.", 0),
])
def test_wake_word(text, wakes):
    model, pause = main.init_wakeword(), np.zeros(2 * main.SAMPLE_RATE, dtype=np.float32)
    audio = np.concatenate([pause, say(text), pause])
    chunks = [audio[i:i + main.CHUNK_SIZE] for i in range(0, len(audio) - main.CHUNK_SIZE, main.CHUNK_SIZE)]
    assert sum(main.heard_wake_word(chunk, model) for chunk in chunks) == wakes
