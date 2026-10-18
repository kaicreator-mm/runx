/*
 * Linux-only SSH S3 operator helper.
 *
 * Inherits an ALREADY ACCEPTED local UNIX stream socket on fd 3 (via Node
 * child_process.spawn stdio). Uses SO_PEERCRED on that fd; never trusts
 * pid/uid/gid sent by the client in JSON or an SSH parameter.
 *
 * Operator must compile this on its Linux Gateway host and install binary
 * root-owned and non-group/world-writable. Do not setuid the helper.
 * Exit nonzero and print nothing if the socket is not a connected AF_UNIX
 * peer; NO shell, networking, tokens or private key operations.
 */
#define _GNU_SOURCE
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>
#include <stdio.h>

int main(void) {
#ifdef __linux__
  struct sockaddr_storage name;
  socklen_t name_len = sizeof(name);
  struct ucred peer;
  socklen_t peer_len = sizeof(peer);
  if (getsockname(3, (struct sockaddr *)&name, &name_len) != 0 ||
      name.ss_family != AF_UNIX ||
      getpeername(3, (struct sockaddr *)&name, &name_len) != 0 ||
      name.ss_family != AF_UNIX ||
      getsockopt(3, SOL_SOCKET, SO_PEERCRED, &peer, &peer_len) != 0 ||
      peer_len != sizeof(peer) || peer.pid <= 0) {
    return 1;
  }
  if (printf("%ld %ld %ld\n", (long)peer.pid, (long)peer.uid,
             (long)peer.gid) < 0 || fflush(stdout) != 0) {
    return 1;
  }
  return 0;
#else
  return 1;
#endif
}
