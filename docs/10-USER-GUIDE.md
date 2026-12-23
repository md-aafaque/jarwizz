# Jarwizz v1 — User Guide

How to run and actually use Jarwizz. Setup/install lives in `docs/06-SETUP-GUIDE.md`; this is the
day-to-day usage guide.

## 1. Start Jarwizz

**Windows** (PowerShell, from the repo root):

```powershell
.\scripts\start-jarwizz.ps1            # model runtime + backend
.\scripts\start-jarwizz.ps1 -Voice     # also opens the voice service window
```

`start-jarwizz.ps1` starts llama.cpp on port 8080 and the backend on 4000,
and waits for both to be healthy. Stop with `.\scripts\stop-jarwizz.ps1`.

**Linux:**

```bash
./scripts/start-jarwizz.sh              # model runtime + backend
./scripts/start-jarwizz.sh --voice --ui # + voice service and dashboard
./scripts/stop-jarwizz.sh
```

Services run detached with logs in `.run/`; the launcher opens a tmux window
with one live pane per service (see `docs/06-SETUP-GUIDE.md` §9g).

The model served depends on your hardware — the launchers read `backend/.env`.
See `docs/06-SETUP-GUIDE.md` §1b for recommendations.

Add `-UI` (Windows) or `--ui` (Linux) for the desktop app with the orb and the dashboard. To use the
dashboard in a browser instead, run `npm run dev` in `frontend/` and open http://localhost:5173.

## 2. Talking to Jarwizz (voice)

- **Hold Ctrl+Shift**, speak your command, **release**. It records only while you hold the keys, so it
  can't cut you off mid-sentence. If Jarwizz is talking, it goes quiet.
- Or say **"Hey Jarvis"**, wait for the orb to light up, and speak. The recording ends after 1.5 seconds
  of silence.

On Windows, `-Voice` turns the wake word on. The microphone then listens all the time, but the sound stays on
your computer. Start with `-Voice -NoWake` to use only the keys. On Linux the wake word is off; to use it, run
`venv/bin/python main.py --wake` in `voice-service/`.

Type commands that contain an email address, because Whisper often mishears it.

What you'll hear/see:
- `[STT]` — the transcribed command (printed in the voice terminal).
- `[PLAN]` — how many steps it planned.
- `[STEP] Completed` — each action as it runs.
- Spoken reply — greetings, answers, and confirmations are spoken aloud.

The microphone button in the dashboard writes what you say into the input, so you can check it before you
send it. Click it again when you have finished speaking. It needs the voice service too.

### Example commands

- "what is my name" → answers from your saved preferences (see §4).
- "open notepad" → launches Notepad.
- "search for AI news" → opens Google and searches.
- "type hello world into the focused window" → types via desktop automation.
- "send an email to bob@example.com saying meeting at 3" → **pauses for approval**, then you say
  **"yes"** (or "no") to send.
- "stop" → stops the running task and everything that waits for approval. While a command runs, Jarwizz
  listens only for this. Any command with "stop" or "cancel" in it counts, so type "search for bus stops".

## 3. Approval gate (important)

Any **irreversible** action — sending email, deleting a file, submitting a job application — pauses
and asks for your approval. The voice assistant speaks the request and listens for **"yes"** / **"no"**
for 20 seconds, also if you typed the command. After that, click.
"Okay" on its own is not enough, and any "no", "don't" or "stop" rejects.
In the dashboard, an approval modal shows every field that will be changed. Nothing irreversible
happens without your explicit go-ahead.

Unknown / non-whitelisted websites are automatically forced to **irreversible** so you approve before
the assistant touches them.

## 4. Memory & preferences

Within a chat, Jarwizz remembers what was said before. Facts it should always know are saved as
preferences. It does not pick them up from conversation yet, so save them through the API:

```bash
curl -X POST http://127.0.0.1:4000/preferences -H "Content-Type: application/json" \
     -d "{\"key\":\"name\",\"value\":\"Sam\"}"
```

Then "what is my name" gives "Sam".

For job applications, set your **job-seeker profile** once (API or just ask):

```
POST /job/profile  {"key":"resume_summary","value":"Full-stack engineer, 4 yrs Node.js/React"}
POST /job/profile  {"key":"skills","value":"JavaScript, Node.js, React, Python"}
```

View: `GET /job/profile`. View tracked applications: `GET /job/applications`.

## 5. Job application assist

1. Save your profile (above).
2. Say or type what you want with the link:
   - *"what skills does this job need <url>"* reads the posting and sums it up.
   - *"write a cover letter for the job at <url>"* also writes a letter from your profile.
   - *"apply to this job <url>"* also **pauses for approval** with the company, role and full letter.
3. Approve → it saves the application to `Desktop/jarwizz-applications/` and to the list of applications.

Nothing is sent to the company: copy the letter into their form yourself.

## 6. Connect real Gmail (optional)

By default Gmail is **mock**. To send real email:

1. Google Cloud Console → enable **Gmail API** → create an **OAuth Desktop client** → download
   `credentials.json` into `backend/secrets/` (already git-ignored).
2. Start the backend. Get the consent URL: `curl http://localhost:4000/gmail/auth-url`.
3. Open it, sign in, copy the code, then:
   ```bash
   curl -X POST http://localhost:4000/gmail/callback -H "Content-Type: application/json" \
        -d "{\"code\":\"PASTE_CODE_HERE\"}"
   ```
4. `GET /health` now reports `"gmail":"connected"`. Sending still requires your approval each time.

## 7. Troubleshooting

- **Model won't start / CPU-only:** confirm llama.cpp was built with GPU support
  (`-DGGML_VULKAN=1`, or ROCm/HIP where available) and the server log shows your
  GPU. Choose the highest `--gpu-layers` value that does not run out of memory
  (see `docs/06-SETUP-GUIDE.md` §1c and §9g).
- **Voice not hearing you:** run `pytest -m manual -s` in `voice-service/` — if the microphone test reports silence, select
  the right mic in your system's sound settings.
- **"fetch failed" from voice:** the model runtime died — restart with the launcher script.
- **Gmail still mock:** you skipped §6, or `token.json` isn't in `backend/secrets/`.
- **Push-to-talk not firing (Linux/Wayland):** pynput cannot see keys on Wayland;
  the evdev backend needs your user in the `input` group
  (`sudo usermod -aG input "$USER"`, then log out and back in). Verify with
  `voice-service/venv/bin/python voice-service/hotkey.py`.
- **Wake word not triggering:** it is "Hey Jarvis", not "Jarwizz". `pytest -m manual -s` in `voice-service/`
  tests it with your microphone. If it triggers by mistake, use `-NoWake`.
