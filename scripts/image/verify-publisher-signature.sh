#!/bin/sh
# verify-publisher-signature.sh — publisher-authenticated trust gate (I001 R2).
#
# The Alpine base image trust root is the PUBLISHER's OpenPGP signature over
# the artifact bytes, not cross-mirror agreement. This helper:
#   1. imports the committed publisher key into an isolated keyring,
#   2. checks the key's primary fingerprint against the pinned constant,
#   3. gpgv-verifies the detached armored signature over the artifact bytes.
# Any failure is fatal (fail closed). A mirror may serve bytes; only the
# publisher key may define trust.
#
# usage: verify-publisher-signature.sh <artifact> <detached-asc> <key-file> <pinned-fingerprint>
set -eu

if [ "$#" -ne 4 ]; then
  echo "usage: $0 <artifact> <detached-asc> <key-file> <pinned-fingerprint>" >&2
  exit 2
fi

artifact=$1
asc=$2
keyfile=$3
pinned_fpr=$4

[ -f "$artifact" ] || { echo "publisher-sig: artifact not found: $artifact" >&2; exit 2; }
[ -f "$asc" ] || { echo "publisher-sig: detached signature not found: $asc" >&2; exit 2; }
[ -f "$keyfile" ] || { echo "publisher-sig: publisher key file not found: $keyfile" >&2; exit 2; }
command -v gpg >/dev/null 2>&1 || { echo "publisher-sig: gpg is required" >&2; exit 2; }
command -v gpgv >/dev/null 2>&1 || { echo "publisher-sig: gpgv is required" >&2; exit 2; }

case "$pinned_fpr" in
  ''|*[!0-9A-Fa-f]*)
    echo "publisher-sig: pinned fingerprint must be hex: $pinned_fpr" >&2
    exit 2
    ;;
esac
[ "${#pinned_fpr}" -eq 40 ] || { echo "publisher-sig: pinned fingerprint must be 40 hex chars" >&2; exit 2; }

ring_dir=$(mktemp -d)
trap 'rm -rf "$ring_dir"' EXIT
chmod 700 "$ring_dir"
GNUPGHOME=$ring_dir
export GNUPGHOME

# Import must succeed and yield the exact pinned primary fingerprint.
gpg --batch --quiet --import "$keyfile" 2>/dev/null \
  || { echo "publisher-sig: cannot import publisher key: $keyfile" >&2; exit 1; }
actual_fpr=$(gpg --batch --show-keys --with-colons "$keyfile" 2>/dev/null \
  | awk -F: '/^fpr/ { print $10; exit }' | tr 'A-F' 'a-f')
[ "$actual_fpr" = "$(printf '%s' "$pinned_fpr" | tr 'A-F' 'a-f')" ] || {
  echo "publisher-sig: key fingerprint mismatch" >&2
  echo "  pinned: $pinned_fpr" >&2
  echo "  actual: $actual_fpr" >&2
  exit 1
}

# Detached-signature verification over the exact artifact bytes.
gpgv --keyring "$ring_dir/pubring.kbx" "$asc" "$artifact" 2>&1
