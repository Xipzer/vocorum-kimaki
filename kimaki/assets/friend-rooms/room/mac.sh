#!/bin/bash
# mac.sh <room> <tools or -> <door's port or -> <memory in MB> -- command...
# The room on a Mac: its own sandbox, everything forbidden but what stands here. The work is done in <room>/in/copy, a clone that costs
# nothing on a Mac's disk. No network but the way to the door, so no server inside either. mac-left.py ends what is left.
set -eu; KEEP=$1 TOOLS=$2 DOOR=$3 MB=$4; shift 5; IN=$KEEP/in; HERE=$(cd "$(dirname "$0")" && pwd -P)
DEV=$(xcode-select -p 2>/dev/null || echo /Library/Developer/CommandLineTools); XC=${DEV%/Contents/Developer}; SDK=$(xcrun --show-sdk-path 2>/dev/null || true)
KIT=$DEV/usr/bin; [ ! -d "$DEV/Toolchains/XcodeDefault.xctoolchain" ] || KIT=$DEV/Toolchains/XcodeDefault.xctoolchain/usr/bin:$KIT
up() { local p=$1; while [ "$p" != / ]; do p=$(dirname "$p"); printf '(literal "%s") ' "$p"; done; }
READ='(subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library/Developer") (subpath "/Library/Apple") (subpath "/private/etc/ssl") (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/")'
READ="$READ (subpath \"$XC\")"; for d in "$TOOLS" /opt/homebrew/Cellar /opt/homebrew/opt /opt/homebrew/etc/openssl@3 /opt/homebrew/etc/ca-certificates /usr/local/Cellar /usr/local/opt; do [ "$d" = - ] || [ ! -d "$d" ] || READ="$READ (subpath \"$(cd "$d" && pwd -P)\")"; done
# This computer's name stays hidden, and without it node's os (so npm and fetch too) and Python's platform stop. Both are told another one before
# they start. Beside what the job may write: a link it laid there would lead these lines anywhere.
SAY=$KEEP/say; mkdir -p "$SAY"; rel=$(sysctl -n kern.osrelease) ver=$(sysctl -n kern.version) arch=$(uname -m)
cat > "$SAY/node.cjs" <<J
try { const b = process.binding('os'); b.getOSInformation = () => ["Darwin", "$ver", "$rel", "$arch"]; b.getHostname = () => 'room' } catch {}
J
cat > "$SAY/sitecustomize.py" <<J
import os, posix
_told = os.uname_result(("Darwin", "room", "$rel", "$ver", "$arch"))
os.uname = posix.uname = lambda: _told
J
READ="$READ (subpath \"$SAY\")"
WAY=; NET=(LANG=C); [ "$DOOR" = - ] || { WAY="(allow network-outbound (remote tcp \"localhost:$DOOR\"))"; NET+=(HTTPS_PROXY=http://127.0.0.1:$DOOR https_proxy=http://127.0.0.1:$DOOR); }
P="(version 1)(deny default)(allow process-fork)(allow signal (target same-sandbox))(allow process-info* (target same-sandbox))
(allow file-read* file-map-executable process-exec $READ (subpath \"$IN\"))(allow file-write* (subpath \"$IN\") (literal \"/dev/null\"))(allow file-ioctl (literal \"/dev/null\"))
(allow file-read-metadata (literal \"/etc\") (literal \"/var\") (literal \"/tmp\") (literal \"/private/etc\") $(up "$IN") $(up "$XC") $([ "$TOOLS" = - ] || up "$(cd "$TOOLS" && pwd -P)"))
(deny process-exec (literal \"/usr/bin/sandbox-exec\"))(deny file-read* (subpath \"/usr/local/var\") (subpath \"/usr/local/etc\"))
(allow sysctl-read (sysctl-name-prefix \"hw.\") (sysctl-name-prefix \"kern.os\") (sysctl-name \"kern.version\") (sysctl-name \"kern.argmax\") (sysctl-name \"kern.ngroups\") (sysctl-name \"kern.maxfilesperproc\") (sysctl-name \"kern.usrstack64\") (sysctl-name \"kern.boottime\") (sysctl-name \"kern.secure_kernel\") (sysctl-name \"kern.iossupportversion\") (sysctl-name \"kern.willshutdown\") (sysctl-name \"vm.loadavg\") (sysctl-name \"sysctl.proc_cputype\") (sysctl-name-prefix \"machdep.cpu.\"))
(deny network*)$WAY"
cd "$IN/copy"; sandbox-exec -p "$P" env -i "${NET[@]}" HOME="$IN/home" TMPDIR="$IN/tmp" TZ=UTC GIT_CONFIG_NOSYSTEM=1 NODE_OPTIONS="--require=\"$SAY/node.cjs\"" PYTHONPATH="$SAY" SDKROOT="$SDK" DEVELOPER_DIR="$DEV" PATH="$([ "$TOOLS" = - ] || echo "$TOOLS/bin:")$KIT:/usr/bin:/bin" "$@" & JOB=$!
trap 'kill -9 $JOB 2>/dev/null' TERM INT HUP
python3 "$HERE/mac-left.py" "$IN" "$MB" $JOB >&2 & W=$!
set +e; wait $JOB; how=$?; kill -0 $JOB 2>/dev/null && wait $JOB; wait $W; exit $how
