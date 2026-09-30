# N002 F3 disposable probe worker — production-faithful Alpine 3.21 worker
# (same base as the ecf-alpine-local worker image) with the netns/nft toolchain
# the mechanism needs. NO docker engine: production workers run woodpecker-agent
# with backend=local and job steps as DIRECT host processes — this probe
# reproduces that exec model via nsenter into per-job network namespaces.
FROM alpine:3.21

RUN sed -i 's#dl-cdn.alpinelinux.org#mirrors.tuna.tsinghua.edu.cn#g' /etc/apk/repositories \
  && apk add --no-cache bash iproute2 nftables curl bind-tools jq util-linux

# /dist: compiled per-job gate configs (generated on the host by gen-configs.ts)
# /probe: enforcer + watchdog + job-run scripts
# /run/ecf: enforcer state (bindings, heartbeat, action ledger)
CMD ["/bin/sleep", "infinity"]
