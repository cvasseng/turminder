# Running it

Beyond the quick start in the [README](../README.md): keeping the service
alive, reaching it from other machines, and building the clients yourself.

## Prerequisites

Node 22 or newer, and any OpenAI-compatible endpoint, which can be a locally
served model or a hosted provider whose key you paste into setup. Handling
tool calls well matters more than parameter count: development and testing
run against a locally served Qwen3.8-27B, which is what the context rules are
tuned against. Git is optional; without it everything works except the change
history over your files.

## The data directory

Everything the assistant knows lives in `~/.turminder`, overridable with
`--data-dir` or `TURMINDER_DATA_DIR`. It is a git repo of markdown plus
`events.db`. Back it up by copying the folder, and move installs the same
way.

## Optional commands

```sh
npm run daemon             # desktop notifications on another machine (WS, token auth)
npm run app:build          # the Linux desktop app (needs nix; see app/README.md)
npm run build:extensions   # the browser extension, per browser under dist/extension/
npm test                   # 54 test files
npm run typecheck
npm run lint
```

## Prebuilt downloads

Desktop apps and packaged browser extensions are attached to the rolling
[`nightly` prerelease](https://github.com/cvasseng/turminder/releases) built
from `main`, with a `SHA256SUMS` file to check them against. Linux gets a
`.deb` and a portable AppImage, macOS a `.dmg`, and Windows an installer. The
macOS artifact is unsigned and says so.

## Staying up across reboots

A systemd user unit ships in `contrib/systemd/`. Run `npm run build`, copy
the unit to `~/.config/systemd/user/`, point its `WorkingDirectory` at your
clone, and:

```sh
systemctl --user enable --now turminder
```

The header comments in the unit cover starting at boot and the headless
secret backends.

## Connecting another device

Open the chat on the phone, or the extension's options page, and press
**connect this device**. It shows a short code, and a dialog appears on a
device that is already linked carrying the same code and a field for what to
call the new one. Check that the codes match, name it, approve. Nothing to
type or scan, and the assistant never sees the token.

Two other directions work:

- Ask the assistant to connect a device and it answers with a one-time link
  and QR code.
- If no screen is free to show a prompt, say "connect this device, the code
  is K7M-P42" and it approves that way.

The CLI is for a headless first run, before anything is connected, which is
the one moment there is nobody to ask:

```sh
npx tsx src/index.ts token create phone --qr
```

On a VM or a box nobody watches, that token scrolls past in a journal. Start
the service once with `TURMINDER_PAIR_FIRST_DEVICE=1` instead, and the first
browser that opens it is connected without a click or a code. The door shuts
for good as soon as that device is in, or as soon as any device signs in, and
stays shut across restarts even with the variable still set. Until then,
anyone who can reach the port can be that first device, so set it, connect,
remove it, and keep the bind on a network you trust while it is set.

## Reaching it over a LAN

Set `bind: 0.0.0.0:7787` in `~/.turminder/config/turminder.yaml` and put it
behind Tailscale or WireGuard. Device tokens are the only gate and traffic is
plain HTTP. Set `gateway.public_url` to the address other devices should use,
or the QR codes guess it from your interfaces.

## Running in a container

The image runs the service as an unprivileged user (uid 1000) with its data
directory at `/data`, on one volume. Each release is published as
`ghcr.io/cvasseng/turminder:<version>` and `:latest`, and each nightly as
`:nightly`. All of them are amd64 only. Every published image passed the same
end-to-end check `npm run docker:smoke` runs. The seccomp profile below is
`contrib/docker/seccomp-chromium.json` from the repo:

```sh
docker run -d --name turminder -p 192.0.2.10:7787:7787 -v turminder-data:/data \
  --security-opt seccomp=contrib/docker/seccomp-chromium.json \
  ghcr.io/cvasseng/turminder:latest
```

To build it yourself instead, run `docker build -t turminder:local .` from the
repo root and use `turminder:local` wherever these examples name the
published image.

The seccomp profile is Docker's default plus the user-namespace calls Chromium's
sandbox needs, with no capability added. Without it the service runs but PDF
export fails with `print_failed` and `code.*` returns `sandbox_unavailable`. Add the same `--security-opt` to the other
`docker run` lines below that start the service.

The profile also allows `mount`, `umount2` and `pivot_root`, which the code
sandbox (`code.*`) needs to build its own namespaces; nothing else changes
without it. On a host where
Docker applies its default AppArmor profile, that profile refuses the sandbox
its mounts whatever the seccomp profile says. There are two answers.
`--security-opt apparmor=unconfined` (the commented-out line in
`compose.yaml`) removes Docker's AppArmor layer from this container, which is
reasonable where the container has a machine or VM to itself. On a shared
host, have the administrator load an AppArmor profile that is Docker's
default without the mount denial.

`contrib/docker/compose.yaml` is the same thing as a compose file, with the
optional parts below commented out. Run it from the repo root with
`docker compose -f contrib/docker/compose.yaml up -d --build`; it builds the
image from your checkout, and replacing its `build:` block with
`image: ghcr.io/cvasseng/turminder:latest` runs the published one. The image
carries git, gpg, poppler and Debian's chromium. It has no desktop
notification tool, and the bundled daemon is off on a server anyway, so
notifications reach you through the chat and your connected devices.

The service listens on `0.0.0.0:7787` inside the container (`TURMINDER_BIND`),
so publish the port on the address you want it reached on, as above, rather
than on every interface. A one-off command runs against the same volume, for
example `docker run --rm -v turminder-data:/data ghcr.io/cvasseng/turminder:latest token list`.

### Where to put it

It speaks plain HTTP, and the device token is the only gate. Put it on a
network you trust, such as a tailnet or a VPN, and publish the port on that
address only.

Put https in front of it, with a reverse proxy or `tailscale serve`. The
browser only allows the microphone and the installable app on https, and most
OAuth providers refuse an `http://` redirect. Then set `gateway.public_url` in
`config/turminder.yaml` to that address (say `https://turminder.example.test`),
so the QR codes and sign-in links use it.

### Secrets

There is no OS vault in a container, so the `os` backend is never offered.
Two backends work.

The quick path is `plain`. Before onboarding the store is `auto`, which is the
plain file in `/data/secrets/`; onboarding offers `plain` and pins it. The data
volume is then the secret, so keep it on encrypted storage and out of backups
you do not control.

The hardened path is `gpg`, with the key kept outside the volume so a copy of
the volume carries `secrets.yaml.gpg` and not the means to open it. On your own
machine, generate a key with no passphrase and export it:

```sh
export GNUPGHOME="$(mktemp -d)"
gpg --batch --passphrase '' --quick-generate-key 'Turminder <turminder@example.test>' default default never
gpg --list-secret-keys --with-colons | awk -F: '$1=="fpr" {print $10; exit}'
# 0123456789ABCDEF0123456789ABCDEF01234567  (yours will differ)
gpg --armor --export-secret-keys 0123456789ABCDEF0123456789ABCDEF01234567 > /srv/turminder-keys/turminder-gpg.asc
chmod 0444 /srv/turminder-keys/turminder-gpg.asc
```

Hand the file to the container at `/run/secrets/turminder-gpg.asc`, read-only,
and pass the fingerprint as `TURMINDER_GPG_KEY`. It outranks `secrets.gpg_key`
in the config file, and an empty value counts as unset. The keyring the
entrypoint builds from the file lives in `/run/turminder-gnupg`, which should
be a tmpfs so it never touches disk (without one, the imported key sits on the
container's writable layer, and `docker commit` or `docker export` would carry
it):

```sh
docker run -d --name turminder -p 192.0.2.10:7787:7787 -v turminder-data:/data \
  -v /srv/turminder-keys/turminder-gpg.asc:/run/secrets/turminder-gpg.asc:ro \
  --tmpfs /run/turminder-gnupg:uid=1000,gid=1000,mode=0700 \
  -e TURMINDER_GPG_KEY=0123456789ABCDEF0123456789ABCDEF01234567 \
  --security-opt seccomp=contrib/docker/seccomp-chromium.json \
  ghcr.io/cvasseng/turminder:latest
```

With compose, uncomment the `secrets`, `tmpfs` and `TURMINDER_GPG_KEY` lines
and the top-level `secrets` block. The key file must be readable by uid 1000,
which is why it is mode 0444 above; do not put it on the data volume, and keep it outside the repo checkout
(`/srv/turminder-keys/` here), where it cannot be built into the image or
committed. The
entrypoint imports the key on every start and refuses to start, with one line
on stderr, if the file will not import or if `TURMINDER_GPG_KEY` names no
secret key in it. Onboarding then offers `gpg`, and
`docker exec turminder turminder secrets migrate gpg` does the same from a
terminal. If you keep the plain backend you will see its startup warning on
every start; that is intended.

### Connecting the first device

Either start the container once with `TURMINDER_PAIR_FIRST_DEVICE=1` (add
`-e TURMINDER_PAIR_FIRST_DEVICE=1` to the run line, or uncomment it in the
compose file), open the page, and remove the variable afterwards; or mint a
token from the host:

```sh
docker exec turminder turminder token create phone --qr
```

The first way is described under "Connecting another device" above, including
what shuts the door. Until it shuts, anyone who can reach the port can be that
first device.

### The desktop app and your files

The desktop app connects to a service on another machine in connect mode.
Over that same connection it keeps the files folder in step with a folder on
your computer, so you can edit the assistant's files in your own editor. There
is nothing extra to run or configure in the container for that.

### Google Calendar

Google's sign-in sends the browser back to a loopback address on the machine
running the service, so it does not complete from a browser on another machine.
