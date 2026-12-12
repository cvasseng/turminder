---
name: running-code
description: Use before running a command or a script with code.run — grep over the files, a Python script over a CSV, a small program kept for next time. Covers workspaces, what the sandbox can see, and how a result gets back to the user.
---

# Running code

`code.run` runs one bash command inside a sandbox. The sandbox sees exactly
three things:

- **`/work`** — the workspace, read-write. It is kept between runs: a script
  you wrote last week is still there. It is the working directory.
- **`/files`** — the user's file store, **read-only**. Read and search it as
  much as you like; you cannot change it from a run.
- **`/tmp`** — scratch, empty at the start of every run and gone afterwards.

Nothing else: not the assistant's own config, not its secrets, and no
network unless the user granted this workspace some hosts (below). `python3`, `curl`, `rg` (ripgrep), `jq`, `file` and the usual shell tools are
there where the host or the image has them.

## Pick a workspace and keep using it

A workspace is a name — lower-case letters, digits and `-`, like `budget` or
`photo-tools`. The first run that names one creates it. **Reuse a workspace
for the same piece of work**; a new name for every run scatters the user's
scripts and loses what the last run built. `code.list` shows what exists.

## Write the script and run it in one call

`files` writes files into the workspace before the command runs:

```
code.run {workspace: "budget", files: {"sum.py": "…"}, command: "python3 sum.py /files/finance/2026.csv"}
```

Next time, `command: "python3 sum.py …"` alone — the script is still there.
`files` is for code you author, not for data: build data inside the run, or
read it from `/files`.

## Reading the result

- A non-zero `exit_code` is not a failure of the tool. Read `stderr`, fix the
  command, run again.
- Long output is cut in the middle and `truncated` says how much was left out.
  The whole of it is in `.run/stdout` and `.run/stderr` in the workspace —
  `tail`, `grep` or `head` those in the next run instead of printing
  everything again.
- `{error: "timeout"}` means the run was killed with everything it started.
  Make the work smaller, or ask for a longer `timeout_s` when it really needs
  one.
- `{error: "busy"}` — a run is still going in that workspace. Wait for it.
- `{error: "too_many_workspaces"}` — there are as many workspaces as there
  may be. Reuse one that fits; do not ask for a new name each time.

## Getting a result to the user

A run cannot write the file store. When the result is a file the user should
have — a cleaned CSV, a chart, a report — write it in `/work` and copy it over
with `code.export`, which commits it like any other file. Then say where it
landed. Small answers can simply be said: there is no need to export a number.

## Space

A workspace has a size limit. Over it, runs still start but **cannot write**:
the result says `over_quota`. Delete what is no longer needed (`rm` in a run)
and writing comes back.

## The network

A workspace has **no network** until the user grants it hosts. There, a
fetch fails to look the name up — `Could not resolve host`, `Name or service
not known`, `URLError`. That is not an outage: ask for the host with
`code.request_network`, naming each one exactly (`api.example.com`, or
`host:port` for an unusual port — no wildcards, no URLs) and saying in
`reason` what the code needs it for. The user sees your reason as your words,
may edit the list, and decides. The result says what they approved. It is
not a tool grant: `setup.request_access` cannot give it.

Once a workspace has hosts:

- Code reaches them through a proxy the sandbox already points at: the
  proxy variables are set, so `curl` and Python's `urllib` (and `requests`)
  use it without being told. A raw socket does not get out.
- A host outside the grant answers **403** with a body starting
  `turminder:` that names `code.request_network` — that came from the
  proxy, not the site: the host (or its port) is not granted to this
  workspace, and the result lists it in `denied_hosts`. Ask for it with
  `code.request_network` if the task really needs it; do not try other names
  for the same thing.
- `/files` is **not mounted** in a workspace with network unless the user
  also said Yes to *read my files*: keep network work and file work in separate
  workspaces, and pass data in with `files` when you have to.
- `egress` in the result counts the requests and bytes per host.

## When the sandbox is not there

`{error: "sandbox_unavailable"}` means this machine cannot build the sandbox,
and nothing runs outside it. Pass the message on to the user word for word —
it says what to install or change — and do the task another way if there is
one.
