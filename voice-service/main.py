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
WAKE_THRESHOLD = 0.15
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

def speak(text, speed=None):
    """Speak text using Piper TTS. `speed` overrides the global length_scale."""
    set_state(STATE_RESPONSE)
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
        speak_piper(safe_tts, speed=speed)
    except Exception as e:
        print(f"  [TTS] Error: {e}")
        print(f"  [TTS] (spoken): {safe}")


# ── STT via faster-whisper ──

_whisper_model = None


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


def detect_wake_word(audio_queue, oww_model):
    """Continuously feed audio chunks to wake-word model. Returns True on detection."""
    while True:
        try:
            chunk = audio_queue.get(timeout=0.5)
        except queue.Empty:
            continue
        scores = oww_model.predict(chunk)
        for name, score in scores.items():
            if score > WAKE_THRESHOLD:
                return True
    return False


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


def send_stop():
    """POST stop to backend."""
    import urllib.request
    req = urllib.request.Request(f"{BACKEND_URL}/stop", method="POST")
    try:
        urllib.request.urlopen(req, timeout=5)
    except Exception:
        pass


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

# The dashboard answers approvals with the same rules: frontend/src/spokenAnswer.js.
# Both are tested against tests/spoken_answers.json.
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


_approval_lock = threading.Lock()
_tts_finished = threading.Event()  # set when the approval prompt finished playing


def listen_for_approval(step_id, max_attempts=4):
    """Record short clips and answer a pending approval by voice.
    Runs in its own thread with a one-shot recording (not the shared queue,
    which belongs to the wake-word loop)."""
    if not step_id or not _approval_lock.acquire(blocking=False):
        return

    print(f"  [APPROVAL] Listening for yes/no (step {step_id[:8]})...")
    try:
        # Don't record our own TTS prompt — wait until it finished playing
        _tts_finished.wait(timeout=15)
        time.sleep(0.4)

        for attempt in range(max_attempts):
            recording = sd.rec(int(2.5 * SAMPLE_RATE), samplerate=SAMPLE_RATE, channels=1, dtype="float32")
            sd.wait()
            audio_np = recording.flatten().astype(np.float32)

            if np.max(np.abs(audio_np)) < SILENCE_THRESHOLD:
                continue

            text, _conf = transcribe(audio_np)
            lower = text.lower().strip()
            print(f"  [APPROVAL STT] '{lower}'")
            if not lower:
                continue

            answer = spoken_answer(text)
            if answer is True:
                print("  [APPROVAL] -> approved")
                speak("Approved.")
                approve_step(step_id)
                return
            if answer is False:
                print("  [APPROVAL] -> rejected")
                speak("Rejected.")
                reject_step(step_id)
                return
    finally:
        _approval_lock.release()


# ── Stop phrase handling ──

STOP_PHRASES = ["jarwizz stop", "stop", "halt", "cancel", "never mind", "nevermind"]


def is_stop_phrase(text):
    """Check already-transcribed text for stop phrases (no extra STT pass)."""
    lower = text.lower().strip()
    return any(phrase in lower for phrase in STOP_PHRASES)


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
                    step_id = data.get("step_id", "")
                    _tts_finished.clear()
                    speak(f"I need your approval to {desc}. Say yes to proceed, or no to cancel.")
                    _tts_finished.set()
                    threading.Thread(
                        target=listen_for_approval, args=(step_id,), daemon=True
                    ).start()

                elif event == "step_completed":
                    set_state(STATE_EXECUTING)
                    desc = data.get("description", "step")
                    print(f"  [STEP] Completed: {desc}")

                elif event == "step_error":
                    desc = data.get("description", "step")
                    err = data.get("error", "unknown error")
                    speak(f"There was an error: {err}")

                elif event == "plan_created":
                    steps = data.get("plan", {}).get("steps", [])
                    set_state(STATE_PROCESSING)
                    print(f"  [PLAN] {len(steps)} step(s)")

        except Exception as e:
            print(f"  [WS] Disconnected: {e}, reconnecting in 3s...")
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
    parser.add_argument("--wake", action="store_true", help="Enable wake-word detection (off by default in v1; train a custom model first)")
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
            steps = result.get("results", [])
            reply_text = result.get("reply")
            if reply_text:
                speak(reply_text)
            else:
                answer_text = None
                for s in steps:
                    ot = (s.get("output") or {}).get("text")
                    if ot and s.get("action_type") in ("answer_question", "summarize", "llm"):
                        answer_text = ot
                        break
                speak(answer_text or "Done.")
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

    def audio_callback(indata, frames, time_info, status):
        audio_q.put(indata.copy().flatten())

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
                send_stop()
                speak("Stopped.")
                return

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
            result = send_command(text)

            if "error" in result:
                speak(f"Error: {result['error']}")
                return

            # Speak the backend's conversational reply when present. The backend
            # already returns a clean, natural line (an answer, or a short
            # "details in the chat" acknowledgement) so we never narrate steps.
            steps = result.get("results", [])
            reply_text = result.get("reply")
            if reply_text:
                speak(reply_text)
            else:
                answer_text = None
                for s in steps:
                    ot = (s.get("output") or {}).get("text")
                    if ot and s.get("action_type") in ("answer_question", "summarize", "llm"):
                        answer_text = ot
                        break
                if answer_text:
                    speak(answer_text)
                else:
                    errors = sum(1 for s in steps if s.get("status") == "error")
                    # Pure actions (open/type/scroll) — keep it human, no counts.
                    if errors:
                        speak("One of the steps hit a snag, but I finished the rest.")
                    else:
                        speak("Done.")

            set_state(STATE_RESPONSE)
        except Exception as exc:
            print(f"  [ERROR] command handling failed, continuing loop: {exc}")
            traceback.print_exc()
        finally:
            set_state(STATE_RESPONSE)
            time.sleep(0.5)

    with sd.InputStream(
        samplerate=SAMPLE_RATE,
        channels=1,
        dtype="float32",
        blocksize=CHUNK_SIZE,
        callback=audio_callback,
    ):
        while True:
            set_state(STATE_IDLE)

            if args.wake and hotkey_mode:
                # Both wakeword and push-to-talk active — wait for either
                print("\n[VOICE] Waiting for 'Hey Jarvis' or Ctrl+Shift...")
                audio_np = None
                while audio_np is None:
                    # Hotkey has priority — check without blocking
                    if hotkey_event.is_set():
                        set_state(STATE_WOKEN)
                        audio_np = record_while_held(audio_q, hotkey_event)
                        break
                    try:
                        chunk = audio_q.get(timeout=0.1)
                    except queue.Empty:
                        continue
                    scores = oww.predict(chunk)
                    for name, score in scores.items():
                        if score > WAKE_THRESHOLD:
                            set_state(STATE_WOKEN)
                            print("[VOICE] Woken! Recording command...")
                            try:
                                speak("")
                            except Exception:
                                pass
                            flush_stale_audio(audio_q)
                            audio_np = record_command(audio_q)
                            break
                # audio_np is now set from either path
            elif args.wake:
                print("\n[VOICE] Waiting for wake word...")

                # Continuous wake-word detection
                wake_detected = detect_wake_word(audio_q, oww)
                if not wake_detected:
                    continue

                # Woken!
                set_state(STATE_WOKEN)
                print("[VOICE] Woken! Recording command...")
                try:
                    speak("")  # silence to trigger audio device
                except Exception:
                    pass

                # Discard buffered wake-word tail so it doesn't corrupt the command
                flush_stale_audio(audio_q)

                # Record command
                audio_np = record_command(audio_q)
            elif hotkey_mode:
                set_state(STATE_IDLE)
                print("\n[VOICE] Press & HOLD Ctrl+Shift to talk...")
                hotkey_event.wait()
                set_state(STATE_WOKEN)  # broadcast 'listening' so the orb centers
                audio_np = record_while_held(audio_q, hotkey_event)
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
