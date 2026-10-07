#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <artifact> <sha512-sidecar>" >&2
  exit 2
fi

artifact=$1
sidecar=$2

[ -f "$artifact" ] || { echo "checksum: artifact not found: $artifact" >&2; exit 2; }
[ -f "$sidecar" ] || { echo "checksum: sidecar not found: $sidecar" >&2; exit 2; }
command -v sha512sum >/dev/null 2>&1 || { echo "checksum: sha512sum is required" >&2; exit 2; }

expected=$(awk 'NF { print $1; exit }' "$sidecar")
case "$expected" in
  ''|*[!0-9a-fA-F]*)
    echo "checksum: invalid sha512 sidecar: $sidecar" >&2
    exit 2
    ;;
esac
[ "${#expected}" -eq 128 ] || { echo "checksum: expected 128 hex chars, got ${#expected}" >&2; exit 2; }

actual=$(sha512sum "$artifact" | awk '{print $1}')
if [ "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" != "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" ]; then
  echo "checksum: SHA512 mismatch for $artifact" >&2
  exit 1
fi

printf '%s\n' "$actual"
