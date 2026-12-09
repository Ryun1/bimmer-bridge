#!/usr/bin/env bash
# Fails if anything that must not be public is in the tree: run before every commit and in CI.
#
#   dev/check-public-tree.sh                  every path in the index (what the next commit holds)
#   dev/check-public-tree.sh --history        every blob reachable from any ref, and every path any
#                                             commit ever held; each hit names the commit that added it
#   dev/check-public-tree.sh --show-allowed   also print the hits the allow list below passes over
#
# Exit 0 when nothing breaks a rule, 1 with one line per hit on stdout, 2 on a bad option.
# A hit never prints the value it found (a VIN, a user name), only where it is.
#
# The rules (plan 11, task 13):
#   bmw-file      a path ending .prg, .grp or .lib (as dev/check-no-bmw-files.sh), .dll, .exe or .ini,
#                 or a file name starting api32, in any case
#   vin           a VIN-shaped run anywhere in any file, text or binary: WB and 15 more characters of
#                 the VIN alphabet (no I, O or Q), at least one a digit, all upper or all lower case;
#                 or the same in hex-encoded bytes (upper-case VIN). As dev/scrub-fixtures.ts, it may
#                 touch other letters: a field's text can run into it
#   owner-path    /Users/<name> outside docs/history/, docs/superpowers/, docs/research/ and docs/native/,
#                 unless <name> is one the tests use (TEST_USERS below)
#   recording     a .json file under dev/ or mac-mcp/test/data/ with a key that names a VIN, chassis or
#                 serial number (as dev/scrub-fixtures.ts's isIdentifierField) or an identification
#                 result (an ID_* key, as an IDENT job returns, but ID_SG_ADR: the module's address)
#   local-config  config.local.json, token.txt, .env or *.token
#   local-doc     anything under docs/local/
set -euo pipefail

mode=tree
show_allowed=0
for arg in "$@"; do
  case "$arg" in
    --history) mode=history ;;
    --show-allowed) show_allowed=1 ;;
    *)
      echo "usage: dev/check-public-tree.sh [--history] [--show-allowed]" >&2
      exit 2
      ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"

# User names the tests use in example paths; any other /Users/<name> outside the history docs is a hit.
TEST_USERS="test test-home me o"

# Hits that are deliberate, or that a later task removes, each with its reason. One entry per line:
# rule<TAB>path<TAB>reason; a path ending in / covers everything under it. In the index check every
# entry must still match a hit (dev/test/check-public-tree.test.ts), so the task that removes a file
# removes its entry too.
# read, not $(cat <<...): bash 3.2 (macOS) misreads an apostrophe in a here-document inside $(...).
IFS= read -r -d '' allow_list <<'ALLOW' || true
# ALLOW-BEGIN
bmw-file	vm-agent/EdiabasAgent/Ediabas/Api32.cs	the VM agent's C# wrapper for api32.dll, source not a BMW file; plan 11 task 6 removes it
bmw-file	dev/coverage-vm/Api32Coverage.cs	corpus a through api32.dll, source not a BMW file; plan 11 task 5 removes dev/coverage-vm/
vin	dev/test/scrub.test.ts	the scrubber's synthetic VIN, not a car's; plan 11 task 5 removes the test
vin	docs/superpowers/plans/2026-12-05-publish.md	names the scrubber's synthetic VIN, not a car's
recording	dev/fixtures/battery/20261123T195041136Z-0024-POST-ediabas_job-D_MOTOR-IDENT.json	the owner's DME IDENT (part numbers, dates; no VIN), recorded through the VM and scrubbed (fixtures-clean.test.ts); public since 2026-11-23; plan 11 task 5 removes dev/fixtures/; pending the owner's ruling
recording	dev/fixtures/battery/20261123T195756313Z-0029-POST-ediabas_job-E60-IDENT_FUNKTIONAL.json	the owner's functional IDENT (part numbers, dates; SERIENNUMMER scrubbed), recorded through the VM (fixtures-clean.test.ts); public since 2026-11-23; plan 11 task 5 removes dev/fixtures/; pending the owner's ruling
# ALLOW-END
ALLOW

MODE="$mode" SHOW_ALLOWED="$show_allowed" TEST_USERS="$TEST_USERS" ALLOW_LIST="$allow_list" exec perl -e '
use strict;
use warnings;
use File::Temp qw(tempfile);

my $mode = $ENV{MODE};
my $show_allowed = $ENV{SHOW_ALLOWED};
my %test_user = map { $_ => 1 } split /\s+/, $ENV{TEST_USERS};
my @allow;
for my $line (split /\n/, $ENV{ALLOW_LIST}) {
  next if $line =~ /^\s*(#|$)/;
  my ($rule, $path, $reason) = split /\t/, $line, 3;
  die "check-public-tree: bad allow-list line: $line\n" unless defined $reason && $reason ne "";
  push @allow, [$rule, $path, $reason];
}

sub git_lines {
  my ($cmd) = @_;
  open(my $fh, "-|", "sh", "-c", $cmd) or die "check-public-tree: $cmd: $!\n";
  local $/ = "\n";
  my @out = map { chomp; $_ } <$fh>;
  close($fh) or die "check-public-tree: $cmd failed\n";
  return @out;
}

# Hits, in the order found, without repeats. Each: rule, path, location suffix, what, commit key.
my (@hits, %seen);
sub hit {
  my ($rule, $path, $loc, $what, $where) = @_;
  my $key = join("\0", $rule, $path, $loc, $what, $where // "");
  return if $seen{$key}++;
  push @hits, [$rule, $path, $loc, $what, $where];
}

# --- which paths and which blobs -------------------------------------------------------------
my (@paths, @blobs);    # blobs: [oid, path]
if ($mode eq "tree") {
  local $/ = "\0";
  open(my $fh, "-|", "git", "ls-files", "--stage", "-z") or die "check-public-tree: git ls-files: $!\n";
  while (my $rec = <$fh>) {
    chomp $rec;
    my ($meta, $path) = split /\t/, $rec, 2;
    my ($fmode, $oid) = split / /, $meta;
    next if $fmode eq "160000";    # a submodule: one gitlink, not its contents
    push @paths, $path;
    push @blobs, [$oid, $path];
  }
  close($fh) or die "check-public-tree: git ls-files failed\n";
} else {
  my %p = map { $_ => 1 } grep { $_ ne "" } git_lines("git log --all --format= --name-only --no-renames");
  @paths = sort keys %p;
  for (git_lines(q{git rev-list --objects --all | git cat-file --batch-check="%(objecttype) %(objectname) %(rest)"})) {
    my ($type, $oid, $path) = split / /, $_, 3;
    push @blobs, [$oid, $path] if $type eq "blob" && defined $path && $path ne "";
  }
}

# --- rules on names ---------------------------------------------------------------------------
for my $path (@paths) {
  my ($base) = $path =~ m{([^/]*)$};
  if ($base =~ /\.(prg|grp|lib|dll|exe|ini)$/i || $base =~ /^api32/i) {
    hit("bmw-file", $path, "", "is a BMW or Windows file by its name");
  }
  if ($base eq "config.local.json" || $base eq "token.txt" || $base eq ".env" || $base =~ /\.token$/) {
    hit("local-config", $path, "", "is a local settings or token file");
  }
  hit("local-doc", $path, "", "is under docs/local/, which stays on the owner\x27s machine") if $path =~ m{^docs/local/};
}

# --- rules on contents ------------------------------------------------------------------------
my $VIN_CH = qr/[A-HJ-NPR-Z0-9]/i;
my $HEX_CH = qr/(?:3[0-9]|4[1-8A-Ea-e]|5[02-9Aa])/;    # the VIN alphabet as hex bytes
my $ID_SUBSTRINGS = qr/FAHRGESTELL|CHASSIS|FAHRZEUGIDENT|SERIENNUMMER|SERIENNR|SERNR|SERIAL|FGNR/;

sub identifier_key {
  my ($key) = @_;
  (my $split = $key) =~ s/([a-z0-9])([A-Z])/$1_$2/g;
  my @tokens = map { uc } grep { $_ ne "" } split /[^A-Za-z0-9]+/, $split;
  return 0 unless @tokens;
  return 1 if grep { /^VIN\d*$/ } @tokens;
  return 1 if @tokens == 1 && $tokens[0] eq "FG";
  return 1 if join("", @tokens) =~ $ID_SUBSTRINGS;
  # An identification result (IDENT): ID_BMW_NR, ID_HW_NR, ID_DATUM and the rest. ID_SG_ADR alone is
  # the address of the module that answered, which a fault read also returns.
  return 1 if $key =~ /^ID_[A-Z0-9_]+$/ && $key ne "ID_SG_ADR";
  return 0;
}

sub scan {
  my ($oid, $path, $data) = @_;
  my $owner_exempt = $path =~ m{^docs/(history|superpowers|research|native)/};
  my $recording = $path =~ m{^(dev|mac-mcp/test/data)/} && $path =~ /\.json$/i;
  my $n = 0;
  for my $line (split /\n/, $data, -1) {
    $n++;
    my $vin = 0;
    while ($line =~ /(WB(?:$VIN_CH){15})/gi) {
      my $m = $1;
      $vin = 1 if $m =~ /\d/ && ($m eq uc $m || $m eq lc $m);
    }
    while (!$vin && $line =~ /(57\s?42(?:\s?$HEX_CH){15})/g) {
      (my $hex = $1) =~ s/\s//g;
      $vin = 1 if pack("H*", $hex) =~ /\d/;
    }
    hit("vin", $path, ":$n", "holds a VIN-shaped run", $oid) if $vin;
    if (!$owner_exempt) {
      while ($line =~ m{/Users/([A-Za-z0-9._-]+)}g) {
        next if $test_user{$1};
        hit("owner-path", $path, ":$n", "names a user\x27s folder under /Users/", $oid);
        last;
      }
    }
  }
  if ($recording) {
    # Every JSON string in turn (unrolled, so a long one costs no recursion); a key is one followed by a colon.
    while ($data =~ /"([^"\\]*(?:\\.[^"\\]*)*)"(\s*:)?/g) {
      next unless defined $2;
      my $key = $1;
      next unless identifier_key($key);
      hit("recording", $path, "", "holds an identification field ($key)", $oid);
      last;
    }
  }
}

if (@blobs) {
  my ($in, $list) = tempfile(UNLINK => 1);
  print $in "$_->[0] $_->[1]\n" for @blobs;
  close $in;
  open(my $cat, "-|", "sh", "-c", q{git cat-file --batch="%(objectname) %(objecttype) %(objectsize) %(rest)" < "$0"}, $list)
    or die "check-public-tree: git cat-file: $!\n";
  binmode $cat;
  local $/ = "\n";
  while (my $header = <$cat>) {
    chomp $header;
    my ($oid, $type, $size, $path) = split / /, $header, 4;
    die "check-public-tree: git cat-file: $header\n" unless defined $path && $type eq "blob";
    my $data = "";
    my $got = $size ? read($cat, $data, $size) : 0;
    die "check-public-tree: short read of $oid\n" unless $got == $size;
    read($cat, my $nl, 1);
    scan($oid, $path, $data);
  }
  close($cat) or die "check-public-tree: git cat-file failed\n";
}

# --- report -----------------------------------------------------------------------------------
sub allowed {
  my ($rule, $path) = @_;
  for my $a (@allow) {
    next unless $a->[0] eq $rule;
    return $a->[2] if $path eq $a->[1] || ($a->[1] =~ m{/$} && index($path, $a->[1]) == 0);
  }
  return undef;
}

my %commit_of;
sub commit_of {
  my ($rule, $path, $oid) = @_;
  my $cmd = defined $oid
    ? "git log --all --format=%h --find-object=$oid"
    : "git log --all --format=%h --diff-filter=A -- " . quotemeta_sh($path);
  $commit_of{$cmd} //= (git_lines($cmd))[-1] // "unknown";
  return $commit_of{$cmd};
}
sub quotemeta_sh { my ($s) = @_; $s =~ s/\x27/\x27\\\x27\x27/g; return "\x27$s\x27"; }

my $failed = 0;
for my $h (@hits) {
  my ($rule, $path, $loc, $what, $oid) = @$h;
  my $line = "$rule: $path$loc $what";
  $line .= " (commit " . commit_of($rule, $path, $oid) . ")" if $mode eq "history";
  my $reason = allowed($rule, $path);
  if (defined $reason) {
    print "allowed: $line (allowed: $reason)\n" if $show_allowed;
  } else {
    print "$line\n";
    $failed = 1;
  }
}
exit $failed;
'
