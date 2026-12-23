# Local Setup Guide (100% Free Stack)

Follow in order. Each step is independently testable before moving on.

## 0. Prerequisites

- Node.js 22+, npm
- Python 3.10+
- Git
- A working microphone and speakers
- GPU with 8GB+ VRAM is a strong nice-to-have, not required to start — on the current dev machine (AMD RX 5500M, Navi 14 / gfx1012) llama.cpp with the **Vulkan** backend is the supported local path (ROCm is not officially supported on this GPU; see `02-ARCHITECTURE.md` §2). Vulkan drivers must be installed and up to date.
- Vulkan runtime/drivers: on Windows install the latest AMD Adrenalin driver (includes Vulkan); on Linux install `mesa-vulkan-drivers` / `vulkan-tools` for your distro and confirm `vulkaninfo` runs.

```bash
node -v && npm -v && python3 --version && git --version
vulkaninfo --summary   # should list your GPU — if this fails, fix Vulkan before continuing
```

## 1. Install llama.cpp with Vulkan (local model runtime)

Do **not** use ROCm on the RX 5500M — it is not officially supported on this GPU. The correct local path is llama.cpp with the Vulkan backend (cross-vendor, no ROCm/CUDA needed).

### 1a. Build llama.cpp with Vulkan support

**Windows (MSVC or MinGW) — Vulkan enabled:**
```bash
git clone https://github.com/ggerganov/llama.cpp
cd llama.cpp
# Option A: CMake (recommended)
cmake -B build -DGGML_VULKAN=1
cmake --build build --config Release
# Binaries land in build/bin/ — e.g. build/bin/llama-server.exe and llama-cli.exe
```
On Linux the same CMake flags apply (`-DGGML_VULKAN=1`). Prebuilt Vulkan-enabled binaries are also published on the llama.cpp releases page — if you use a prebuilt zip, verify the filename/build notes explicitly mention Vulkan; a CPU-only build will silently run without GPU offload.

Verify the build can use your GPU: `llama-server --list-devices` should show it, for example as `Vulkan0`. A CPU-only build lists no Vulkan device.

### 1b. Choose and download a model GGUF

Jarwizz is model-agnostic: any instruction-tuned GGUF served by llama.cpp works.
The backend reads `LLAMACPP_URL` / `MODEL_PATH` from `backend/.env`, so switching
models is a config change, never a code change.

Two properties matter for the default feature set:

- **Vision-capable** (a `*VL*` model with an `mmproj` projector) — required for
  `read_screen` / screen understanding. Text-only models work for everything else
  and are often better at planning/chat per GB.
- **Q4_K_M quantization** — the quality/size sweet spot. Prefer higher quants
  only when VRAM allows.

Pick by available VRAM (weights + KV cache + projector must fit together):

| VRAM | Recommended | Notes |
|---|---|---|
| ~4 GB | **Qwen3-VL-4B** Q4_K_M (~2.6 GB + mmproj) | Full feature set including vision. The language model fits on the card, the vision part runs on the CPU (see §1d) |
| ~4 GB, no vision needed | Qwen3-4B-Instruct-2507 / Gemma 3 4B / Phi-4-mini, Q4_K_M | Faster and noticeably better at conversation/planning than a VL model squeezed onto the same card |
| 8 GB | **Qwen3-VL-8B** Q4_K_M (~5.0 GB + mmproj) | Current dev-machine pick; full GPU offload with 8k context |
| 12–16 GB+ | Larger VL models or an 8B at higher quant | Better reasoning; same setup steps |

Download the chosen files:

```bash
pip install -U "huggingface_hub[cli]"
# Example — the 4B vision model:
huggingface-cli download Qwen/Qwen3-VL-4B-Instruct-GGUF --include "*Q4_K_M*" "mmproj*F16*" --local-dir ./models
# Vision models also need the projector file (mmproj-*.gguf) — see §9c for why it is mandatory.
# Place them in e.g. C:\models\  (Windows)  or  ~/models/  (Linux/macOS)
```

> If exact repo/filenames differ, the key properties are: the base model chosen
> above, GGUF container, `Q4_K_M` quantization, plus the matching `mmproj` for
> vision-capable models.

Throughout this guide, substitute your chosen model's filename wherever
`qwen3-vl-4b-q4_k_m.gguf` appears.

### 1c. Smoke test — confirm Vulkan GPU offload is actually active

This test has two mandatory checks. Do not skip (a): a CPU-only llama.cpp build will still generate text, but without GPU offload latency will be far worse and you will mistakenly think the GPU is being used.

**Start the server with Vulkan offload:**
```bash
# Adjust paths to where you built/downloaded:
./build/bin/llama-server \
  --model /path/to/qwen3-vl-4b-q4_k_m.gguf \
  --mmproj /path/to/mmproj.gguf \
  --gpu-layers 99 \
  --ctx-size 8192 \
  --host 127.0.0.1 --port 8080
# On Windows: .\build\bin\Release\llama-server.exe --model C:\models\qwen3-vl-4b-q4_k_m.gguf --mmproj C:\models\mmproj.gguf --gpu-layers 99 --ctx-size 8192 --host 127.0.0.1 --port 8080
```
A Vulkan build uses the GPU without being told to. If `--list-devices` shows more than one, choose with
`--device`: on a laptop `Vulkan0` is often the integrated graphics and `Vulkan1` the real card.

**(a) Verify Vulkan is actually in use (not silently CPU-only):**
- The server log on startup must mention `vulkan` / `Vulkan` and enumerate your GPU (e.g. `AMD Radeon RX 5500M` / `gfx1012`). If the log only mentions `cpu` or shows `0 layers offloaded`, the build is CPU-only — rebuild with `-DGGML_VULKAN=1` or use a known Vulkan-enabled binary.
- Optional extra confirmation: observe GPU utilization while the server is generating (Task Manager → Performance → GPU, or `radeontop` / `nvtop` on Linux) — it should spike during generation. No GPU activity means offload is not active.

**(b) Text-only prompt test:**
```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d "{\"model\":\"qwen3-vl-4b\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello in one sentence.\"}],\"temperature\":0.2}"
# Expect: JSON with choices[0].message.content containing a hello sentence. Note the wall-clock latency.
```

**(c) Vision (image+prompt) test — same server, same model:**
```bash
# Encode any small test image as base64 (e.g. a screenshot or photo):
# Linux/macOS:
IMAGE_B64=$(base64 -w 0 /path/to/test-image.png)
# Windows PowerShell:
# $IMAGE_B64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\test-image.png"))

curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d "{\"model\":\"qwen3-vl-4b\",\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Describe what is visible in this image in one sentence.\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$IMAGE_B64\"}}]}],\"temperature\":0.2}"
# Expect: a one-sentence description of the image. If the server returns an error about images/unsupported content, the model file or server version does not support vision — re-check you downloaded Qwen3-VL (not text-only Qwen3) and are on a recent llama.cpp build.
```

**Latency check:** both calls should complete in a time that feels interactive on this hardware (seconds, not minutes). There is no fixed millisecond threshold — judge whether the delay would be tolerable mid-task while voice-controlling Jarwizz. If either call takes unreasonably long or Vulkan offload is not active, stop and reassess quantization/model choice before continuing — see `07-IMPLEMENTATION-PLAN.md` Phase 0.5.

Keep this server running for subsequent phases — the orchestrator will call it via `LLAMACPP_URL` (see §2 below). Stop it with Ctrl+C when done testing.

### 1d. Cards with about 4 GB

The language model (2.5 GB), its context and the vision projector (0.8 GB) do not all fit on such a card. The
server still starts, but the first image crashes it. Keep the projector on the CPU instead:

```
--gpu-layers 99 --no-mmproj-offload --ctx-size 2048 --image-max-tokens 1024
```

`--image-max-tokens` shrinks large images. Without it a full-HD screenshot alone fills a context of 2,048 tokens,
and the server refuses it.

The projector then uses about 0.9 GB of normal memory. On a computer with 8 GB, close other large programs first: with
an editor and a browser open, ours ran low on memory after 25 minutes.

Measured on 2026-12-23 with Qwen3-VL-4B Q4_K_M on an RX 5500M (4 GB) and a Ryzen 5 5600H, llama.cpp b10612:

| Options | Writes | Plan for a web search | "What's on my screen", full HD |
|---|---|---|---|
| `--gpu-layers 32`, projector on the GPU | 22 tokens/s | 9.4 s | refused; a smaller image crashed the server |
| `--gpu-layers 99 --no-mmproj-offload --image-max-tokens 1024` | 42 tokens/s | 5.1 s | 34 s |

`scripts/start-jarwizz.ps1` uses the second row, unless `LLAMACPP_ARGS` is set in `backend/.env`. If you set it
earlier, change it there too.

## 2. Scaffold the repo

```bash
mkdir jarwizz && cd jarwizz
mkdir backend frontend voice-service
```

### Backend init
```bash
cd backend
npm init -y
npm install express dotenv ws
npm install -D nodemon
```

`.env`:
```
PORT=4000
MODEL_PROVIDER=llamacpp
LLAMACPP_URL=http://127.0.0.1:8080
MODEL_PATH=/path/to/qwen3-vl-4b-q4_k_m.gguf
# Optional, for scripts/start-jarwizz.ps1: replaces all its llama-server options, so it has to name the model too
# LLAMACPP_ARGS=--model C:\models\qwen3-vl-4b-q4_k_m.gguf --mmproj C:\models\mmproj.gguf --gpu-layers 99 --ctx-size 8192
# Filled in later when funded:
# CLOUD_MODEL_PROVIDER=anthropic
# CLOUD_MODEL_API_KEY=
```

### Frontend init
```bash
cd ../frontend
npm create vite@latest . -- --template react
npm install
npm install -D tailwindcss postcss autoprefixer
npx tailwindcss init -p
```

Add the color tokens from `04-UI-DESIGN-SYSTEM.md` into `tailwind.config.js` under `theme.extend.colors`, e.g.:
```javascript
theme: {
  extend: {
    colors: {
      'bg-void': '#0a0d0b',
      'bg-panel': '#121710',
      'green-primary': '#33FFA4',
      'green-dim': '#1f9e68',
      'amber-approval': '#E8B339',
      'red-error': '#E85B4E',
      'text-primary': '#E8F5EE',
      'text-secondary': '#8FA89B',
    }
  }
}
```

## 3. Install Playwright (browser automation)

```bash
cd ../backend
npm install playwright
npx playwright install
```

Repeat `npx playwright install` whenever `npm install` updates Playwright: each version needs its own browser build.

Check it with `npm test`, which includes the browser actions (see §10).

## 4. Local memory / vector store

```bash
npm install better-sqlite3 vectra
```

## 5. Gmail API (free tier) — real email sending

The backend already ships a full Gmail OAuth client (`backend/src/integrations/gmail/client.js`)
with a `credentials.json` + `token.json` flow and a mock fallback when unconfigured.
Follow these steps to connect **real** Gmail:

1. **Google Cloud Console** → create a project → **Enable APIs & Services** → enable **Gmail API**.
2. **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Desktop app**.
   - Create, then **Download JSON**. Save it as `backend/secrets/credentials.json`.
   - `backend/secrets/` is already in `.gitignore` (never commit `credentials.json` or `token.json`).
3. Install the dependency (already in `package.json`): `npm install googleapis`.
4. **Start the backend** (`node src/server.js`). It logs `[GMAIL] No token found — running in MOCK mode`
   until you complete the one-time auth below.
5. **One-time auth** (copies a code back):
   ```bash
   # Get the consent URL
   curl http://localhost:4000/gmail/auth-url
   # → open the "url" in a browser, sign in, grant access, copy the code
   curl -X POST http://localhost:4000/gmail/callback -H "Content-Type: application/json" \
        -d "{\"code\":\"PASTE_CODE_HERE\"}"
   # → { "status": "connected" }
   ```
   The token is written to `backend/secrets/token.json` and the backend switches to real Gmail
   (confirmed by `GET /health` → `"gmail":"connected"`).
6. **Sending requires confirmation** — `gmail_send` is an *irreversible* tier, so the assistant
   always pauses for your approval before any email goes out.

Wire read/draft first, send-after-confirm second.

## 6. Voice service setup

```bash
cd ../voice-service
python3 -m venv venv
source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
```

### Download the voice
The Piper voice model (about 60 MB) isn't in the repo. Fetch it once, from the repo root:
```bash
./scripts/download-voices.sh          # Linux
.\scripts\download-voices.ps1         # Windows
```
The scripts read `voice-service/tts/voices.txt`, check each file's SHA-256, and skip files you already have.
The start scripts run them for you when the voice is missing.

To use another voice, add its two lines to `voices.txt` or drop its `.onnx` and `.onnx.json` into
`voice-service/tts/models/`, then set `JARWIZZ_VOICE` to the `.onnx` file name.

### Wake word — openWakeWord (recommended default: fully open-source, free forever, no account)
It is already in `requirements.txt`. Note: Picovoice/Porcupine's personal free tier was discontinued in mid-2026 (it's now a 7-day trial gated behind a company email, aimed at product teams evaluating a paid plan) — don't build against it. openWakeWord has no account, no time limit, and no usage cap, so it's the right free/local default for this project.

1. Start by testing with one of openWakeWord's built-in pretrained models (e.g. "hey jarvis") to validate your mic → wake-word → recording pipeline works before training anything custom.
2. Once that works, use openWakeWord's training notebook (runs locally or in a free Colab notebook) to generate a custom "Jarwizz" model — it synthesizes training audio via TTS + noise augmentation, so you don't need to record hundreds of samples yourself.
3. Drop the resulting model file into `voice-service/wakeword/`.

### Test speech and audio
```bash
pip install -r requirements-dev.txt
pytest -m models        # Piper speaks, Whisper transcribes it, the wake word model loads (no audio hardware)
pytest -m manual -s     # microphone, speakers and wake word, with you in front of them
```

## 7. Verify each pillar independently before wiring together

1. llama.cpp server health + Vulkan offload confirmed and `curl` to `LLAMACPP_URL/v1/chat/completions` returns text for **both** a text-only prompt and an image+prompt (vision) call with reasonable latency → model runtime OK. If Vulkan is not active or either call fails/slow, do not proceed — revisit the build/model choice (see §1c and `07-IMPLEMENTATION-PLAN.md` Phase 0.5).
2. `npm test` in `backend/` passes → automation OK.
3. Express server on port 4000 responds to `/health` → backend OK.
4. `pytest -m manual -s` in `voice-service/` passes → microphone, speakers and wake word OK.
5. `pytest -m models` passes → STT and TTS OK.

Only once all five pass independently should orchestration wiring begin — see `07-IMPLEMENTATION-PLAN.md` Phase 1 (and Phase 0.5 validation before it).

## 8. When you add a cloud API later

1. Add `CLOUD_MODEL_PROVIDER` and `CLOUD_MODEL_API_KEY` to `backend/.env`.
2. In `backend/src/model/`, add a second client implementing the same interface as the llama.cpp client (e.g. `generatePlan(prompt)` and `describeScreen(imageBuffer, prompt)`).
3. In the router, add a rule: steps flagged `requires_vision` or `high_complexity` call the cloud client; everything else keeps using the local model runtime (llama.cpp + Qwen3-VL).

No architecture change required — this is a config-level swap by design. The local Qwen3-VL model already handles vision, so cloud fallback is for hard reasoning or cases where local quality proves insufficient — not a mandatory vision path.

---

## 9. Linux (Arch / GNOME Wayland) — the current dev machine

Sections 1–8 above were written against the original Windows box (AMD RX 5500M, 4 GB
VRAM). This section is the Linux equivalent, and reflects the machine Jarwizz now runs on:

| | Windows (original) | Linux (current) |
|---|---|---|
| GPU | RX 5500M, 4 GB VRAM | **RX 7600, 8 GB VRAM** (Navi 33, RADV) |
| Model | Qwen3-VL-4B Q4_K_M, vision on the CPU (§1d) | **Qwen3-VL-8B Q4_K_M, `--gpu-layers 99`** (full offload) |
| Screen capture | PowerShell `CopyFromScreen` | XDG desktop portal |
| Keyboard/mouse | `SendKeys` + `user32` | `ydotool` (uinput) |
| App launching | PowerShell `Start-Process` | `gio launch` / PATH lookup / `xdg-open` |
| Push-to-talk | `pynput` | `evdev` (pynput cannot see keys on Wayland) |
| Launcher | `scripts/start-jarwizz.ps1` | `scripts/start-jarwizz.sh` |

### 9a. System packages

```bash
sudo pacman -S --needed cmake vulkan-headers vulkan-tools ydotool \
                        base-devel git nodejs npm portaudio
vulkaninfo --summary | grep deviceName   # must list your GPU
```
`vulkan-radeon` (Mesa RADV) provides the driver; `vulkan-headers` is needed only to
*build* llama.cpp, `vulkan-tools` only for `vulkaninfo`.

### 9b. Build llama.cpp with Vulkan

```bash
git clone --depth 1 https://github.com/ggml-org/llama.cpp ~/opt/llama.cpp
cmake -S ~/opt/llama.cpp -B ~/opt/llama.cpp/build \
      -DCMAKE_BUILD_TYPE=Release -DGGML_VULKAN=ON \
      -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
cmake --build ~/opt/llama.cpp/build --config Release -j"$(nproc)"
# → ~/opt/llama.cpp/build/bin/llama-server
```

### 9c. Download the model

The current dev machine (RX 7600, 8 GB) runs **Qwen3-VL-8B Q4_K_M** with full
GPU offload — see §1b's table for alternatives at other VRAM sizes. It fits
entirely in 8 GB VRAM alongside its vision projector and an 8k KV cache, so
unlike the original Windows box there is no CPU split:

```bash
mkdir -p ~/models && cd ~/models
curl -L -O https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/Qwen3VL-8B-Instruct-Q4_K_M.gguf      # 5.03 GB
curl -L -O https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-8B-Instruct-F16.gguf   # 1.16 GB
```

**`--mmproj` is not optional.** Without the projector the server loads fine and answers
text prompts, then fails at request time on any image — `read_screen` and
`describeScreen()` would break with no startup warning. `start-jarwizz.sh` passes it
automatically and warns if the file is missing.

### 9d. Desktop control on Wayland

**Screen capture.** GNOME 47+ refuses direct `org.gnome.Shell.Screenshot` calls
(`AccessDenied: Screenshot is not allowed`), and X11 grabs such as `import -window root`
capture nothing under Wayland. The supported route is the XDG desktop portal, which
`backend/src/automation/desktop/portal_screenshot.py` drives over D-Bus. It needs
**PyGObject from the system Python** — not the voice-service venv — which is why
`backend/.env` pins `JARWIZZ_PYTHON=/usr/bin/python3`.

Verify:
```bash
python3 backend/src/automation/desktop/portal_screenshot.py /tmp/shot.png && identify /tmp/shot.png
```

**Keyboard and mouse.** `xdotool` only reaches XWayland clients, so input goes through
`ydotool`, which writes to a virtual `uinput` device. One-time setup:

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=uinput   # /dev/uinput → root:input 0660
groups | grep -q input || sudo usermod -aG input "$USER"   # then log out and back in
systemctl --user enable --now ydotool.service
ydotool type "hello"                        # should type into the focused window
```
The `input` group membership also backs push-to-talk (§9e), so it is required either way.

> **Focus caveat.** `ydotool` injects into whatever window currently has focus, and
> GNOME's focus-stealing prevention means a window opened by `app_open` often does *not*
> take focus — a newly launched app may come up behind the current window or on another
> workspace. An `app_open` -> `desktop_type` plan will then type into whatever the user was
> already looking at. Click the target window first (`desktop_click`), or prefer the
> browser/API channels, which do not depend on focus. This is a desktop-environment
> behaviour, not a ydotool fault.

### 9e. Push-to-talk

`pynput` hooks X11, so on a Wayland session it sees only XWayland windows and the
Ctrl+Shift hold silently never fires. `voice-service/hotkey.py` therefore reads
`/dev/input/event*` directly via `evdev` and drives the same `threading.Event` the old
pynput callbacks did. It picks evdev on Linux and pynput on Windows, and deliberately
does **not** fall back to pynput on Wayland — a backend that appears to work but never
fires is worse than a clear error.

```bash
voice-service/venv/bin/python voice-service/hotkey.py    # prints HELD / released
```

### 9f. Python environment

The voice stack (`faster-whisper`/CTranslate2, `onnxruntime`, `piper-tts`) has no wheels
for Python 3.14, which is what Arch ships as `python3`. Pin the venv to 3.12:

```bash
cd voice-service
uv venv --python 3.12 venv
VIRTUAL_ENV=venv uv pip install -r requirements.txt
```
Piper voice models are not committed. Run `./scripts/download-voices.sh` once, or let
`start-jarwizz.sh --voice` do it (see §6).

### 9g. Run it

```bash
./scripts/start-jarwizz.sh              # model + backend
./scripts/start-jarwizz.sh --voice      # + voice service (hold Ctrl+Shift to talk)
./scripts/start-jarwizz.sh --voice --ui # + the Electron dashboard
./scripts/start-jarwizz.sh --logs       # just open log panes for what's already up
./scripts/stop-jarwizz.sh
```

Logs and PID files land in `.run/` (gitignored). Services are detached, so nothing
prints to the shell you launched from — instead the launcher opens a **`jarwizz-logs`
tmux window** with one live-tailing pane per service, tiled and labelled in the pane
borders. It replaces the previous window on each run rather than piling them up, and
only switches your view when launched from a real terminal (a piped or scripted caller
just gets told where the window is). `--no-tmux` skips it; without tmux installed the
launcher tells you to `tail -F .run/*.log`.

Two things that make those panes actually useful, both easy to get wrong:

- The voice service runs under `python -u`. Python block-buffers stdout when it is not
  a TTY, so without it `voice.log` stays empty for minutes and the pane looks dead.
- GPU offload is verified by **measuring VRAM** before and after load, not by grepping
  the log. `llama-server` does not name its backend at the default verbosity, so a log
  grep for "vulkan" reports CPU-only on a perfectly good full-offload run.

> **Shutdown note.** `llama-server` can hang in `futex_do_wait` after "cleaning up
> before exit" if it receives SIGTERM mid-request, still holding all its VRAM.
> `stop-jarwizz.sh` escalates to SIGKILL after ~3s, which clears it; a bare
> `kill <pid>` may not.

---

## 10. Tests and mock mode

| What | Command | Needs |
|---|---|---|
| Backend | `npm test` in `backend/` | Node 22+, and Chrome or `npx playwright install chromium` |
| Dashboard | `npm test` in `frontend/` | Node 22+ |
| Voice service | `pytest` in `voice-service/` | `pip install -r requirements-dev.txt` |
| Plans of the real model | `npm run eval` in `backend/` | the model server; see `12-EVALUATION.md` |
| Speech models | `pytest -m models` | `requirements.txt` and the Piper voice; Whisper downloads on first use |
| Audio hardware | `pytest -m manual -s` | microphone, speakers and you |

The first three run in CI on every pull request. They need no model server, Gmail account, microphone or speakers.

`npm run mock` in `backend/` starts the whole backend in mock mode: the model, browser, desktop and Gmail are
fake, `backend/.env` is ignored, and all data goes to a temporary folder. Approvals, chats and the dashboard work
as usual, so it is a safe way to try the interface.
