#!/usr/bin/env bash
# Q07 packaging transport probe: which hosts are reachable by which transport
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY
P=http://127.0.0.1:10808
probe() { # label url extra_curl_args...
  local label=$1 url=$2; shift 2
  local code
  code=$(curl -sIL -m 20 -o /dev/null -w '%{http_code}' "$@" "$url" 2>/dev/null || echo "err_$?")
  echo "PROBE[$label] $code $url"
}
probe dlcdn_direct  https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc
probe dlcdn_socks   https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc -x socks5h://127.0.0.1:10808
probe npmjs_direct  https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz
probe npmjs_socks   https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz -x socks5h://127.0.0.1:10808
probe npmjs_proxy   https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz -x $P
probe npmmirror_direct https://registry.npmmirror.com/pnpm/-/pnpm-10.15.1.tgz
probe tuna_direct   https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc
probe tuna_socks    https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc -x socks5h://127.0.0.1:10808
probe aliyunmirror_direct https://mirrors.aliyun.com/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc
# digest ground truth: npmmirror bytes vs pinned constant
echo "== npmmirror pnpm tgz sha256 =="
curl -sL -m 60 -o /tmp/q07r-pnpm.tgz https://registry.npmmirror.com/pnpm/-/pnpm-10.15.1.tgz && sha256sum /tmp/q07r-pnpm.tgz
echo "pinned: 8c53af02ae3ec1fb0ae75377f8d4d6217c2d7cbe6f03c16350cabf7493de6eff"
rm -f /tmp/q07r-pnpm.tgz
