#!/bin/bash
# land.sh <room> <tools or -> <door's port or -> <memory in MB> -- command...
# The room where Linux lets nobody make namespaces (Ubuntu since 24.04): files by Landlock, the rest by a filter on calls and a helper
# (guard.pl). The work is done in <room>/in/copy. No sockets but the way to the door, so no server inside either.
set -eu; KEEP=$1 TOOLS=$2 DOOR=$3 MB=$4; shift 5; HERE=$(dirname "$(readlink -f "$0")")
# Not passwd: it has people's full names.
RO=(); for d in /usr /bin /sbin /lib /lib64 /etc/ld.so.cache /etc/alternatives /etc/ssl/certs /etc/ssl/openssl.cnf /etc/nsswitch.conf /etc/debian_version /etc/os-release; do [ ! -e $d ] || RO+=(--ro $d); done; [ "$TOOLS" = - ] || RO+=(--ro "$TOOLS")
WAY=(); NET=(); [ "$DOOR" = - ] || { WAY=(--port "$DOOR"); NET=(HTTPS_PROXY=http://127.0.0.1:$DOOR https_proxy=http://127.0.0.1:$DOOR); }
cd "$KEEP/in/copy"; exec env -i "${NET[@]}" HOME="$KEEP/in/home" TMPDIR="$KEEP/in/tmp" TZ=UTC LANG=C.UTF-8 GIT_CONFIG_NOSYSTEM=1 PATH="$([ "$TOOLS" = - ] || echo "$TOOLS/bin:")/usr/bin:/bin" perl "$HERE/guard.pl" --land --mb "$MB" "${WAY[@]}" "${RO[@]}" --rw "$KEEP/in" -- "$@"
