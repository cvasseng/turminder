# Turminder

[![ci](https://github.com/cvasseng/turminder/actions/workflows/ci.yml/badge.svg)](https://github.com/cvasseng/turminder/actions/workflows/ci.yml)

A self-hosted personal assistant that runs on your own hardware, against a
local model or any OpenAI-compatible endpoint. Everything that reaches it is
an event on one loop, and everything it can do is a tool you granted. It is
named after Turminder Xuss, the drone in Iain M. Banks' *Matter*; your
instance picks its own Culture Mind name the first time you talk to it.

![The chat UI on first run, with the assistant proposing a name for itself](docs/screen.png)

## Why

The usual assistant is one always-on agent with standing permissions, where
whatever it reads lands in the same context that decides what to do.
Turminder puts a gate between the two: an LLM classifier routes events to
handlers you wrote, and the tool dispatcher enforces what each handler may
call. The cost is more setup and fewer things that happen on their own.
[The design in full](docs/design.md).

## Status

Pre-release, and young, so expect rough edges.

Linux is the platform it runs on daily, against a locally served
[Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B) (4090, 24gb - configured with ~98k of usable context). The macOS and Windows desktop builds compile in CI and have
never been run outside CI. There
is no tagged release, only a rolling `nightly` prerelease built from `main`.

The context rules are what make a local model workable: 30,000 tokens per
run, tool results capped at 4,000 characters where they enter the transcript,
and 8 tool namespaces in the prompt until the model asks for more. The suite
is 102 test files (`npm test`), three of which exist to keep those numbers
from drifting.

## Run it

Node 22 or newer, plus an OpenAI-compatible endpoint.

```sh
git clone https://github.com/cvasseng/turminder && cd turminder
npm install
npm run dev            # http://127.0.0.1:7787
```

Then open `http://127.0.0.1:7787`:

1. Setup. Pick one of 11 provider presets or type your own base URL, choose
   which model to use, and it probes what that model can actually do before
   writing any config. Embeddings, speech-to-text and text-to-speech can
   optionally point at their own addresses, and each one is probed too.
2. Onboarding. The assistant introduces itself, picks its name, asks yours,
   and writes its own identity files.
3. Talk to it. "Set up asana", "set up google calendar", or ask it to
   install an MCP server.

State lives in `~/.turminder`, a git repo of markdown plus `events.db`. Back
it up by copying the folder. [Daemon, systemd, LAN access and device
pairing](docs/running.md), and [running it in a container on a
server](docs/running.md#running-in-a-container).

## What it can do

- Chat with streaming and tool use; images if the model can see.
- Handlers: markdown behaviors matched to events, each with a tool grant you approve once in a form.
- Memory as markdown files with RAG retrieval, every change a git commit.
- A file workspace, optionally your Obsidian vault, where `@turminder do X` becomes an event.
- The workspace in a `~/Turminder` folder on your own machine when the service runs elsewhere: two-way sync over the desktop app's connection, no setup, conflicts kept as copies.
- Schedules and reminders as desktop notifications, with approve/deny buttons on gated actions.
- Booking a schedule says which handler will run it, and warns you when nothing will.
- Any schedule runs on demand, exactly as its own time arriving would, without using up the booking.
- Schedules that know the laptop was shut: a late reminder still arrives, a stale digest does not.
- A notification nobody was there to see waits under "While you were away" instead of expiring.
- Watchers that poll in plain code and wake the model only when the answer changes.
- Asana, Google Calendar, weather, web search, page fetch, page screenshots and file download built in, anything else over MCP.
- Runs shell commands and scripts in a sandbox (Linux): one workspace of its own, your files read-only, no secrets, no network.
- An MCP server that drops is reported as down and reconnected on the next call, with no restart.
- MCP servers that sign in through the browser connect with a link you approve.
- Printers and scanners on your network, found for you: print a file from the workspace, scan a page into it, ask whether it is out of ink. Talks IPP and AirScan directly — no driver, no print queue — and remembers the certificate each machine showed the first time.
- Credentials go to your OS keychain or a GPG file; the model only ever sees `${secret:KEY}`.
- Embeds: sandboxed charts, dashboards, slides and printable templates whose numbers come from frozen tool calls.
- PDF and .docx reading by outline, from the workspace or from a web address, and PDF export of any embed or markdown file.
- Projects: islands of files, memories and past chats that reach a prompt only while loaded.
- Voice: speak from the desktop app or the chat's mic button, hear the answer back, and read what it heard as an ordinary conversation. Any OpenAI-audio-compatible transcriber and synthesiser, connected by asking, with the language and the speaking voice chosen from a form you can hear before you pick.
- Clients: a Linux desktop app with a tray quick-note box, an installable web app, a browser extension, and phone pairing you approve from a device you trust.
- An activity panel: everything in flight, what it is waiting on, and what gave up and why.
- Cost per endpoint and per conversation, a live Requests panel of every model call, and a trace of every tool call.

Each of these in full: [docs/features.md](docs/features.md).

## Docs

- [Features](docs/features.md), every capability described
- [Design](docs/design.md), why it is shaped this way
- [Running it](docs/running.md), daemon, systemd, LAN access, device pairing
- [spec.md](spec.md), the architecture and contracts
- [CHANGELOG.md](CHANGELOG.md), what changed
- [turminder.com](https://turminder.com), the tour

## License

MIT, see [LICENSE](LICENSE).
