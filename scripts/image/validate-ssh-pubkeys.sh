#!/bin/sh
# validate-ssh-pubkeys.sh — structural SSH public-key validation (I001 P2-1).
#
# Reads authorized_keys-format lines on stdin and fail-closes unless EVERY
# non-empty line is a structurally valid SSH public key. Parsing is done by
# ssh-keygen itself (`ssh-keygen -l -f`), so the type token, base64 blob and
# key length must be internally consistent: a syntactically base64-looking but
# unusable blob (e.g. `ssh-ed25519 QUFBQQ== comment`) is rejected. Private-key
# material is rejected before parsing. No key bytes are persisted or logged.
set -eu

command -v ssh-keygen >/dev/null 2>&1 || { echo "ssh-keys: ssh-keygen is required" >&2; exit 2; }

count=0
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [ -n "$line" ]; do
  line=$(printf '%s' "$line" | tr -d '\r')
  [ -n "$line" ] || continue
  case "$line" in
    *"PRIVATE KEY"*) echo "ssh-keys: private-key material is forbidden" >&2; exit 1 ;;
  esac
  printf '%s\n' "$line" > "$tmp"
  if ! ssh-keygen -l -f "$tmp" >/dev/null 2>&1; then
    echo "ssh-keys: structurally invalid public key line (type: ${line%% *}): rejected" >&2
    exit 1
  fi
  count=$((count + 1))
done

[ "$count" -gt 0 ] || { echo "ssh-keys: at least one SSH public key is required" >&2; exit 1; }
echo "ssh-keys: $count structurally valid public key(s)"
