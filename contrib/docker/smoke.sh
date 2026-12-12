#!/usr/bin/env bash
# The end-to-end check of the container image (§36.5): builds it, runs it on a
# fresh named volume with a random host port, exits non-zero on the first failed
# step, and removes every container and volume it made on every exit path.
# Needs docker, curl, node, sha256sum, and gpg (step 8). No model endpoint.
set -euo pipefail

cd "$(dirname "$0")/../.."

RUN_ID="smoke-$$-$(date +%s)"
# TURMINDER_SMOKE_IMAGE names an image already built (CI checks the exact image
# it then publishes, §32.3): the build step is skipped and the image is kept.
IMAGE="${TURMINDER_SMOKE_IMAGE:-turminder:$RUN_ID}"
C1="tm-$RUN_ID-a"
C2="tm-$RUN_ID-b"
C3="tm-$RUN_ID-c"
C4="tm-$RUN_ID-d"
C5="tm-$RUN_ID-e"
SECCOMP="$PWD/contrib/docker/seccomp-chromium.json"
V1="tm-$RUN_ID-a"
V2="tm-$RUN_ID-b"
WORK="$(mktemp -d)"
TOKEN=""
BASE=""

cleanup() {
  local rc=$?
  set +e
  docker rm -f "$C1" "$C2" "$C3" "$C4" "$C5" >/dev/null 2>&1
  docker volume rm -f "$V1" "$V2" >/dev/null 2>&1
  [ -n "${TURMINDER_SMOKE_IMAGE:-}" ] || docker image rm -f "$IMAGE" >/dev/null 2>&1
  rm -rf "$WORK"
  if [ "$rc" -ne 0 ]; then echo "SMOKE FAILED (exit $rc)" >&2; fi
  exit "$rc"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

for tool in docker curl node sha256sum gpg; do
  command -v "$tool" >/dev/null || fail "needs $tool on the host"
done

# JSON field from stdin: json '.a.b'. node is already a prerequisite of the repo.
json() {
  node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let v = JSON.parse(s);
      for (const k of process.argv[1].split(".").filter(Boolean)) v = v?.[k];
      process.stdout.write(v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
    });' "$1"
}

# The token reaches curl through a private config file, never argv or output.
write_auth() {
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" >"$WORK/auth.curl"
}
api() { curl -sS -K "$WORK/auth.curl" "$@"; }

wait_health() { # <container> <base_url>
  local i body
  for i in $(seq 1 60); do
    body="$(curl -fsS "$2/healthz" 2>/dev/null || true)"
    if [ "$(printf '%s' "$body" | json status 2>/dev/null || true)" = "ok" ]; then return 0; fi
    sleep 1
  done
  docker logs --tail 30 "$1" >&2 || true
  return 1
}

manifest_sha() { # <path> -> sha256 or empty
  api "$BASE/api/files/manifest" |
    node -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const f = JSON.parse(s).files.find((x) => x.path === process.argv[1]);
        process.stdout.write(f ? f.sha256 : "");
      });' "$1"
}

if [ -n "${TURMINDER_SMOKE_IMAGE:-}" ]; then
  step "use the prebuilt image"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "no image $IMAGE"
  ok "using $IMAGE ($(docker image inspect -f '{{.Size}}' "$IMAGE") bytes)"
else
  step "build the image"
  docker build -t "$IMAGE" . >"$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log" >&2; fail "docker build"; }
  ok "built $IMAGE ($(docker image inspect -f '{{.Size}}' "$IMAGE") bytes)"
fi

# 1 ---------------------------------------------------------------------------
step "1. healthz answers ok; the process is uid 1000"
docker volume create "$V1" >/dev/null
docker run -d --name "$C1" --security-opt "seccomp=$SECCOMP" -p 127.0.0.1::7787 -v "$V1":/data "$IMAGE" >/dev/null
PORT="$(docker port "$C1" 7787/tcp | head -n1 | sed 's/.*://')"
BASE="http://127.0.0.1:$PORT"
wait_health "$C1" "$BASE" || fail "healthz did not answer ok within 60 s"
UID_IN="$(docker exec "$C1" id -u)"
[ "$UID_IN" = "1000" ] || fail "exec user is uid $UID_IN, not 1000"
PID1_UID="$(docker exec "$C1" awk '/^Uid:/ {print $2}' /proc/1/status)"
[ "$PID1_UID" = "1000" ] || fail "the container's pid 1 runs as uid $PID1_UID, not 1000"
ok "healthz ok on 127.0.0.1:$PORT; uid $UID_IN"

# 2 ---------------------------------------------------------------------------
step "2. token create smoke"
TOKEN="$(docker exec "$C1" turminder token create smoke 2>/dev/null | head -n1 | tr -d '\r\n')"
[ -n "$TOKEN" ] || fail "no token in the command's output"
write_auth
unset_code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/files/manifest")"
[ "$unset_code" = "401" ] || fail "manifest without a token answered $unset_code, wanted 401"
auth_code="$(api -o /dev/null -w '%{http_code}' "$BASE/api/files/manifest")"
[ "$auth_code" = "200" ] || fail "manifest with the minted token answered $auth_code"
ok "token minted (value not shown); 401 without it, 200 with it"

# 3 ---------------------------------------------------------------------------
step "3. host -> server: PUT /api/files/sync, base none"
printf 'hello from the host\n' >"$WORK/hello.md"
HELLO_SHA="$(sha256sum "$WORK/hello.md" | cut -d' ' -f1)"
RESP="$(api -w '\n%{http_code}' -X PUT -H 'X-Turminder-Base: none' \
  -H 'Content-Type: application/octet-stream' --data-binary @"$WORK/hello.md" \
  "$BASE/api/files/sync?path=smoke/hello.md")"
CODE="${RESP##*$'\n'}"; BODY="${RESP%$'\n'*}"
[ "$CODE" = "200" ] || fail "PUT answered $CODE: $BODY"
[ "$(printf '%s' "$BODY" | json action)" = "created" ] || fail "action was not created: $BODY"
[ "$(printf '%s' "$BODY" | json sha256)" = "$HELLO_SHA" ] || fail "PUT sha256 differs from the host's"
[ "$(manifest_sha smoke/hello.md)" = "$HELLO_SHA" ] || fail "manifest sha256 differs from the host's"
# Read first, match after: `grep -q` leaves at its first match, and under
# pipefail a writer cut off mid-output fails the pipeline although the line was
# there (seen in CI: the commit was first in the log and the check failed).
GIT_LOG=$(docker exec "$C1" git -C /data log --format=%s)
if ! grep -Fxq 'Added on smoke: smoke/hello.md' <<<"$GIT_LOG"; then
  # What the commit attempt left behind: the PUT's own `committed` flag, the
  # repo's state, and the service's git warnings (no request bodies or tokens).
  echo "PUT committed=$(printf '%s' "$BODY" | json committed)" >&2
  docker exec "$C1" git -C /data log --format=%s -5 >&2 || true
  docker exec "$C1" git -C /data status --short >&2 || true
  docker logs "$C1" 2>&1 | grep -i 'git' | tail -20 >&2 || true
  fail "git log has no 'Added on smoke: smoke/hello.md'"
fi
ok "200 created; manifest sha256 matches; commit 'Added on smoke: smoke/hello.md'"

# 4 ---------------------------------------------------------------------------
step "4. server -> host: edit inside the container, watcher settles"
docker exec "$C1" sh -c 'printf "edited on the server\n" > /data/files/smoke/hello.md'
printf 'edited on the server\n' >"$WORK/server.md"
SERVER_SHA="$(sha256sum "$WORK/server.md" | cut -d' ' -f1)"
CHANGED=""
for _ in $(seq 1 90); do
  CUR="$(manifest_sha smoke/hello.md)"
  if [ "$CUR" = "$SERVER_SHA" ]; then CHANGED=1; break; fi
  sleep 1
done
[ -n "$CHANGED" ] || fail "the manifest never showed the server's edit"
api -D "$WORK/raw.h" -o "$WORK/raw.body" "$BASE/api/files/raw?path=smoke/hello.md"
cmp -s "$WORK/raw.body" "$WORK/server.md" || fail "raw bytes differ from the server's edit"
HDR="$(tr -d '\r' <"$WORK/raw.h" | awk 'tolower($1)=="x-turminder-sha256:" {print $2}')"
[ "$HDR" = "$SERVER_SHA" ] || fail "X-Turminder-Sha256 was '$HDR'"
ok "manifest sha256 changed; raw bytes and X-Turminder-Sha256 match"

# 5 ---------------------------------------------------------------------------
step "5. conflict: PUT against the stale step-3 hash"
printf 'a different host edit\n' >"$WORK/stale.md"
RESP="$(api -w '\n%{http_code}' -X PUT -H "X-Turminder-Base: $HELLO_SHA" \
  -H 'Content-Type: application/octet-stream' --data-binary @"$WORK/stale.md" \
  "$BASE/api/files/sync?path=smoke/hello.md")"
CODE="${RESP##*$'\n'}"; BODY="${RESP%$'\n'*}"
[ "$CODE" = "409" ] || fail "stale PUT answered $CODE: $BODY"
[ "$(printf '%s' "$BODY" | json error)" = "conflict" ] || fail "error was not conflict: $BODY"
COPY="$(printf '%s' "$BODY" | json conflict_path)"
[ -n "$COPY" ] || fail "no conflict_path in $BODY"
[ -n "$(manifest_sha "$COPY")" ] || fail "conflict copy '$COPY' is not in the manifest"
docker exec "$C1" test -f "/data/files/$COPY" || fail "conflict copy '$COPY' is not on disk"
[ "$(manifest_sha smoke/hello.md)" = "$SERVER_SHA" ] || fail "the original no longer holds the server's bytes"
ok "409 conflict; copy exists; original keeps the server's bytes"

# 6 ---------------------------------------------------------------------------
step "6. delete with the current hash"
CODE="$(api -o "$WORK/del.body" -w '%{http_code}' -X DELETE -H "X-Turminder-Base: $SERVER_SHA" \
  "$BASE/api/files/sync?path=smoke/hello.md")"
[ "$CODE" = "200" ] || fail "DELETE answered $CODE: $(cat "$WORK/del.body")"
[ -z "$(manifest_sha smoke/hello.md)" ] || fail "the file is still in the manifest"
ok "200; gone from the manifest"

# 7 ---------------------------------------------------------------------------
step "7. print: the profile is what lets Chromium's sandbox start"
DUMP='printf "<p>one</p>\n<p>two</p>\n<p>three</p>\n" > /tmp/print.html;
  timeout 20 chromium --headless=new --user-data-dir="$(mktemp -d)" --dump-dom file:///tmp/print.html'
if ! DOM="$(docker exec "$C1" sh -c "$DUMP" 2>"$WORK/chromium.err")"; then
  tail -3 "$WORK/chromium.err" >&2
  fail "chromium did not finish a headless dump as uid 1000 under the seccomp profile"
fi
case "$DOM" in *three*) ;; *) fail "the dumped DOM lacks the page's text" ;; esac
ok "with the profile, chromium dumped the page within 20 s"
# Same image, entrypoint and volume, default seccomp: the same command must
# fail with Chromium's sandbox error, which proves the profile is what makes it
# work and not a sandbox quietly switched off. C1 is stopped first because one
# data dir has one live service.
docker stop "$C1" >/dev/null
docker run -d --name "$C4" -v "$V1":/data "$IMAGE" >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Running}}' "$C4")" = "true" ] && break
  sleep 1
done
if docker exec "$C4" sh -c "$DUMP" >/dev/null 2>"$WORK/nosandbox.err"; then
  fail "chromium also ran without the profile; the check proves nothing"
fi
grep -q 'No usable sandbox' "$WORK/nosandbox.err" ||
  { tail -3 "$WORK/nosandbox.err" >&2; fail "without the profile it failed, but not with the sandbox error"; }
docker rm -f "$C4" >/dev/null
ok "without the profile, the same command fails with 'No usable sandbox'"

# 8 ---------------------------------------------------------------------------
step "8. gpg: key outside the volume"
export GNUPGHOME="$WORK/host-gnupg"
mkdir -m 700 "$GNUPGHOME"
gpg --batch --quiet --passphrase '' --quick-generate-key 'Smoke <smoke@example.test>' default default never 2>/dev/null
FPR="$(gpg --batch --list-secret-keys --with-colons 2>/dev/null | awk -F: '$1=="fpr" {print $10; exit}')"
[ -n "$FPR" ] || fail "no fingerprint for the throwaway key"
gpg --batch --armor --export-secret-keys "$FPR" >"$WORK/key.asc" 2>/dev/null
chmod 0444 "$WORK/key.asc" # the container's uid 1000 must be able to read the bind mount
unset GNUPGHOME

docker volume create "$V2" >/dev/null
docker run -d --name "$C2" --security-opt "seccomp=$SECCOMP" -p 127.0.0.1::7787 -v "$V2":/data \
  -v "$WORK/key.asc":/run/secrets/turminder-gpg.asc:ro \
  --tmpfs /run/turminder-gnupg:uid=1000,gid=1000,mode=0700 \
  -e TURMINDER_GPG_KEY="$FPR" "$IMAGE" >/dev/null
PORT2="$(docker port "$C2" 7787/tcp | head -n1 | sed 's/.*://')"
wait_health "$C2" "http://127.0.0.1:$PORT2" || fail "the gpg container did not become healthy"
docker exec "$C2" turminder secrets migrate gpg >"$WORK/migrate.out" 2>&1 ||
  { cat "$WORK/migrate.out" >&2; fail "secrets migrate gpg"; }
docker exec "$C2" test -f /data/secrets/secrets.yaml.gpg || fail "secrets.yaml.gpg is missing"
if docker exec "$C2" test -e /data/secrets/secrets.yaml; then fail "secrets.yaml still exists"; fi
LEAK="$(docker exec "$C2" find /data \( -name 'private-keys-v1.d' -o -name '*.asc' \) -print)"
[ -z "$LEAK" ] || fail "private key material under /data: $LEAK"
ok "migrated to gpg; secrets.yaml.gpg present, secrets.yaml gone, no key material in /data"

docker stop "$C2" >/dev/null
printf 'this is not a key\n' >"$WORK/corrupt.asc"
chmod 0444 "$WORK/corrupt.asc"
docker run -d --name "$C3" --security-opt "seccomp=$SECCOMP" -v "$V2":/data \
  -v "$WORK/corrupt.asc":/run/secrets/turminder-gpg.asc:ro \
  --tmpfs /run/turminder-gnupg:uid=1000,gid=1000,mode=0700 \
  -e TURMINDER_GPG_KEY="$FPR" "$IMAGE" >/dev/null
set +e
RC="$(timeout 60 docker wait "$C3")"
WAIT_RC=$?
set -e
[ "$WAIT_RC" -eq 0 ] || fail "the container with a corrupt key file was still running after 60 s"
docker logs "$C3" >"$WORK/corrupt.out" 2>&1
[ "$RC" -ne 0 ] || fail "a corrupt key file did not stop the start"
grep -q '^turminder: the gpg key file' "$WORK/corrupt.out" || { cat "$WORK/corrupt.out" >&2; fail "the entrypoint's message is missing"; }
ok "a corrupt key file fails the start (exit $RC) with the entrypoint's message"

# A key id that looks like an option is a name to look up, never a flag.
docker rm -f "$C3" >/dev/null
docker run -d --name "$C3" --security-opt "seccomp=$SECCOMP" -v "$V2":/data \
  -v "$WORK/key.asc":/run/secrets/turminder-gpg.asc:ro \
  --tmpfs /run/turminder-gnupg:uid=1000,gid=1000,mode=0700 \
  -e TURMINDER_GPG_KEY=--version "$IMAGE" >/dev/null
set +e
RC="$(timeout 60 docker wait "$C3")"
WAIT_RC=$?
set -e
[ "$WAIT_RC" -eq 0 ] && [ "$RC" -ne 0 ] || fail "TURMINDER_GPG_KEY=--version did not stop the start"
C3_LOGS=$(docker logs "$C3" 2>&1)
grep -q '^turminder: TURMINDER_GPG_KEY names no secret key' <<<"$C3_LOGS" || fail "the no-secret-key message is missing"
ok "TURMINDER_GPG_KEY=--version fails the start"

# 9 ---------------------------------------------------------------------------
step "9. code sandbox: the profile is what lets bwrap build its namespaces"
# A fresh container on the first volume (C1 is stopped, one data dir has one
# live service), with the profile. The file the runs look at is put in the
# store by hand; step 6 deleted the one from step 3.
# Where Docker applies its default AppArmor profile (CI's runner does), that
# profile denies mount whatever seccomp says (§38.6), so both containers of this
# step are started with apparmor=unconfined and still differ only in seccomp.
AA=()
DOCKER_SECURITY=$(docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)
if grep -qi apparmor <<<"$DOCKER_SECURITY"; then
  AA=(--security-opt apparmor=unconfined)
  ok "step 9 mode: AppArmor listed by docker info; both containers run with apparmor=unconfined"
else
  ok "step 9 mode: no AppArmor listed by docker info; no AppArmor option added"
fi
docker run -d --name "$C5" ${AA[@]+"${AA[@]}"} --security-opt "seccomp=$SECCOMP" -p 127.0.0.1::7787 -v "$V1":/data "$IMAGE" >/dev/null
wait_health "$C5" "http://127.0.0.1:$(docker port "$C5" 7787/tcp | head -n1 | sed 's/.*://')" || fail "the code container did not become healthy"
docker exec "$C5" sh -c 'mkdir -p /data/files/smoke && printf "hello\n" > /data/files/smoke/hello.md'
OUT="$(docker exec "$C5" turminder code run smoke 'rg -c hello /files/smoke/hello.md && echo kept > kept.txt' 2>"$WORK/code1.err")" ||
  { cat "$WORK/code1.err" >&2; fail "the first sandbox run did not exit 0"; }
[ "$(printf '%s' "$OUT" | tr -d '\r\n')" = "1" ] || fail "rg did not print a count of 1: '$OUT'"
OUT="$(docker exec "$C5" turminder code run smoke 'cat kept.txt; ls /data; cat /proc/1/environ' 2>"$WORK/code2.err")" && RC=0 || RC=$?
[ "$RC" -ne 0 ] || fail "reading the data dir and the host's /proc succeeded inside the sandbox"
case "$OUT" in *kept*) ;; *) cat "$WORK/code2.err" >&2; fail "the file written by the first run is not there"; esac
[ "$(grep -c 'No such file or directory' "$WORK/code2.err")" -ge 2 ] ||
  { cat "$WORK/code2.err" >&2; fail "the data dir and /proc/1/environ were not both missing"; }
if docker exec "$C5" turminder code run smoke 'python3 -c "import urllib.request as u; u.urlopen(\"http://1.1.1.1\", timeout=3)"' >/dev/null 2>"$WORK/code-net.err"; then
  fail "a connect to a public address succeeded inside the sandbox"
fi
# The interpreter's own network error, not merely a failed exit: a missing
# python3 or any other failure must not pass for "no network".
grep -Eq 'URLError|Network is unreachable' "$WORK/code-net.err" ||
  { tail -3 "$WORK/code-net.err" >&2; fail "the connect failed, but not with the interpreter's network error"; }
ok "with the profile: a run counted the match and kept a file; the data dir and /proc/1 are not there; no network"
# Same image, entrypoint and volume, default seccomp: the first command must be
# refused with the sandbox's own error, and nothing runs unsandboxed.
docker rm -f "$C5" >/dev/null
docker run -d --name "$C5" ${AA[@]+"${AA[@]}"} -p 127.0.0.1::7787 -v "$V1":/data "$IMAGE" >/dev/null
wait_health "$C5" "http://127.0.0.1:$(docker port "$C5" 7787/tcp | head -n1 | sed 's/.*://')" || fail "the container without the profile did not become healthy"
if docker exec "$C5" turminder code run smoke 'rg -c hello /files/smoke/hello.md' >"$WORK/code3.out" 2>"$WORK/code3.err"; then
  fail "the sandbox also ran without the profile; the check proves nothing"
fi
grep -q 'sandbox_unavailable' "$WORK/code3.err" ||
  { tail -3 "$WORK/code3.err" >&2; fail "without the profile it failed, but not with sandbox_unavailable"; }
[ ! -s "$WORK/code3.out" ] || fail "something ran without the sandbox"
docker rm -f "$C5" >/dev/null
ok "without the profile, the same command fails with sandbox_unavailable"

printf '\nSMOKE PASSED\n'
