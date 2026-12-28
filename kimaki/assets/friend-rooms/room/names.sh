#!/bin/bash
# names.sh <room> <shared folder> <its name> <tools or -> <door's socket or -> -- command...
# A room from Linux's own namespaces, without admin rights: the system's programs and one folder of tools (read only), and the shared
# folder at /shared/<its name>, with what is changed kept apart in <room>/up. Nothing else is there, and no path of the owner's is said.
# The limits stand around it (room.ts).
set -eu; KEEP=$1 SHARE=$2 NAME=$3 TOOLS=$4 DOOR=$5; shift 6
exec env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin unshare --user --map-root-user --mount --pid --fork --kill-child --net --ipc --uts --cgroup --propagation private /bin/bash -c '
set -eu; R=$1/root KEEP=$1 SHARE=$2 IN=shared/$3 TOOLS=$4 GUARD=$5 DOOR=$6; shift 6; hostname room
mount -t tmpfs -o size=1g,mode=755,nosuid,nodev none "$R"; cd "$R"; mkdir -p usr etc dev proc tmp guest old low tools "$IN" .vocorum
mount --rbind /usr usr; mount -o remount,bind,ro,nosuid,nodev usr
for d in bin sbin lib lib64; do [ -L /$d ] && cp -P /$d . || { [ ! -d /$d ] || { mkdir $d; mount --bind /$d $d; mount -o remount,bind,ro,nosuid,nodev $d; }; }; done
for f in ld.so.cache alternatives ssl/certs; do [ ! -e /etc/$f ] || { mkdir -p etc/$(dirname $f); cp -rP /etc/$f etc/$f 2>/dev/null || true; }; done
echo "guest:x:0:0::/guest:/bin/bash" > etc/passwd; echo "guest:x:0:" > etc/group; echo "127.0.0.1 localhost room" > etc/hosts
for d in null zero full random urandom; do : > dev/$d; mount --bind /dev/$d dev/$d; done; ln -s /proc/self/fd dev/fd; mkdir dev/shm
mount --bind "$KEEP/in/home" guest; mount --bind "$KEEP/in/tmp" tmp; mount -o remount,bind,nosuid,nodev guest; mount -o remount,bind,nosuid,nodev tmp
if [ "$TOOLS" != - ]; then mount --bind "$TOOLS" tools; mount -o remount,bind,ro,nosuid,nodev tools; fi
# By a name of our own, as the system shows everybody what a layer lies over.
mount --bind "$SHARE" low; mount -t overlay -o "lowerdir=low,upperdir=$KEEP/up,workdir=$KEEP/work,userxattr,nosuid,nodev" none "$IN"; umount low; rmdir low
mount -t proc -o nosuid,nodev,noexec proc proc; echo 0 > proc/sys/user/max_user_namespaces
for p in sys sysrq-trigger irq bus; do [ ! -e proc/$p ] || { mount --bind proc/$p proc/$p; mount -o remount,bind,ro,nosuid,nodev,noexec proc/$p; }; done
ip link set lo up 2>/dev/null || true
cp "$GUARD" .vocorum/guard; if [ "$DOOR" != - ]; then : > .vocorum/door; mount --bind "$DOOR" .vocorum/door; fi
pivot_root . old; cd /; umount -l /old; rmdir old; mount -o remount,bind,ro,nosuid,nodev /
export HOME=/guest TZ=UTC PATH="$([ "$TOOLS" = - ] || echo "/tools/bin:")/usr/bin:/bin" LANG=C.UTF-8 GIT_CONFIG_NOSYSTEM=1
cd "/$IN"; if [ "$DOOR" != - ]; then
  export HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9
  node -e "require(\"net\").createServer((c)=>{const o=require(\"net\").connect(\"/.vocorum/door\");c.pipe(o).pipe(c);c.on(\"error\",()=>{});o.on(\"error\",()=>{})}).listen(9,\"127.0.0.1\",()=>require(\"fs\").closeSync(3))" 3> >(cat > /dev/null) > /dev/null 2>&1 &
  for _ in $(seq 200); do (: < /dev/tcp/127.0.0.1/9) 2>/dev/null && break; sleep 0.05; done
fi
exec setpriv --no-new-privs --inh-caps=-all --bounding-set=-all perl /.vocorum/guard -- "$@"' room "$KEEP" "$SHARE" "$NAME" "$TOOLS" "$(dirname "$(readlink -f "$0")")/guard.pl" "$DOOR" "$@"
