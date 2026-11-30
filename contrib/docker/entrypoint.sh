#!/bin/sh
# The image's entrypoint (§36.3). With a key file mounted at
# /run/secrets/turminder-gpg.asc it imports the key into a keyring that lives
# on a tmpfs, so a copy of the data volume carries secrets.yaml.gpg and not the
# means to open it. With no key file it does nothing gpg-related. It never
# writes config/turminder.yaml: the scaffold owns that file.
set -eu

KEYFILE=/run/secrets/turminder-gpg.asc

if [ -e "$KEYFILE" ]; then
  GNUPGHOME=/run/turminder-gnupg
  export GNUPGHOME
  mkdir -p "$GNUPGHOME"
  if ! chmod 0700 "$GNUPGHOME" 2>/dev/null; then
    echo "turminder: cannot make $GNUPGHOME private; mount a tmpfs there with uid=1000,mode=0700" >&2
    exit 1
  fi
  if ! gpg --batch --import "$KEYFILE" >/dev/null 2>&1; then
    echo "turminder: the gpg key file $KEYFILE could not be imported; check it is an armored secret key with no passphrase" >&2
    exit 1
  fi
  if [ -n "${TURMINDER_GPG_KEY:-}" ] \
     && ! gpg --batch --list-secret-keys --with-colons -- "$TURMINDER_GPG_KEY" >/dev/null 2>&1; then
    echo "turminder: TURMINDER_GPG_KEY names no secret key in the imported keyring" >&2
    exit 1
  fi
fi

exec node /app/dist/src/index.js "$@"
