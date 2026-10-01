#!/bin/sh
# VAL001 validation bootstrap (throwaway, I001/E3 user-data pattern)
# Injects the throwaway validation pubkey and makes node reachable on the
# non-login-shell PATH. No other mutation.
mkdir -p /root/.ssh
printf "%s
" 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 val001-throwaway-20261001' >> /root/.ssh/authorized_keys
chmod 700 /root/.ssh
chmod 600 /root/.ssh/authorized_keys
NODE_BIN=/usr/local/bin/node
[ -x "$NODE_BIN" ] || NODE_BIN=$(command -v node)
[ -e /usr/bin/node ] || ln -sf "$NODE_BIN" /usr/bin/node
mkdir -p /run/netns
exit 0
