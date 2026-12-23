"""The voice service without its models or audio hardware."""
import json
import queue
import socket
import threading
import urllib.request
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

import main


@pytest.mark.parametrize("text, expected", [
    ("Jarwizz stop", True), ("please stop that", True), ("Cancel.", True), ("never mind", True),
    ("what time is it", False), ("open notepad", False), ("", False),
])
def test_stop_phrases(text, expected):
    assert main.is_stop_phrase(text) is expected


@pytest.mark.parametrize("text, expected", [
    ("speak faster", 0.72), ("can you speak slower please", 1.12), ("speed up", 0.72),
    ("open notepad", None), ("how fast is light", None),
])
def test_asking_for_another_speaking_speed(monkeypatch, text, expected):
    monkeypatch.setattr(main, "current_speed", 0.9)
    assert main.detect_speed_intent(text) == expected


def test_every_state_reaches_the_listeners_even_if_one_fails(monkeypatch):
    seen = []
    monkeypatch.setattr(main, "state_listeners", [lambda old, new: 1 / 0, lambda old, new: seen.append(new)])
    states = [main.STATE_WOKEN, main.STATE_PROCESSING, main.STATE_AWAITING_APPROVAL, main.STATE_EXECUTING, main.STATE_RESPONSE, main.STATE_IDLE]
    for state in states:
        main.set_state(state)
        assert main.current_state == state
    assert seen == states


# ── Recording ──

def audio_queue(*levels):
    chunks = queue.Queue()
    for level in levels:
        chunks.put(np.full(main.CHUNK_SIZE, level, dtype=np.float32))
    return chunks


def test_stale_audio_is_dropped_except_the_last_chunks():
    chunks = audio_queue(*range(10))
    main.flush_stale_audio(chunks, keep_chunks=4)
    assert [chunks.get_nowait()[0] for _ in range(chunks.qsize())] == [6, 7, 8, 9]


def test_recording_stops_after_a_pause(monkeypatch):
    clock = iter(np.arange(0, 100, 0.08))
    monkeypatch.setattr(main.time, "time", lambda: next(clock))
    recorded = main.record_command(audio_queue(*[0.5] * 5, *[0.0] * 100))
    seconds = len(recorded) / main.SAMPLE_RATE
    assert main.SILENCE_TIMEOUT < seconds < main.SILENCE_TIMEOUT + 1.5


def test_push_to_talk_records_only_while_the_keys_are_held():
    held = iter([True, True, True, False])
    keys = SimpleNamespace(is_set=lambda: next(held))
    assert len(main.record_while_held(audio_queue(0.1, 0.2, 0.3, 0.4), keys)) == 3 * main.CHUNK_SIZE


# ── Wake word ──

class WakeModel:
    """Hears the wake word in every piece of sound that is louder than half."""
    def __init__(self):
        self.heard, self.resets = [], 0

    def predict(self, samples):
        assert samples.dtype == np.int16  # openWakeWord turns decimals into silence
        self.heard.append(int(samples[0]))
        return {"hey_jarvis": 0.9 if samples[0] > 16384 else main.WAKE_THRESHOLD - 0.1}

    def reset(self):
        self.resets += 1


def test_the_wake_word_model_hears_the_sound_at_its_real_volume():
    model = WakeModel()
    assert [main.heard_wake_word(chunk, model) for chunk in audio_queue(0.25, -2, 0.8).queue] == [False, False, True]
    assert model.heard == [8191, -32767, 26213]


def test_it_forgets_the_wake_word_once_it_has_heard_it():
    model = WakeModel()
    main.heard_wake_word(audio_queue(0.1).get(), model)
    assert model.resets == 0
    main.heard_wake_word(audio_queue(0.8).get(), model)
    assert model.resets == 1


def test_the_command_is_recorded_after_the_wake_word(monkeypatch):
    states = []
    monkeypatch.setattr(main, "set_state", states.append)
    monkeypatch.setattr(main, "record_command", lambda audio_q: f"{audio_q.qsize()} pieces")
    assert main.wait_for_command(audio_queue(0.1, 0.1, 0.8, 0.3), WakeModel(), threading.Event()) == "1 pieces"
    assert states == [main.STATE_WOKEN]


def test_its_own_answer_does_not_wake_it(monkeypatch):
    model, keys = WakeModel(), threading.Event()
    monkeypatch.setattr(main, "record_while_held", lambda audio_q, held: "keys")
    monkeypatch.setattr(main, "record_command", lambda audio_q: "woken by its own voice")
    predict = model.predict
    model.predict = lambda samples: (len(model.heard) == 3 and keys.set()) or predict(samples)
    answer = [0.8] * 20  # said while the last command ran; only the pause after it is still listened to
    assert main.wait_for_command(audio_queue(*answer, *[0.0] * 4), model, keys) == "keys"
    assert model.heard == [0] * 4


def test_the_keys_work_while_it_waits_for_the_wake_word(monkeypatch):
    model, keys = WakeModel(), threading.Event()
    keys.set()
    monkeypatch.setattr(main, "record_while_held", lambda audio_q, held: "keys")
    assert main.wait_for_command(audio_queue(0.8), model, keys) == "keys"
    assert model.heard == []


# ── Speech to text ──

def test_transcribe_joins_segments_and_retries_without_voice_detection(monkeypatch):
    calls = []

    class Whisper:
        def transcribe(self, audio, **options):
            calls.append(options)
            if "vad_filter" in options:
                raise RuntimeError("no VAD model")
            return [SimpleNamespace(text=" open "), SimpleNamespace(text="notepad ")], SimpleNamespace(language_probability=1.0)

    monkeypatch.setattr(main, "_whisper_model", Whisper())
    assert main.transcribe(np.zeros(10)) == ("open notepad", 1.0)
    assert len(calls) == 2
    assert calls[0]["initial_prompt"] == main.STT_SAMPLE


def test_whisper_may_repeat_its_sample_text_without_doing_harm():
    assert not main.is_stop_phrase(main.STT_SAMPLE)
    assert main.spoken_answer(main.STT_SAMPLE) is None


def test_dictation_endpoint_transcribes_posted_audio(monkeypatch):
    monkeypatch.setattr(main, "transcribe", lambda audio: (f"{len(audio)} samples", 0.987))
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    main.start_dictation_server(port)
    audio = np.zeros(1600, dtype=np.float32).tobytes()
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/stt", data=audio, timeout=30) as reply:
        assert json.load(reply) == {"text": "1600 samples", "confidence": 0.99}


# ── Talking to the backend ──

def test_commands_go_to_the_voice_chat_when_there_is_one(backend, monkeypatch):
    backend.replies = {"POST /command": {"reply": "a"}, "POST /chats/7/command": {"reply": "b"}}
    assert main.send_command("hello") == {"reply": "a"}
    monkeypatch.setattr(main, "VOICE_CHAT_ID", "7")
    assert main.send_command("hello") == {"reply": "b"}
    assert backend.requests[-1] == ("POST /chats/7/command", {"text": "hello"})


@pytest.mark.parametrize("result, said", [
    ({"reply": "The whole text of a long page", "spoken": "I put the text of the page in the chat."}, "I put the text of the page in the chat."),
    ({"reply": "It is noon."}, "It is noon."),
])
def test_long_replies_are_shown_not_read_out(backend, monkeypatch, result, said):
    spoken = []
    backend.replies = {"POST /command": result}
    monkeypatch.setattr(main, "speak", spoken.append)
    monkeypatch.setattr(main, "set_state", lambda state: None)
    monkeypatch.setattr("sys.argv", ["main.py", "--text", "read example.com"])
    main.main()
    assert spoken == [said]


def test_a_missing_backend_is_reported_not_raised():
    assert "error" in main.send_command("hello")
    assert main.approve_step("1") is False
    main.send_stop()


def test_the_voice_chat_is_reused(backend):
    backend.replies = {"GET /chats": [{"id": "1", "title": "Other"}, {"id": "2", "title": "Voice Session"}]}
    main.ensure_voice_chat()
    assert main.VOICE_CHAT_ID == "2"


def test_the_voice_chat_is_created_when_missing(backend):
    backend.replies = {"GET /chats": [], "POST /chats": {"id": "9"}}
    main.ensure_voice_chat()
    assert main.VOICE_CHAT_ID == "9"
    assert backend.requests[-1] == ("POST /chats", {"title": "Voice Session"})


# ── Approving by voice ──

def test_an_approval_request_is_read_out_and_then_listened_for(monkeypatch):
    message = {"event": "pending_approval", "data": {"step_id": "42", "description": "Tidy up", "summary": "Delete C:\\notes.txt"}}

    class Socket:
        messages = iter([json.dumps(message)])

        def recv(self):
            return next(self.messages, None) or (_ for _ in ()).throw(KeyboardInterrupt)

    spoken, asked, states = [], queue.Queue(), []
    monkeypatch.setattr(main, "set_state", states.append)
    monkeypatch.setattr(main.websocket, "create_connection", lambda url: Socket())
    monkeypatch.setattr(main, "speak", lambda text, speed=None: (spoken.append(text), states.append(main.STATE_RESPONSE)))
    monkeypatch.setattr(main, "listen_for_approval", asked.put)
    with pytest.raises(KeyboardInterrupt):
        main.ws_listener()
    assert spoken[0].startswith("I need your approval to delete C:\\notes.txt.")
    assert asked.get(timeout=30) == "42"
    assert states[-1] == main.STATE_AWAITING_APPROVAL


def test_a_click_ends_the_listening(monkeypatch):
    messages = iter([json.dumps({"event": "step_approved", "data": {"step_id": step}}) for step in ("another one", "42")])
    seen = []

    class Socket:
        def recv(self):
            seen.append(main._asked_about)
            return next(messages, None) or (_ for _ in ()).throw(KeyboardInterrupt)

    monkeypatch.setattr(main.websocket, "create_connection", lambda url: Socket())
    monkeypatch.setattr(main, "_asked_about", "42")
    with pytest.raises(KeyboardInterrupt):
        main.ws_listener()
    assert seen == ["42", "42", None]
    assert list(main.sentences(audio_queue(0.5, *[0] * 6), 1, wanted=lambda: main._asked_about == "42")) == []


def test_sentences_are_split_at_pauses_and_none_is_missed():
    said = audio_queue(*[0] * 9, 0.5, 0, 0.5, *[0] * 6, 0.3, *[0] * 8, 0.4)
    assert [len(piece) // main.CHUNK_SIZE for piece in main.sentences(said, said.qsize() * 0.08)] == [3 + 3 + 6, 7, 2 + 1]


@pytest.fixture
def answer(monkeypatch):
    """Returns what listen_for_approval does when it hears these sentences."""
    def run(*sentences):
        decisions, heard = [], iter(sentences)

        class Microphone:
            def __init__(self, callback, **options):
                self.callback = callback

            def __enter__(self):
                for level in ([0.5] + [0] * 6) * len(sentences):
                    self.callback(np.full((main.CHUNK_SIZE, 1), level, dtype=np.float32), main.CHUNK_SIZE, None, None)

            def __exit__(self, *error):
                pass

        monkeypatch.setattr(main.sd, "InputStream", Microphone)
        monkeypatch.setattr(main, "APPROVAL_SECONDS", len(sentences) * 7 * 0.08)
        monkeypatch.setattr(main.time, "sleep", lambda seconds: None)
        monkeypatch.setattr(main, "speak", lambda text, speed=None: None)
        monkeypatch.setattr(main, "transcribe", lambda audio: (next(heard), 1.0))
        monkeypatch.setattr(main, "approve_step", lambda step: decisions.append("approved"))
        monkeypatch.setattr(main, "reject_step", lambda step: decisions.append("rejected"))
        monkeypatch.setattr(main, "_asked_about", "42")
        main._tts_finished.set()
        main.listen_for_approval("42")
        return decisions
    return run


def test_a_question_first_and_the_answer_after_it(answer):
    assert answer("What does this do?", "Yes, go ahead.") == ["approved"]


def test_a_no_right_after_the_yes_counts(answer):
    assert answer("Yes.", "Wait, no!") == ["rejected"]
    assert answer("Yes.", "Thank you.") == ["approved"]


SPOKEN = json.loads((Path(__file__).parent / "spoken_answers.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("sentence, expected", SPOKEN)
def test_spoken_answers(answer, sentence, expected):
    assert answer(sentence) == {True: ["approved"], False: ["rejected"], None: []}[expected]
