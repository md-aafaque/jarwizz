"""Checks that need a microphone, speakers and a person. Run with: pytest -m manual -s"""
import numpy as np
import pytest

import main

pytestmark = pytest.mark.manual


def record(seconds):
    audio = main.sd.rec(int(seconds * main.SAMPLE_RATE), samplerate=main.SAMPLE_RATE, channels=1, dtype="float32")
    main.sd.wait()
    return audio.flatten()


def test_microphone_picks_up_speech():
    print("\nSay something for 3 seconds...")
    level = np.max(np.abs(record(3)))
    print(f"loudest sample: {level:.4f}")
    assert level > main.SILENCE_THRESHOLD, "silent: check the input device in your sound settings"


def test_speakers():
    from tts.speak import speak_piper
    speak_piper("Hello, I am Jarwizz.")
    assert input("\nDid you hear it? [y/n] ").lower().startswith("y")


def test_wake_word():
    print("\nSay 'hey Jarvis' in the next 5 seconds...")
    audio, model = record(5), main.init_wakeword()
    chunks = [audio[i:i + main.CHUNK_SIZE] for i in range(0, len(audio) - main.CHUNK_SIZE, main.CHUNK_SIZE)]
    assert max(max(model.predict(chunk).values()) for chunk in chunks) > main.WAKE_THRESHOLD
