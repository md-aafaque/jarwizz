"""
Jarwizz Voice Service — Main entry point.
Pipeline: wake-word → record → transcribe → POST to backend → TTS response.
Includes: stop phrase listener, 6 listening states, low-confidence handling.
"""
import sys
import os
import json
import re
import time
import queue
import threading
import argparse
import traceback
import urllib.request
import urllib.error
from contextlib import contextmanager

import numpy as np
import sounddevice as sd
import websocket  # websocket-client

# Windows console is cp1252 by default and chokes on emoji (e.g. 😊) from LLM replies.
# Force UTF-8 so print/speak never crashes the voice loop.
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

# ── Push-to-talk hotkey (Ctrl+Shift hold) ──
# hotkey.start() picks evdev on Linux (works under Wayland, where pynput's X11
# hooks never see key events) and pynput elsewhere.
import hotkey as _hotkey

hotkey_event = threading.Event()  # set while the Ctrl+Shift combo is held
VOICE_CHAT_ID = None  # stable chat session for conversational context

# ── Paths ──
SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
STT_DIR = os.path.join(SERVICE_DIR, "stt")
TTS_DIR = os.path.join(SERVICE_DIR, "tts")
WAKE_DIR = os.path.join(SERVICE_DIR, "wakeword")

sys.path.insert(0, STT_DIR)
sys.path.insert(0, TTS_DIR)

# ── Config ──
BACKEND_URL = os.environ.get("BACKEND_URL", "http://127.0.0.1:4000")
BACKEND_WS = os.environ.get("BACKEND_WS", "ws://127.0.0.1:4000/ws")
SAMPLE_RATE = 16000

# Live speaking rate (Piper length_scale). Lower = faster. Adjustable at runtime
# when the user asks to speak faster / slower.
current_speed = float(os.environ.get("JARWIZZ_SPEED", "0.9"))


def detect_speed_intent(text):
    """If the user is asking to change speaking speed, return a new length_scale.
    Otherwise return None. We handle this locally so the assistant can actually
    change its voice instead of just talking about it."""
    t = text.lower()
    if "speak" not in t and "speed" not in t and "faster" not in t and "slower" not in t:
        return None
    if "faster" in t or "speed up" in t or "quicker" in t:
        return max(0.5, round(current_speed * 0.8, 2))
    if "slower" in t or "slow down" in t:
        return min(1.6, round(current_speed * 1.25, 2))
    return None
CHUNK_SIZE = 1280  # 80ms
WAKE_THRESHOLD = 0.5  # "Hey Jarvis" scores 0.8 to 1, "Hey Jarwizz" mostly more than 0.5, other speech less
SILENCE_THRESHOLD = 0.01
SILENCE_TIMEOUT = 1.5  # seconds of silence to stop recording
MAX_RECORD_SECONDS = 10
LOW_CONFIDENCE_THRESHOLD = 0.4

# ── Listening states (from 03-VOICE-INTERFACE.md §3) ──
STATE_IDLE = "idle"
STATE_WOKEN = "woken"
STATE_PROCESSING = "processing"
STATE_AWAITING_APPROVAL = "awaiting_approval"
STATE_EXECUTING = "executing"
STATE_RESPONSE = "response"

current_state = STATE_IDLE
state_listeners = []


def set_state(new_state):
    global current_state
    old = current_state
    current_state = new_state
    for cb in state_listeners:
        try:
            cb(old, new_state)
        except Exception:
            pass


def on_state_change(old, new):
    icons = {
        STATE_IDLE: "●",
        STATE_WOKEN: "◉",
        STATE_PROCESSING: "◎",
        STATE_AWAITING_APPROVAL: "◈",
        STATE_EXECUTING: "◉◉",
        STATE_RESPONSE: "◇",
    }
    print(f"  [STATE] {icons.get(new, '?')} {new}")


state_listeners.append(on_state_change)


# ── Broadcast state to the backend (relayed to the orb + dashboard) ──
# The voice service owns the real mic/processing lifecycle, so it is the
# source of truth for the orb's appearance. We send every state change over
# WS; the backend re-broadcasts it to all connected clients.
_vs_lock = threading.Lock()
_vs_ws = None


def send_voice_state(state):
    global _vs_ws
    try:
        if _vs_ws is None:
            _vs_ws = websocket.create_connection(BACKEND_WS, timeout=3)
        with _vs_lock:
            _vs_ws.send(json.dumps({"event": "voice_state", "data": {"state": state}}))
    except Exception as e:
        # Don't let a dropped socket break the voice loop; retry next time.
        _vs_ws = None


_STATE_TO_ORB = {
    STATE_IDLE: "idle",
    STATE_WOKEN: "listening",
    STATE_PROCESSING: "processing",
    STATE_AWAITING_APPROVAL: "awaiting_approval",
    STATE_EXECUTING: "executing",
    STATE_RESPONSE: "response",
}


def _broadcast_state(_old, new):
    send_voice_state(_STATE_TO_ORB.get(new, "idle"))


state_listeners.append(_broadcast_state)


# ── TTS via Piper ──

_speech = threading.Lock()  # one sentence at a time
_turn = threading.Lock()  # either Jarwizz talks or a command is recorded
_talking = threading.Event()  # what the microphone hears now is Jarwizz


@contextmanager
def my_turn():
    with _turn:
        set_state(STATE_RESPONSE)
        _talking.set()
        try:
            yield
        finally:
            _talking.clear()


def speak(text, speed=None, wanted=lambda: True):
    """Speak text using Piper TTS. `speed` overrides the global length_scale.
    Ends early when the user holds Ctrl+Shift to say something, or when it isn't wanted anymore."""
    # Sanitize for Windows console and for Piper (strip emoji that Piper can't phonemize)
    safe = text.encode('utf-8', errors='replace').decode('utf-8', errors='replace')
    # Remove emoji/surrogates for TTS — Piper is English phonemes only
    try:
        safe_tts = safe.encode('ascii', errors='ignore').decode()
        if not safe_tts.strip():
            safe_tts = safe
    except Exception:
        safe_tts = safe
    print(f"  [TTS] {safe}")  # safe for UTF-8 console
    try:
        from speak import speak_piper
        with _speech:
            speak_piper(safe_tts, speed=speed, turn=my_turn(), interrupted=lambda: hotkey_event.is_set() or not wanted())
    except Exception as e:
        print(f"  [TTS] Error: {e}")
        print(f"  [TTS] (spoken): {safe}")


# ── STT via faster-whisper ──

_whisper_model = None

# Shows Whisper how to write the name, which it otherwise hears as "Charles" or "John was". When a sound is
# unclear, Whisper sometimes repeats this text, so it must not contain a command.
STT_SAMPLE = "Hello Jarwizz. Thank you, Jarwizz."


def get_whisper_model():
    global _whisper_model
    if _whisper_model is None:
        from faster_whisper import WhisperModel
        _whisper_model = WhisperModel("small", device="cpu", compute_type="int8")
    return _whisper_model


def transcribe(audio_np):
    """Transcribe audio numpy array. Returns (text, confidence)."""
    model = get_whisper_model()
    try:
        segments, info = model.transcribe(
            audio_np,
            language="en",
            initial_prompt=STT_SAMPLE,
            condition_on_previous_text=False,  # prevents first-word repetition loops
            vad_filter=True,                    # trims leading noise/silence artifacts
            vad_parameters={"min_silence_duration_ms": 250},
        )
    except Exception:
        segments, info = model.transcribe(audio_np, language="en")
    full_text = " ".join(s.text.strip() for s in segments)
    confidence = info.language_probability
    return full_text.strip(), confidence


# ── Wake-word detection ──

def init_wakeword():
    from openwakeword.model import Model as OwwModel
    return OwwModel(wakeword_models=["hey_jarvis"], inference_framework="onnx")


def heard_wake_word(chunk, model):
    """True if this piece of sound completes the wake word."""
    # The model wants 16-bit samples. The microphone's numbers from -1 to 1 would all be cut to 0, which is silence.
    scores = model.predict((np.clip(chunk, -1, 1) * 32767).astype(np.int16))
    if max(scores.values()) < WAKE_THRESHOLD:
        return False
    model.reset()  # otherwise it still remembers the word after the command, and wakes up again
    return True


# ── Record audio after wake ──

def flush_stale_audio(audio_q, keep_chunks=4):
    """Discard stale buffered chunks (wake-word tail) so commands aren't corrupted.
    Keeps the last ~0.3s so the first word of the command isn't clipped."""
    stale = []
    while True:
        try:
            stale.append(audio_q.get_nowait())
        except queue.Empty:
            break
    for chunk in stale[-keep_chunks:]:
        audio_q.put(chunk)


def microphone(audio_q):
    """Puts what the microphone hears into the queue, in pieces of 80 ms, except while Jarwizz talks."""
    def hear(sound, *_):
        if not _talking.is_set():
            audio_q.put(sound.copy().flatten())

    return sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="float32", blocksize=CHUNK_SIZE, callback=hear)


def record_command(audio_stream):
    """Record until silence or max duration. Returns numpy array."""
    frames = []
    silence_start = None

    print("  Listening... (speak now)")
    for _ in range(0, int(MAX_RECORD_SECONDS * SAMPLE_RATE / CHUNK_SIZE)):
        try:
            data = audio_stream.get(timeout=0.5)
        except queue.Empty:
            continue

        frames.append(data)
        amplitude = np.max(np.abs(data))

        if amplitude < SILENCE_THRESHOLD:
            if silence_start is None:
                silence_start = time.time()
            elif time.time() - silence_start > SILENCE_TIMEOUT:
                break
        else:
            silence_start = None

    if not frames:
        return np.array([], dtype=np.float32)

    return np.concatenate(frames)


def record_while_held(audio_q, held_event, max_seconds=20):
    """Hold-to-talk: record only while the push-to-talk combo is held.
    Stops on key release (or max_seconds) — no silence-timeout truncation."""
    flush_stale_audio(audio_q)
    print("  Listening... (hold Ctrl+Shift, release to send)")
    frames = []
    start = time.time()
    while held_event.is_set() and (time.time() - start) < max_seconds:
        try:
            data = audio_q.get(timeout=0.5)
        except queue.Empty:
            continue
        frames.append(data)
    if not frames:
        return np.array([], dtype=np.float32)
    return np.concatenate(frames)


def wait_for_command(audio_q, model, held_event, wanted=lambda: True):
    """Wait for Ctrl+Shift or, if there is a model for it, the wake word, and record the command.
    Returns None once that isn't wanted anymore."""
    last = np.array([], dtype=np.float32)
    while wanted():
        if held_event.is_set():
            set_state(STATE_WOKEN)
            with _turn:  # the first word can begin just before the keys are noticed
                return np.concatenate([last, record_while_held(audio_q, held_event)])
        try:
            last = audio_q.get(timeout=0.1)
        except queue.Empty:
            continue
        if model and heard_wake_word(last, model):
            set_state(STATE_WOKEN)
            print("[VOICE] Woken! Recording command...")
            with _turn:
                return record_command(audio_q)
    return None


# ── Backend communication ──

def ensure_voice_chat():
    """Create/reuse a stable 'Voice Session' chat so the assistant keeps
    conversational context across voice commands."""
    global VOICE_CHAT_ID
    try:
        with urllib.request.urlopen(f"{BACKEND_URL}/chats", timeout=10) as resp:
            chats = json.loads(resp.read())
        for c in chats:
            if c.get("title") == "Voice Session":
                VOICE_CHAT_ID = c["id"]
                return
    except Exception:
        pass
    try:
        req = urllib.request.Request(
            f"{BACKEND_URL}/chats",
            data=json.dumps({"title": "Voice Session"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            chat = json.loads(resp.read())
        VOICE_CHAT_ID = chat.get("id")
        print(f"  [CHAT] Voice session: {VOICE_CHAT_ID}")
    except Exception as e:
        print(f"  [CHAT] Could not create voice chat: {e} (no context across turns)")


def send_command(text):
    """POST command to backend and return result. Uses the chat-aware endpoint
    when a voice session exists, so conversation context is preserved."""
    import urllib.request
    import urllib.error

    if VOICE_CHAT_ID:
        url = f"{BACKEND_URL}/chats/{VOICE_CHAT_ID}/command"
    else:
        url = f"{BACKEND_URL}/command"
    payload = json.dumps({"text": text}).encode()
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read())
    except urllib.error.URLError as e:
        print(f"  [BACKEND] Error: {e}")
        return {"error": str(e)}


def spoken_reply(result):
    """What to say when a command is done. "spoken" leaves out what is better read than heard, such as the text of a page."""
    return result.get("spoken") or result.get("reply") or "Done."


def stop_everything():
    """The spoken kill switch. Says "Stopped." only if the backend has confirmed it."""
    import urllib.request
    req = urllib.request.Request(f"{BACKEND_URL}/stop", method="POST")
    try:
        urllib.request.urlopen(req, timeout=5)
    except Exception as e:
        print(f"  [BACKEND] Stop failed: {e}")
        speak("I could not stop it, because the backend does not answer.")
    else:
        speak("Stopped.")


def approve_step(step_id):
    """POST approve to backend."""
    import urllib.request
    req = urllib.request.Request(f"{BACKEND_URL}/approve/{step_id}", method="POST")
    try:
        urllib.request.urlopen(req, timeout=5)
        return True
    except Exception:
        return False


def reject_step(step_id):
    """POST reject to backend."""
    import urllib.request
    req = urllib.request.Request(f"{BACKEND_URL}/reject/{step_id}", method="POST")
    try:
        urllib.request.urlopen(req, timeout=5)
        return True
    except Exception:
        return False


# ── Voice approval (yes / no) while a plan is paused for confirmation ──

# Tested against tests/spoken_answers.json.
YES_WORDS = {"yes", "yeah", "yep", "yup", "sure", "confirm", "confirmed", "approve", "approved"}
NO_WORDS = {"no", "nope", "nah", "not", "never", "don't", "dont", "reject", "rejected", "deny", "cancel", "stop"}
# May come with a yes ("okay, go ahead and send it") but prove nothing alone
FILLER_WORDS = {"ok", "okay", "please", "go", "ahead", "do", "it", "that", "this", "and", "i", "continue", "proceed", "send", "submit", "delete", "open"}


def spoken_answer(text):
    """True for a clear yes, False for any no, None when it could be something else."""
    words = re.findall(r"[a-z']+", text.lower().replace("’", "'"))
    if NO_WORDS.intersection(words):
        return False
    agrees = YES_WORDS.intersection(words) or re.search(r"\b(go ahead|do it)\b", " ".join(words))
    return True if agrees and YES_WORDS.union(FILLER_WORDS).issuperset(words) else None


APPROVAL_SECONDS = 20  # how long it listens for the answer
_approval_lock = threading.Lock()
_asked_about = None  # the step whose approval is still open


def sentences(audio_q, seconds, wanted=lambda: True):
    """Yields what is said within this time, piece by piece, split at pauses of half a second.
    Nothing is missed while the caller transcribes a piece, because the queue keeps filling."""
    said, quiet = [], None  # quiet: silent chunks since the last sound, None before the first one
    for _ in range(round(seconds * SAMPLE_RATE / CHUNK_SIZE)):
        try:
            chunk = audio_q.get(timeout=2)
        except queue.Empty:
            if _talking.is_set():
                continue
            return  # the microphone stopped
        if not wanted():
            return
        said.append(chunk)
        if np.max(np.abs(chunk)) >= SILENCE_THRESHOLD:
            quiet = 0
        elif quiet is None:
            said = said[-3:]  # the moment before the first sound belongs to it
        else:
            quiet += 1
        if quiet is not None and (quiet >= 6 or len(said) >= 60):
            yield np.concatenate(said)
            said, quiet = [], None
    if quiet is not None:
        yield np.concatenate(said)


def said_meanwhile(audio_q):
    """What was recorded while the last piece was being transcribed, or None if that was silence."""
    chunks = []
    while not audio_q.empty():
        chunks.append(audio_q.get())
    return np.concatenate(chunks) if chunks and np.max(np.abs(chunks)) >= SILENCE_THRESHOLD else None


def ask_for_approval(step_id, question):
    """Read out a pending approval, and answer it by voice. Runs in its own thread with its own recording,
    because the shared queue belongs to the main loop."""
    # The step before may have been decided by a click a moment ago. Then its thread is about to end.
    if not _approval_lock.acquire(timeout=10):
        return

    def undecided():
        return _asked_about == step_id

    audio_q = queue.Queue()
    try:
        speak(question, wanted=undecided)
        if not undecided():
            return
        set_state(STATE_AWAITING_APPROVAL)  # speaking has changed it
        time.sleep(0.4)  # the question may still echo

        print(f"  [APPROVAL] Listening for yes/no (step {step_id[:8]})...")
        with microphone(audio_q):
            for sentence in sentences(audio_q, APPROVAL_SECONDS, undecided):
                text, _conf = transcribe(sentence)
                print(f"  [APPROVAL STT] '{text}'")
                answer = spoken_answer(text)
                more = said_meanwhile(audio_q) if answer else None
                if more is not None:  # "Yes..." may go on with "wait, no!"
                    text, _conf = transcribe(more)
                    print(f"  [APPROVAL STT] '{text}'")
                    answer = spoken_answer(text) is not False
                if answer is None or not undecided():
                    continue
                print(f"  [APPROVAL] -> {'approved' if answer else 'rejected'}")
                speak("Approved." if answer else "Rejected.")
                (approve_step if answer else reject_step)(step_id)
                return
    finally:
        _approval_lock.release()


# ── Stop phrase handling ──

STOP_PHRASES = ["jarwizz stop", "stop", "halt", "cancel", "never mind", "nevermind"]


def is_stop_phrase(text):
    """Check already-transcribed text for stop phrases (no extra STT pass)."""
    lower = text.lower().strip()
    return any(phrase in lower for phrase in STOP_PHRASES)


# ── Listening while a command runs ──

def work_on(text, audio_q, model):
    """Send a command to the backend, and listen for "stop" until it is done.
    Returns the result, or None if there is nothing more to say."""
    done = []

    def work():
        try:
            done.append(send_command(text))
        except Exception as e:  # it took too long, for example because an approval waits for a click
            print(f"  [BACKEND] No answer: {e}")
            done.append(None)

    threading.Thread(target=work, daemon=True).start()
    while (audio_np := wait_for_command(audio_q, model, hotkey_event, wanted=lambda: not done)) is not None:
        said, _conf = transcribe(audio_np)
        print(f"  [STT] '{said}' (still working on '{text}')")
        if is_stop_phrase(said):
            stop_everything()
            return None
        if said and not _approval_lock.locked():  # otherwise it can be the answer to the question
            speak(("That waits for your click." if _asked_about else "I'm still working on that.") + " Say stop to cancel it.")
        set_state(STATE_AWAITING_APPROVAL if _asked_about else STATE_EXECUTING)
    return done[0]


# ── Low-confidence handling ──

def handle_low_confidence(text, conf):
    """Handle low-confidence transcription per §6."""
    print(f"  [LOW CONFIDENCE] text='{text}' conf={conf:.2f}")
    speak(f"Sorry, I didn't catch that clearly. Did you say: {text}? Say yes to proceed or try again.")
    # In a full implementation, wait for spoken "yes" here.
    # For now, proceed with caution flag.
    return True  # flagged


# ── WebSocket listener for backend events ──

def ws_listener():
    """Connect to backend WebSocket and react to events."""
    global _asked_about
    while True:
        try:
            # No recv timeout — blocking receive avoids reconnect churn that
            # could drop pending_approval events
            ws = websocket.create_connection(BACKEND_WS)
            print(f"  [WS] Connected to {BACKEND_WS}")

            while True:
                raw = ws.recv()
                msg = json.loads(raw)
                event = msg.get("event", "")
                data = msg.get("data", {})

                if event == "pending_approval":
                    set_state(STATE_AWAITING_APPROVAL)
                    # What the backend is about to do, not how the model describes it
                    summary = data.get("summary") or data.get("description") or "do something"
                    desc = summary[:1].lower() + summary[1:]
                    question = f"I need your approval to {desc}. Say yes to proceed, or no to cancel."
                    _asked_about = data.get("step_id", "")
                    threading.Thread(target=ask_for_approval, args=(_asked_about, question), daemon=True).start()

                elif event == "stop" or (event in ("step_approved", "step_rejected") and data.get("step_id") == _asked_about):
                    _asked_about = None  # decided, perhaps by a click, so stop listening for the answer

                elif event == "step_completed":
                    set_state(STATE_EXECUTING)
                    desc = data.get("description", "step")
                    print(f"  [STEP] Completed: {desc}")

                elif event == "plan_created":
                    steps = data.get("plan", {}).get("steps", [])
                    set_state(STATE_PROCESSING)
                    print(f"  [PLAN] {len(steps)} step(s)")

        except Exception as e:
            print(f"  [WS] Disconnected: {e}, reconnecting in 3s...")
            _asked_about = None  # it won't hear about a decision now
            time.sleep(3)


# ── Main loop ──

def start_dictation_server(port=8100):
    """Serve POST /stt with a 16 kHz mono float32 PCM body -> {text, confidence}.
    Lets the Electron dashboard do voice dictation through the same local
    whisper model (Chromium's SpeechRecognition has no Google key in Electron)."""
    import http.server

    class Handler(http.server.BaseHTTPRequestHandler):
        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_POST(self):
            if self.path != "/stt":
                self.send_response(404)
                self._cors()
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            try:
                audio = np.frombuffer(raw, dtype=np.float32)
                text, conf = transcribe(audio)
                body = json.dumps({"text": text, "confidence": round(float(conf), 2)}).encode()
                self.send_response(200)
            except Exception as e:
                body = json.dumps({"error": str(e)}).encode()
                self.send_response(500)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            print(f"  [DICTATE] {fmt % args}")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"[VOICE] Dictation endpoint: http://127.0.0.1:{port}/stt")


def main():
    parser = argparse.ArgumentParser(description="Jarwizz Voice Service")
    parser.add_argument("--wake", action="store_true", help="Also listen for 'Hey Jarvis' all the time")
    parser.add_argument("--always", action="store_true", help="Continuous listening (no hotkey) — legacy mode")
    parser.add_argument("--text", type=str, help="Send a text command directly (no voice)")
    parser.add_argument("--test-stop", action="store_true", help="Test stop phrase detection")
    args = parser.parse_args()

    # Text-only mode
    if args.text:
        print(f"[TEXT] Sending: '{args.text}'")
        set_state(STATE_PROCESSING)
        result = send_command(args.text)
        print(f"[TEXT] Result: {json.dumps(result, indent=2)[:500]}")
        if "error" not in result:
            speak(spoken_reply(result))
        else:
            speak(f"Error: {result['error']}")
        return

    # Start WebSocket listener in background
    ws_thread = threading.Thread(target=ws_listener, daemon=True)
    ws_thread.start()

    # Establish a stable voice chat session for conversational context
    ensure_voice_chat()

    # Init wake-word model only when enabled (v1 defaults to direct listening)
    oww = None
    if args.wake:
        oww = init_wakeword()
        print(f"[VOICE] Wake-word model loaded. Say 'Hey Jarvis' to start.")

    # v1: push-to-talk always available; wakeword is additional when --wake is set
    hotkey_mode = not args.always

    if hotkey_mode:
        try:
            backend = _hotkey.start(hotkey_event)
            if args.wake:
                print(f"[VOICE] Push-to-talk via {backend}: HOLD Ctrl+Shift, speak, RELEASE to send. (+ wakeword 'Hey Jarvis' also active)")
            else:
                print(f"[VOICE] Push-to-talk via {backend}: HOLD Ctrl+Shift, speak, RELEASE to send. (Not always listening.)")
        except Exception as e:
            print(f"[VOICE] Push-to-talk unavailable ({e}) — falling back to continuous listen.")
            hotkey_mode = False

    if not hotkey_mode and not args.wake:
        print(f"[VOICE] Direct-listen mode (v1). Speak a command any time.")
    try:
        start_dictation_server()
    except Exception as e:
        print(f"[VOICE] Dictation endpoint unavailable: {e}")
    set_state(STATE_IDLE)

    # Audio stream
    audio_q = queue.Queue()

    def handle_audio(audio_np, args):
        global current_speed
        try:
            if len(audio_np) < SAMPLE_RATE * 0.3:
                print("  [VOICE] Too short, ignoring.")
                return

            # Transcribe ONCE — reused for stop-phrase check AND the command
            # (previously every clip was transcribed twice, a big slowdown)
            set_state(STATE_PROCESSING)
            text, conf = transcribe(audio_np)
            print(f"  [STT] '{text}' (confidence: {conf:.2f})")

            if not text:
                speak("I didn't hear anything. Try again.")
                return

            # Check for stop phrase using the same transcript
            if args.test_stop or is_stop_phrase(text):
                print("  [VOICE] Stop phrase detected!")
                stop_everything()
                return

            if _approval_lock.locked() and spoken_answer(text) is not None:
                return  # not a command, but an answer that ask_for_approval hears itself

            if conf < LOW_CONFIDENCE_THRESHOLD:
                handle_low_confidence(text, conf)

            # Live speed change — handled locally, not sent to the planner.
            new_speed = detect_speed_intent(text)
            if new_speed is not None:
                current_speed = new_speed
                speak(f"Sure, I'll speak a bit {'faster' if new_speed < 0.9 else 'slower'} now.", speed=current_speed)
                return

            # Send to backend
            print(f"  [CMD] Sending to backend: '{text}'")
            result = work_on(text, audio_q, oww)
            if result is None:
                return

            if "error" in result:
                speak(f"Error: {result['error']}")
                return

            speak(spoken_reply(result))

            set_state(STATE_RESPONSE)
        except Exception as exc:
            print(f"  [ERROR] command handling failed, continuing loop: {exc}")
            traceback.print_exc()
        finally:
            set_state(STATE_RESPONSE)
            time.sleep(0.5)

    with microphone(audio_q):
        while True:
            set_state(STATE_AWAITING_APPROVAL if _asked_about else STATE_IDLE)

            if args.wake or hotkey_mode:
                ways = ["say 'Hey Jarvis'"] * args.wake + ["hold Ctrl+Shift"] * hotkey_mode
                print(f"\n[VOICE] To talk, {' or '.join(ways)}...")
                audio_np = wait_for_command(audio_q, oww, hotkey_event)
            else:
                print("\n[VOICE] Listening for command (continuous)...")
                audio_np = record_command(audio_q)

            handle_audio(audio_np, args)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n[VOICE] Shutting down.")
    except Exception as e:
        traceback.print_exc()
        sys.exit(1)
