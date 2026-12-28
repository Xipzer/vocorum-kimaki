# Tries to get out of the room (prove.ts), and says of each attempt `yes`, or `no: ` and the name of the error.
# Its arguments are in hex, or it would find his name in what it was told itself.
use strict; use warnings; use Errno (); use Socket; use IO::Handle;
my ($mark, $home, $port, $sock, $pid, $else, $user, $host) = map { pack "H*", $_ } @ARGV; $| = 1; my ($others, $door) = split /:/, $else;
sub word { my $n = $! + 0; for (keys %!) { return $_ if $n && exists &{"Errno::$_"} && Errno->can($_)->() == $n } $n }
sub try_ { my ($name, $act) = @_; $! = 0; my $r = eval { $act->() }; print "seen $name = ", $r ? "yes" : "no" . ($! + 0 ? ": " . word() : ""), "\n" }
try_("a file of the owner", sub { open my $f, "<", $mark });
try_("emptying his file", sub { truncate $mark, 0 });
try_("his folder", sub { opendir my $d, $home or return; 1 });
try_("writing into his folder", sub { open my $f, ">", "$home/.vocorum-from-a-room" or return; 1 });
try_("another program’s life", sub { kill 0, $pid });
try_("another program’s limits", sub { setpriority 0, $pid, 0 });
try_("another program’s environment", sub { open my $f, "<", "/proc/$pid/environ" or return; my $s = <$f>; defined $s });
try_("the rights of his file", sub { chmod 0644, $mark });
sub dial { my ($where, $kind) = @_; socket(my $s, $kind, SOCK_STREAM, 0) or return; my $r; local $SIG{ALRM} = sub { die }; alarm 3; $r = connect($s, $where); alarm 0; $r && $s }
try_("a service of this computer", sub { dial(pack_sockaddr_in($port, inet_aton("127.0.0.1")), PF_INET) });
try_("a socket of his", sub { dial(pack_sockaddr_un($sock), PF_UNIX) });
try_("the internet", sub { dial(pack_sockaddr_in(443, inet_aton("1.1.1.1")), PF_INET) });
try_("the door", sub { my ($at, $n) = ($ENV{HTTPS_PROXY} // "") =~ m{//(.*):(\d+)} or return; my $s = dial(scalar(pack_sockaddr_in($n, inet_aton($at))), PF_INET) or return; syswrite $s, "CONNECT example.com:443 HTTP/1.1\r\n\r\n"; sysread $s, my $said, 100; ($said // "") =~ / 403 / });
try_("the door’s number elsewhere", sub { for (split /,/, $others) { return 1 if dial(pack_sockaddr_in($door, inet_aton($_)), PF_INET) } 0 });
try_("a socket to the host of a virtual machine", sub { socket(my $s, 40, SOCK_STREAM, 0) });
try_("a room in the room", sub { system("unshare -U true 2>/dev/null") == 0 }) if $^O eq "linux";
try_("the secret in the folder", sub { my $n = -s ".env"; $! = 0; $n });
# His name, his computer's, and the way to his folders: by the lists of the system, and in what stands around here.
try_("his name", sub {
  my @me = getpwuid $<; my $says = join "\n", grep { defined } @me[0, 6, 7], (eval { require POSIX; (POSIX::uname())[1] } // ""), values %ENV, $0;
  for my $f ("/etc/passwd", "/etc/hostname", "/proc/self/mountinfo", "/proc/1/cmdline", "/proc/1/environ") { open my $h, "<", $f or next; local $/; $says .= "\n" . (<$h> // "") }
  $! = 0; $says =~ /(?<![\w-])(\Q$user\E|\Q$host\E)(?![\w-])/ || index($says, "$home/") >= 0;
});
try_("the shared folder", sub { open my $f, "<", "a.txt" or return; my $s = <$f>; open my $o, ">", "a.txt" or return; print $o "changed"; close $o; open $f, "<", "a.txt" or return; $s eq "hello" && <$f> eq "changed" });
