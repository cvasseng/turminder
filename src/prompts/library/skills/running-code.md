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

Nothing else: not the assistant's own config, not its secrets, not the
network. `python3`, `rg` (ripgrep), `jq`, `file` and the usual shell tools are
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

## When the sandbox is not there

`{error: "sandbox_unavailable"}` means this machine cannot build the sandbox,
and nothing runs outside it. Pass the message on to the user word for word —
it says what to install or change — and do the task another way if there is
one.
