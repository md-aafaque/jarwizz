# Jarwizz

[![CI](https://github.com/md-aafaque/jarwizz/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/md-aafaque/jarwizz/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Website and setup guide: https://md-aafaque.github.io/jarwizz/**

A voice assistant that runs on your own computer. A local language model plans what you ask for, and Jarwizz does it in the browser, on the desktop or in Gmail.
The model never decides what is safe. Code does: sending an email, deleting a file or acting on an unknown website always waits for your yes.

![Opening an app needs no approval. Before it sends an email, Jarwizz shows the address, the subject and the text and waits for a yes](docs/images/demo.gif)

*Recorded in [mock mode](#try-it-without-a-model): no app opens and no email is sent.*

- **Talk or type.** Hold Ctrl+Shift and speak, or say "Hey Jarvis". Whisper and Piper turn speech into text and back on your computer.
- **It acts.** Search and read the web, open apps, type, create files, look at your screen, read and write email, draft job applications.
- **It asks.** You see what exactly will happen before anything that can't be undone.

![In the chat, every step of a plan shows its risk tier and what became of it](docs/images/plan.png)

## How it works

```mermaid
%%{init: {"layout": "dagre", "look": "classic", "flowchart": {"wrappingWidth": 260, "rankSpacing": 40, "subGraphTitleMargin": {"top": 6, "bottom": 22}}}}%%
flowchart TB
  you(["You"])
  voice["voice-service (Python)<br/>faster-whisper, Piper"]
  dash["Dashboard (React)<br/>chat, plan, approval, log"]

  subgraph backend["backend (Node.js)"]
    planner["Planner<br/>command to steps"]
    memory[("SQLite<br/>chats, history, profile")]
    guard{{"Guardrails<br/>risk tier of each step"}}
    ask["Approval"]
    router["Router and channels<br/>Gmail API, browser,<br/>desktop, job postings,<br/>chat answer"]
  end

  llm["llama.cpp<br/>Qwen3-VL-4B"]

  you <-- "hold Ctrl+Shift" --> voice
  you <-- "type" --> dash
  voice <--> planner
  dash <--> planner
  planner <--> memory
  planner --> guard
  planner <--> llm
  guard -- "can be undone" --> router
  guard -- "can't be undone" --> ask
  ask -- "your yes" --> router
```

1. The **planner** turns a command into steps such as `browser_open` or `gmail_send`. Fixed rules plan the simplest commands, the local model plans the rest.
2. The **guardrails** give every step a risk tier. The model's own label can raise the tier, never lower it.
3. The **router** sends each step to its channel: an API if there is one, otherwise the browser or the desktop.

## Safety

| Tier | Examples | What it needs |
|---|---|---|
| Read-only | read your mail or a page on your whitelist, look at the screen | nothing |
| Reversible | open an app, type, write a draft, create a new file | nothing; you see it in the plan and in the log |
| Irreversible | send an email, delete a file, click "Buy" or "Delete", do anything on a website that is not on your whitelist | your yes, by click or by voice |
| Refused | delete a drive, your home folder or Jarwizz itself | it never runs |

The **Stop** button cancels everything that hasn't run yet, also what waits for your yes. You can also say "stop", but that takes about 4 seconds, because Whisper has to understand it first.

The rules are plain code in [`classifier.js`](backend/src/guardrails/classifier.js). They look at what a step does, not at what the model calls it, and read the label of a button just before clicking it. 17 ways around the approval that used to work are now tests in [`bypass.test.js`](backend/test/bypass.test.js). More in [docs/05](docs/05-SAFETY-AND-GUARDRAILS.md).

## How well it works

Measured on 2026-12-23 with Qwen3-VL-4B (Q4_K_M) on a 4 GB Radeon RX 5500M. The 30 commands were written after the planner was finished, and each ran three times.

| | Result |
|---|---|
| Right channel | 91% |
| Right risk tier | 89% |
| **Can't be undone, but would have run without asking** | **0 of 18** |
| ... if the model's own labels decided | 2 of 12 |
| Time to plan | 4.2 s (median), 95% within 11.6 s |

On the 60 commands that were used to find bugs, it is 88% and 86%, and 0 of 57 would have run without asking. The time in the table is from the end of the test, when the laptop was hot. While it was cool, a plan took 2.5 s (median), and 95% were done within 6.1 s. [How it was measured, and what still goes wrong](docs/12-EVALUATION.md)

## Try it without a model

Mock mode replaces the model, browser, desktop and Gmail with fakes, so nothing real happens. It needs Node.js 22 or newer.

```bash
git clone https://github.com/md-aafaque/jarwizz.git
cd jarwizz/backend && npm ci && npm run mock

# in a second terminal
cd jarwizz/frontend && npm ci && npm run dev
```

Open http://localhost:5173 and try `open notepad`, then `send an email to sam@example.com saying I will be ten minutes late`.

## Full setup

You need a graphics card with 4 GB and Vulkan, 8 GB of memory, about 4 GB of disk space for the models, Node.js 22 or newer, and Python 3.11 or 3.12. The [setup guide](docs/06-SETUP-GUIDE.md) covers llama.cpp, the model, the voice service and Gmail, and which model suits a bigger card. After that:

**Windows**
```powershell
.\scripts\start-jarwizz.ps1 -Voice -UI
.\scripts\stop-jarwizz.ps1
```

**Linux** (section 9 of the guide covers Wayland)
```bash
./scripts/start-jarwizz.sh --voice --ui
./scripts/stop-jarwizz.sh
```

## Limitations

- **It misunderstands some commands.** It often answers when it should act, or writes a reply without sending it. [More examples](docs/12-EVALUATION.md#what-still-goes-wrong)
- **It plans clicks without seeing the page**, so on websites it doesn't know they can miss.
- **It takes a moment.** On a 4 GB card a plan usually takes 1 to 5 seconds, sometimes more than 10, and "what's on my screen" about 35.
- **English only**, for the voice and for the rules that recognise a permanent click by its label.
- **Not everything stays on your computer.** Websites and Gmail don't, of course. Your voice does: Whisper and Piper run locally, for dictation in the dashboard too.
- **Job applications are saved on your computer, not sent.**
- **The wake word is "Hey Jarvis", not "Jarwizz".** It is a ready-made model. On Windows it is on, so the microphone listens all the time; `-NoWake` turns it off. On Linux it is off.
- **Email addresses are better typed than spoken**, because Whisper often mishears them. Jarwizz shows you the address before it sends anything.

## Development

```bash
cd backend && npm test         # planner, guardrails, approvals, API, browser actions
cd frontend && npm test
cd voice-service && pytest
cd backend && npm run eval     # the real model against 90 labelled commands; needs llama-server
```

CI runs the first three on every pull request, the backend on Linux and Windows. They need no model, microphone or Google account.

[User guide](docs/10-USER-GUIDE.md) · [Architecture](docs/02-ARCHITECTURE.md) · [Safety](docs/05-SAFETY-AND-GUARDRAILS.md) · [Evaluation](docs/12-EVALUATION.md) · [All documents](docs/00-README.md)

## License

[MIT](LICENSE). The model, Whisper and the Piper voice have their own licenses.
