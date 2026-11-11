#!/usr/bin/env python3
# i85x-hk gateway connection dispatcher (systemd 255 compatible).
#
# The product's rendered socket-per-connection artifact (renderV06SshGatewaySystemd)
# requires systemd >= 256 (template Service= in Accept=yes sockets). This host runs
# systemd 255, where that fails with "Failed to set socket on service: Invalid
# argument". This dispatcher preserves the SECURITY-RELEVANT invariant instead:
# every accepted gateway connection is served by `sshd -i -f <restricted config>`
# inside its own transient `runx-ssh@<n>-<local>-<peer>.service` unit (own cgroup),
# exactly the unit shape the product's peer-verification, admission binding and
# watchdog fencing verify. Bytes are relayed between the TCP connection and the
# per-connection unit's stdin/stdout pipes (sshd inetd mode is byte-stream clean).
import asyncio
import socket
import subprocess
import sys

LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 22
SSHD = "/usr/sbin/sshd"
CONF = "/etc/ssh/runx-sshd-gateway.conf"
CONN_SEQ = 0


def unit_name(seq: int, local: str, peer: str) -> str:
    # matches the product fencing comment shape: runx-ssh@0-10.0.0.1:2222-192.0.2.8:51000.service
    return f"runx-ssh@{seq}-{local}-{peer}.service"


async def pipe(reader, writer, close):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    try:
        close()
    except Exception:
        pass


async def handle(conn: socket.socket, seq: int, local: str, peer: str):
    unit = unit_name(seq, local, peer)
    proc = await asyncio.create_subprocess_exec(
        "/usr/bin/systemd-run", "--quiet", "--collect", "--pipe",
        f"--unit={unit}",
        SSHD, "-i", "-f", CONF,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    loop = asyncio.get_event_loop()
    sock_reader = asyncio.StreamReader()
    sock_protocol = asyncio.StreamReaderProtocol(sock_reader)
    transport, _ = await loop.connect_accepted_socket(lambda: sock_protocol, conn)
    sock_writer = asyncio.StreamWriter(transport, sock_protocol, sock_reader, loop)

    async def sock_to_sshd():
        await pipe(sock_reader, proc.stdin, proc.stdin.close)

    async def sshd_to_sock():
        await pipe(proc.stdout, sock_writer, sock_writer.close)

    await asyncio.gather(sock_to_sshd(), sshd_to_sock())
    await proc.wait()


async def handle_wrapped(conn, seq, local, peer):
    try:
        await handle(conn, seq, local, peer)
    except Exception as e:
        print(f"conn {seq} error: {e}", file=sys.stderr, flush=True)
        try:
            conn.close()
        except Exception:
            pass


async def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((LISTEN_HOST, LISTEN_PORT))
    srv.listen(64)
    srv.setblocking(False)
    print(f"i85x-gw-dispatch listening on {LISTEN_HOST}:{LISTEN_PORT}", flush=True)
    loop = asyncio.get_event_loop()
    global CONN_SEQ
    while True:
        conn, addr = await loop.sock_accept(srv)
        CONN_SEQ += 1
        local = f"{LISTEN_HOST}:{LISTEN_PORT}"
        peer = f"{addr[0]}:{addr[1]}"
        asyncio.create_task(handle_wrapped(conn, CONN_SEQ, local, peer))


if __name__ == "__main__":
    asyncio.run(main())
