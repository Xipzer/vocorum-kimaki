# mac-left.py <room folder> <memory in MB> <pid of the job>: ends the job when it takes too much, and at its end whatever it left behind.
# Who belongs to a room is asked of the system, by pid: it may read the room and not the owner's home. No name or parent is trusted.
import ctypes, os, signal, subprocess, sys, time
lib = ctypes.CDLL('/usr/lib/system/libsystem_sandbox.dylib'); lib.sandbox_check.restype = ctypes.c_int; lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
room, most, job, home = os.path.realpath(sys.argv[1]).encode(), int(sys.argv[2]), int(sys.argv[3]), os.path.expanduser('~').encode()
def may(pid, path): return lib.sandbox_check(pid, b'file-read-data', 1, ctypes.c_char_p(path)) == 0
def inside():
    out = []
    for line in subprocess.run(['/bin/ps', '-axo', 'pid=,uid=,rss='], capture_output=True, text=True).stdout.splitlines():
        pid, uid, rss = map(int, line.split())
        if uid == os.getuid() and pid != os.getpid() and may(pid, room + b'/home') and not may(pid, home): out.append((pid, rss))
    return out
def end(why):
    for _ in range(20):
        left = inside()
        if not left: break
        for pid, _r in left:
            try: os.kill(pid, signal.SIGKILL)
            except OSError: pass
        time.sleep(0.05)
    if why: print(why, file=sys.stderr)
while True:
    time.sleep(0.3)
    try: os.kill(job, 0)
    except OSError: end(''); break
    all_ = inside()
    if sum(r for _, r in all_) > most * 1024 or len(all_) > 256: end('ended: too much memory, or too many programs'); break
