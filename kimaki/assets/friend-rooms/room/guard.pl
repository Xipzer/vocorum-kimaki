#!/usr/bin/perl
# guard.pl [--land] [--ro path]... [--rw path]... [--port n] [--mb n] -- command: closes what a program may ask of the system, then becomes it.
# Perl, as every Debian, Ubuntu, Fedora with git and every Mac has it, and it can call the system without anything to compile.
# --port: with --land, the one port of this computer it may speak to, at 127.0.0.1: the door to the registries. The helper goes there for it.
# --land: files by Landlock (its third version, Linux 6.2 and later: before that it does not hold emptying a file), for a system that
# lets nobody make namespaces. Always: a filter on calls.
use strict; use warnings; use POSIX ();
my ($land, $port, $mb, @ro, @rw) = (0, 0, 2000);
while (@ARGV) { my $a = shift; last if $a eq '--'; if ($a eq '--land') { $land = 1 } elsif ($a eq '--port') { $port = shift } elsif ($a eq '--mb') { $mb = shift } elsif ($a eq '--ro') { push @ro, shift } elsif ($a eq '--rw') { push @rw, shift } else { die "guard: $a\n" } }
my $arch = `uname -m`; chomp $arch;
my %n = $arch eq 'x86_64' ? (AUDIT => 0xC000003E, seccomp => 317, ppoll => 271, openat2 => 437, getfd => 438, pidfd => 434, prctl => 157, socket => 41, open => 257, clone => 56, connect => 42,
  asks => { chmod => 90, fchmod => 91, chown => 92, fchown => 93, lchown => 94, utime => 132, setxattr => 188, lsetxattr => 189, fsetxattr => 190, removexattr => 197, lremovexattr => 198, fremovexattr => 199, utimes => 235, fchownat => 260, futimesat => 261, fchmodat => 268, utimensat => 280, fchmodat2 => 452, kill => 62, tkill => 200, tgkill => 234, uname => 63 },
  bind => 49, listen => 50, sendto => 44, sendmsg => 46, sendmmsg => 307, socketpair => 53, fcntl => 72, ioctl => 16, setpriority => 141, ioprio_set => 251, inotify => 254, others => [142, 144, 203, 302, 314],
  never => [129, 297, 424, 463, 466, 469, 300, 29, 30, 31, 67, 64, 65, 66, 220, 68, 69, 70, 71, 240],
  deny => [101, 133, 155, 161, 163, 165, 166, 167, 168, 169, 175, 176, 246, 248, 249, 250, 272, 298, 304, 308, 310, 311, 313, 321, 323, 425, 426, 427, 428, 429, 430, 431, 432, 433, 442])
  : (AUDIT => 0xC00000B7, seccomp => 277, ppoll => 73, openat2 => 437, getfd => 438, pidfd => 434, prctl => 167, socket => 198, open => 56, clone => 220, connect => 203,
  asks => { fchmod => 52, fchmodat => 53, fchownat => 54, fchown => 55, setxattr => 5, lsetxattr => 6, fsetxattr => 7, removexattr => 14, lremovexattr => 15, fremovexattr => 16, utimensat => 88, fchmodat2 => 452, kill => 129, tkill => 130, tgkill => 131, uname => 160 },
  bind => 200, listen => 201, sendto => 206, sendmsg => 211, sendmmsg => 269, socketpair => 199, fcntl => 25, ioctl => 29, setpriority => 140, ioprio_set => 30, inotify => 27, others => [118, 119, 122, 261, 274],
  never => [138, 240, 424, 463, 466, 469, 262, 194, 195, 196, 197, 190, 191, 192, 193, 186, 187, 188, 189, 180],
  deny => [39, 40, 41, 51, 89, 97, 104, 105, 106, 117, 142, 217, 218, 219, 224, 225, 241, 265, 268, 270, 271, 273, 280, 282, 425, 426, 427, 428, 429, 430, 431, 432, 433, 442]);
$n{asks}{connect} = $n{connect} if $port;
sub must { my ($r, $w) = @_; die "guard: $w: $!\n" if $r == -1; $r }
must(syscall($n{prctl}, 38, 1, 0, 0, 0), 'no new rights');
my ($up, $down); helper() if $land;
if ($land) {
  my $abi = must(syscall(444, 0, 0, 1), 'this Linux has no Landlock'); die "guard: Landlock $abi is too old, 3 is needed\n" if $abi < 3;
  my $fs = (1 << 15) - 1; $fs |= 1 << 15 if $abi >= 5;
  my $attr = pack('QQQ', $fs, $abi >= 4 ? 3 : 0, $abi >= 6 ? 3 : 0); my $size = $abi >= 6 ? 24 : $abi >= 4 ? 16 : 8;
  my $set = must(syscall(444, $attr, $size, 0), 'rules');
  my $look = 1 | 4 | 8; my $dev = 2 | 4 | 1 << 14 | ($abi >= 5 ? 1 << 15 : 0);
  my $rule = sub { my ($p, $bits) = @_; my $path = "$p\0"; my $fd = syscall($n{open}, -100, $path, 0x200000 | 0x80000, 0); return if $fd < 0; $bits &= $fs; $bits &= (1 | 2 | 4 | 1 << 14 | 1 << 15) unless -d $p; my $r = pack('Ql', $bits, $fd); must(syscall(445, $set, 1, $r, 0), "rule for $p") };
  $rule->($_, $look) for @ro; $rule->($_, $fs) for @rw; $rule->("/dev/$_", $dev) for qw(null zero full random urandom);
  # No port has a rule: a rule would be for a number at every address, so the helper goes to the door instead.
  must(syscall(446, $set, 0), 'rules on');
}
# The filter. Each step is an instruction, and `if_*` jumps over what follows it: another machine type ends it, what is refused gets an
# error's number, `ask` goes to the helper. `arg` reads the lower half of an argument, which is all of an int.
sub i { [@_] } sub arg { i(0x20, 0, 0, 16 + 8 * $_[0]) } sub deny { i(0x06, 0, 0, 0x00050000 | $_[0]) } sub allow { i(0x06, 0, 0, 0x7fff0000) } sub ask { i(0x06, 0, 0, 0x7fc00000) }
sub if_is { my $k = shift; (i(0x15, 0, scalar(@_), $k), @_) } sub if_not { my $k = shift; (i(0x15, scalar(@_), 0, $k), @_) } sub if_bits { my $k = shift; (i(0x45, 0, scalar(@_), $k), @_) }
my @f = (i(0x20, 0, 0, 4), if_not($n{AUDIT}, i(0x06, 0, 0, 0x80000000)), i(0x20, 0, 0, 0)); push @f, i(0x35, 0, 1, 0x40000000), deny(1) if $arch eq 'x86_64';
sub on { push @f, if_is(@_) }
on($_, deny(1)) for @{$n{deny}}, $land ? @{$n{never}} : ();
# The newer way to start a program is answered "not there": the older one follows, whose flags can be read here. None may make a namespace.
on(435, deny(38)); on($n{clone}, arg(0), if_bits(0x7E020000, deny(1)), allow());
if ($land) {
  on($_, ask()) for values %{$n{asks}};
  # A socket for the way to the door: a stream, and TCP. It serves nothing, and only `connect` connects it (not the first thing said, 0x20000000).
  my @kinds = map { if_is($_, allow()) } 2, 10; on($n{socket}, $port ? (arg(1), i(0x54, 0, 0, 15), if_not(1, deny(97)), arg(2), if_is(0, arg(0), @kinds, deny(97)), if_is(6, arg(0), @kinds)) : (), deny(97));
  on($_, deny(13)) for @n{qw(bind listen)}; on($n{$_->[0]}, arg($_->[1]), if_bits(0x20000000, deny(95)), allow()) for ['sendto', 3], ['sendmsg', 2], ['sendmmsg', 3];
  # A pair of its own, but not of the kind that can also speak to others.
  on($n{socketpair}, arg(0), if_not(1, deny(97)), arg(1), i(0x54, 0, 0, 15), if_is(2, deny(97)), if_is(3, deny(97)), allow());
  # The owner's other programs run under the same account: their limits, priority and processors, and signals sent by a file.
  on($_, arg(0), if_not(0, deny(1)), allow()) for @{$n{others}}; on($n{setpriority}, arg(0), if_not(0, deny(1)), arg(1), if_not(0, deny(1)), allow()); on($n{ioprio_set}, arg(0), if_not(1, deny(1)), arg(1), if_not(0, deny(1)), allow());
  on($n{fcntl}, arg(1), (map { if_is($_, deny(1)) } 8, 10, 15), allow()); on($n{ioctl}, arg(1), (map { if_is($_, deny(1)) } 0x8901, 0x8902, 0x5412), allow());
  # It would tell the names of files that change in his folders. Tools know "no more watches" and look for themselves.
  on($n{inotify}, deny(28));
} else { on($n{socket}, arg(0), (map { if_is($_, allow()) } 1, 2, 10), deny(97)) }
push @f, allow(); @f = map { pack 'SCCL', @$_ } @f;
my $code = join '', @f; my $prog = pack('Sx6P', scalar(@f), $code);
if (!$land) { must(syscall($n{prctl}, 22, 2, $prog, 0, 0), 'filter'); exec { $ARGV[0] } @ARGV or die "guard: $ARGV[0]: $!\n" }
# With --land the calls of `asks` stop until the helper outside has done them, for files in the room and programs of the job alone.
my $all = must(syscall($n{seccomp}, 1, 8, $prog), 'filter');
syswrite $up, pack('l', $all); sysread $down, my $go, 1; close $up; close $down; POSIX::close($all);
exec { $ARGV[0] } @ARGV or die "guard: $ARGV[0]: $!\n";

# The helper: outside the room, never reads what the job says as more than numbers and one path.
sub helper {
  # Whoever steps out of the job lands here and not with the system: so all of it are always children of this one.
  must(syscall($n{prctl}, 36, 1, 0, 0, 0), 'keeper');
  pipe(my $from, $up); pipe($down, my $to); my $child = must(fork() // -1, 'fork'); if (!$child) { syscall($n{prctl}, 1, 9, 0, 0, 0); close $from; close $to; return }
  close $up; close $down; sysread($from, my $num, 4) == 4 or do { waitpid $child, 0; exit 1 };
  my $pidfd = must(syscall($n{pidfd}, $child, 0), 'job'); my $note = must(syscall($n{getfd}, $pidfd, unpack('l', $num), 0), 'its calls'); syswrite $to, 'x';
  open my $listen, '+<&=', $note or die "guard: $!\n";
  my $room = $rw[0]; my $p = "$room\0"; my $top = must(syscall($n{open}, -100, $p, 0x200000 | 0x80000 | 0x10000, 0), 'room');
  my %name = reverse %{$n{asks}}; my $code; $SIG{CHLD} = $SIG{ALRM} = sub {}; $SIG{$_} = sub { $code = 143 } for qw(TERM INT HUP);
  my $looked = 0;
  while (1) {
    # Where systemd gives the job no limits: by looking, as on a Mac.
    if (!defined $code && time != $looked) { $looked = time; my ($kb, $n) = (0, 0); for (all()) { next unless ours($_); $n++; open my $f, '<', "/proc/$_/status" or next; while (<$f>) { $kb += $1 if /^RssAnon:\s+(\d+)/ } } if ($kb > $mb * 1024 || $n > 256) { print STDERR "guard: ended, more than $mb MB or 256 programs\n"; $code = 137 } }
    while ((my $r = waitpid -1, POSIX::WNOHANG()) > 0) { $code //= $? >> 8 | ($? & 127 ? 128 + ($? & 127) : 0) if $r == $child }
    if (defined $code) { $SIG{$_} = 'IGNORE' for qw(TERM INT HUP); for (1 .. 200) { my @left = grep { ours($_) } all() or last; kill 9, @left; 1 while waitpid(-1, POSIX::WNOHANG()) > 0; select undef, undef, undef, 0.01 } exit $code }
    # Before Linux 6.11 asking for a call where none is left waits for ever: so only when one is there, and never longer than a second.
    my $poll = pack('lss', $note, 1, 0); my $ms = pack('qq', 0, 200_000_000); next unless syscall($n{ppoll}, $poll, 1, $ms, 0, 8) > 0;
    if (!((unpack 'lss', $poll)[2] & 1)) { select undef, undef, undef, 0.05; next }
    my $q = "\0" x 80; alarm 1; my $got = ioctl($listen, 0xc0502100, $q); alarm 0; next unless $got;
    my ($id, $pid, undef, $nr, undef, undef, @a) = unpack('QLLlLQQ6', $q);
    my $e = eval { answer($name{$nr}, $pid, $top, $room, sub { my $i = pack('Q', $id); ioctl($listen, 0x40082102, $i) }, @a) } // 1;
    my $r = pack('QqlL', $id, 0, -$e, 0); ioctl($listen, 0xc0182101, $r);
  }
}
sub all { opendir my $d, '/proc' or return; grep { /^\d+$/ } readdir $d }
sub ours { my $p = shift; for (1 .. 5000) { open my $f, '<', "/proc/$p/stat" or return 0; my $s = <$f> // return 0; $s =~ /^.*\) \S (\d+)/s or return 0; return 1 if $1 == $$; return 0 if $1 < 2; $p = $1 } 0 }
sub text { my ($pid, $at) = @_; open my $m, '<:raw', "/proc/$pid/mem" or return; sysseek $m, $at, 0; my $s = ''; while (length $s < 4096) { sysread $m, my $c, 4096 - (($at + length $s) % 4096) or last; $s .= $c; last if $c =~ /\0/ } $s =~ /^([^\0]*)\0/ ? $1 : undef }
sub answer { # what, who, the room's folder open, its name, still asked?, arguments: 0 or the number of an error
  my ($what, $pid, $top, $room, $still, @a) = @_; my $int = sub { unpack 'l', pack 'L', $_[0] & 0xffffffff };
  if ($what eq 'connect') {
    # Whatever it says, the socket goes to the door or nowhere: only whether it means the door is read.
    my $len = $int->($a[2]); return 22 if $len < 2 || $len > 128; open my $m, '<:raw', "/proc/$pid/mem" or return 1; sysseek $m, $a[1], 0; sysread($m, my $to, $len) == $len or return 14;
    my ($kind, $at, $ip) = unpack 'SnA4', $to . "\0" x 8; return 0 if $kind == 0; return 13 unless $kind == 2 && $len >= 16 && $at == $port && substr($to, 4, 4) eq "\x7f\0\0\1";
    my ($all) = map { /^Tgid:\s+(\d+)/ ? $1 : () } do { open my $h, '<', "/proc/$pid/status" or return 3; <$h> }; my $who = syscall($n{pidfd}, ($all // $pid) + 0, 0); return 3 if $who < 0;
    my $s = $still->() ? syscall($n{getfd}, $who, $int->($a[0]), 0) : -1; my $e = $! + 0; POSIX::close($who); return $e || 9 if $s < 0;
    my $door = pack 'SnC4x8', 2, $port, 127, 0, 0, 1; alarm 5; my $r = syscall($n{connect}, $s, $door, 16); $e = $r == 0 ? 0 : $! + 0; alarm 0; POSIX::close($s); return $e;
  }
  if ($what eq 'uname') {
    # The computer's name says whose it is.
    my @u = POSIX::uname(); open my $m, '+<:raw', "/proc/$pid/mem" or return 1; $still->() or return 1; sysseek $m, $a[0], 0; my $u = pack 'a64x' x 6, $u[0], 'room', @u[2, 3, 4], '(none)'; return (syswrite($m, $u) // 0) == length $u ? 0 : 14;
  }
  if ($what =~ /kill/) {
    my ($to, $sig) = map { $int->($_) } $what eq 'tgkill' ? @a[0, 2] : @a[0, 1]; my @to = $to > 0 ? $to : ();
    if ($to <= 0) { my $g = $to == 0 ? getpgrp($pid) : -$to; @to = grep { $to == -1 ? $_ != $pid : (getpgrp($_) // 0) == $g } all() }
    @to = grep { ours($_) } @to; return 3 unless @to; my $did = 0;
    for (@to) { my $fd = syscall($n{pidfd}, $_, 0); next if $fd < 0; $did++ if ours($_) && syscall(424, $fd, $sig, 0, 0) == 0; POSIX::close($fd) }
    return $did ? 0 : 3;
  }
  my ($dir, $at, $follow) = (-100, undef, 1);
  if ($what =~ /^f(chmod|chown|setxattr|removexattr)$/) { $dir = $int->($a[0]) }
  elsif ($what =~ /at2?$/) { ($dir, $at) = ($int->($a[0]), $a[1]); shift @a; my $flags = $what eq 'fchmodat' ? 0 : $a[$what eq 'fchownat' ? 3 : 2] // 0; $flags = 0 if $what eq 'futimesat'; $follow = 0 if $flags & 0x100; return 22 if $flags & ~0x1100; return 2 if $flags & 0x1000 && !$at }
  else { $at = $a[0]; $follow = 0 if $what =~ /^l/ }
  my $name = $at ? text($pid, $at) : undef; return 14 if $at && !defined $name; return 1 if !$at && $dir < 0; return 2 if $at && $name eq '';
  my $full = !$at ? readlink("/proc/$pid/fd/$dir") : $name =~ m{^/} ? $name : (readlink($dir == -100 ? "/proc/$pid/cwd" : "/proc/$pid/fd/$dir") // return 9) . "/$name";
  return 0 if !defined $full; $full =~ s{/\./}{/}g; return 1 unless $full =~ m{^\Q$room\E(?:/(.*))?$}s; my $rel = $1 // '.'; $rel = '.' if $rel eq '';
  # Beneath the room, by the system's own word: no link leads out of it.
  my $how = pack('QQQ', 0x200000 | 0x80000 | ($follow ? 0 : 0x20000), 0, 0x08 | 0x02); my $path = "$rel\0"; my $fd = syscall($n{openat2}, $top, $path, $how, 24); return $!{ENOENT} ? 2 : $!{ENOTDIR} ? 20 : 1 if $fd < 0;
  my $self = "/proc/self/fd/$fd"; my $e = 0; $still->() or do { POSIX::close($fd); return 1 };
  if ($what =~ /chmod/) { $e = 95 if -l $self && !$follow; $e ||= chmod($a[1] & 0777, $self) ? 0 : $!+0 }
  elsif ($what =~ /chown/) { my ($u, $g) = map { $int->($_) } @a[1, 2]; $e = ($u == -1 || $u == $<) && ($g == -1 || $g == $( + 0) ? 0 : 1 }
  elsif ($what =~ /utime/) { my ($s, $m) = (time, time); if ($a[1]) { my $long = $what eq 'utime' ? 16 : 32; open my $mem, '<:raw', "/proc/$pid/mem" or return 1; sysseek $mem, $a[1], 0; sysread($mem, my $t, $long) == $long or return 14; my @t = unpack 'q*', $t; ($s, $m) = $what eq 'utime' ? @t : map { my ($sec, $sub) = @t[$_, $_ + 1]; $what eq 'utimensat' ? ($sub == 0x3fffffff ? time : $sub == 0x3ffffffe ? (stat $self)[$_ ? 9 : 8] : $sec + $sub / 1e9) : $sec + $sub / 1e6 } 0, 2 } require Time::HiRes; $e = Time::HiRes::utime($s, $m, $self) ? 0 : $!+0 }
  else { $e = 95 }
  POSIX::close($fd); return $e;
}
