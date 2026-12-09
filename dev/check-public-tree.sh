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
#   vin           a VIN-shaped run anywhere in any file, text or binary, and inside a gzip file: WB and
#                 15 more characters of the VIN alphabet (no I, O or Q), at least one a digit, all upper
#                 or all lower case (mixed case is base64, as in package-lock.json's hashes), tried at
#                 every start; or the same in hex-encoded bytes, with or without spaces, commas, dashes
#                 or 0x. As dev/scrub-fixtures.ts, it may touch other letters: a field's text can run into it
#   owner-path    /Users/<name>, /home/<name> or C:\Users\<name> (one or two backslashes) outside
#                 docs/history/, docs/superpowers/, docs/research/ and docs/native/, unless <name> is
#                 one the tests use (TEST_USERS below)
#   recording     a .json, .jsonl or .ndjson file under dev/ or mac-mcp/test/data/ with a key that names
#                 a VIN, chassis or serial number (as dev/scrub-fixtures.ts's isIdentifierField) or an
#                 identification result (an ID_* key, as an IDENT job returns, but ID_SG_ADR: the
#                 module's address); the hit names only the key's first part
#   local-config  config.local.json, token.txt, .env, .env.<anything> or *.token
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
TEST_USERS="test test-home me o t suite synthuser user"

# Hits that are deliberate, or that a later task removes, each with its reason. One entry per line:
# rule<TAB>path<TAB>reason, where a path ending in / covers everything under it; or, for the vin rule,
# rule<TAB>value:<VIN><TAB>reason, which passes that one value in any file and nothing else on its line.
# In the index check every entry must still match a hit (dev/test/check-public-tree.test.ts), so the task that removes a file
# removes its entry too.
# read, not $(cat <<...): bash 3.2 (macOS) misreads an apostrophe in a here-document inside $(...).
IFS= read -r -d '' allow_list <<'ALLOW' || true
# ALLOW-BEGIN
bmw-file	vm-agent/EdiabasAgent/Ediabas/Api32.cs	the VM agent's C# wrapper for api32.dll, source not a BMW file; plan 11 task 6 removes it
bmw-file	dev/coverage-vm/Api32Coverage.cs	corpus a through api32.dll, source not a BMW file; plan 11 task 5 removes dev/coverage-vm/
vin	value:WBASYNTH0TEST1234	the scrubber's synthetic VIN, not a car's (dev/test/scrub.test.ts, which plan 11 task 5 removes; the publish plan; this list)
recording	dev/fixtures/battery/20261123T195041136Z-0024-POST-ediabas_job-D_MOTOR-IDENT.json	the owner's DME IDENT (part numbers, dates; no VIN), recorded through the VM and scrubbed (fixtures-clean.test.ts); public since 2026-11-23; plan 11 task 5 removes dev/fixtures/; pending the owner's ruling
recording	dev/fixtures/battery/20261123T195756313Z-0029-POST-ediabas_job-E60-IDENT_FUNKTIONAL.json	the owner's functional IDENT (part numbers, dates; SERIENNUMMER scrubbed), recorded through the VM (fixtures-clean.test.ts); public since 2026-11-23; plan 11 task 5 removes dev/fixtures/; pending the owner's ruling
# ALLOW-END
ALLOW

MODE="$mode" SHOW_ALLOWED="$show_allowed" TEST_USERS="$TEST_USERS" ALLOW_LIST="$allow_list" exec perl -e '
use strict;
use warnings;
use File::Temp qw(tempfile);
use IO::Uncompress::Gunzip qw(gunzip);

my $mode = $ENV{MODE};
my $show_allowed = $ENV{SHOW_ALLOWED};
my %test_user = map { $_ => 1 } split /\s+/, $ENV{TEST_USERS};
my (@allow, %allow_value);
for my $line (split /\n/, $ENV{ALLOW_LIST}) {
  next if $line =~ /^\s*(#|$)/;
  my ($rule, $path, $reason) = split /\t/, $line, 3;
  die "check-public-tree: bad allow-list line: $line\n" unless defined $reason && $reason ne "";
  if ($path =~ /^value:(.+)$/) {
    $allow_value{$rule}{uc $1} = $reason;
  } else {
    push @allow, [$rule, $path, $reason];
  }
}

# Runs git (no shell) and returns its output split on $sep, each record without it.
sub git_out {
  my ($sep, @args) = @_;
  open(my $fh, "-|", "git", @args) or die "check-public-tree: git @args: $!\n";
  binmode $fh;
  local $/ = $sep;
  my @out = map { chomp; $_ } <$fh>;
  close($fh) or die "check-public-tree: git @args failed\n";
  return @out;
}

# Runs git with a file on its stdin and returns the reading end of its stdout.
sub git_from_file {
  my ($file, @args) = @_;
  open(my $saved, "<&", \*STDIN) or die "check-public-tree: stdin: $!\n";
  open(STDIN, "<", $file) or die "check-public-tree: $file: $!\n";
  open(my $fh, "-|", "git", @args) or die "check-public-tree: git @args: $!\n";
  open(STDIN, "<&", $saved) or die "check-public-tree: stdin: $!\n";
  binmode $fh;
  return $fh;
}

sub oid_file {
  my ($in, $list) = tempfile(UNLINK => 1);
  print $in "$_\n" for @_;
  close $in;
  return $list;
}

# Hits, in the order found, without repeats. Each: rule, path, location suffix, what, blob, and the
# reason when a value on the allow list is all that was found.
my (@hits, %seen);
sub hit {
  my ($rule, $path, $loc, $what, $oid, $reason) = @_;
  my $key = join("\0", $rule, $path, $loc, $what, $oid // "");
  return if $seen{$key}++;
  push @hits, [$rule, $path, $loc, $what, $oid, $reason];
}

# --- which paths and which blobs -------------------------------------------------------------
my (@paths, @blobs);    # blobs: [oid, path]
if ($mode eq "tree") {
  for my $rec (git_out("\0", "ls-files", "--stage", "-z")) {
    my ($meta, $path) = split /\t/, $rec, 2;
    my ($fmode, $oid) = split / /, $meta;
    next if $fmode eq "160000";    # a submodule: one gitlink, not its contents
    push @paths, $path;
    push @blobs, [$oid, $path];
  }
} else {
  my %p = map { $_ => 1 } grep { $_ ne "" } git_out("\0", "log", "--all", "--format=", "--name-only", "--no-renames", "-z");
  @paths = sort keys %p;
  # rev-list names each object once, by one of its paths (cut at a newline): a label, not a lookup key.
  my @objects = map { [split / /, $_, 2] } git_out("\n", "rev-list", "--objects", "--all");
  my $types = git_from_file(oid_file(map { $_->[0] } @objects), "cat-file", "--batch-check");
  local $/ = "\n";
  for my $o (@objects) {
    my $line = <$types>;
    die "check-public-tree: git cat-file --batch-check ended early\n" unless defined $line;
    my (undef, $type) = split / /, $line;
    push @blobs, [$o->[0], $o->[1]] if $type eq "blob" && defined $o->[1] && $o->[1] ne "";
  }
  close($types) or die "check-public-tree: git cat-file --batch-check failed\n";
}

# --- rules on names ---------------------------------------------------------------------------
for my $path (@paths) {
  my ($base) = $path =~ m{([^/]*)$};
  if ($base =~ /\.(prg|grp|lib|dll|exe|ini)$/i || $base =~ /^api32/i) {
    hit("bmw-file", $path, "", "is a BMW or Windows file by its name");
  }
  if ($base eq "config.local.json" || $base eq "token.txt" || $base =~ /^\.env(\..+)?$/ || $base =~ /\.token$/) {
    hit("local-config", $path, "", "is a local settings or token file");
  }
  hit("local-doc", $path, "", "is under docs/local/, which stays on the owner\x27s machine") if $path =~ m{^docs/local/};
}

# --- rules on contents ------------------------------------------------------------------------
my $VIN_CH = qr/[A-HJ-NPR-Z0-9]/i;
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

# The VINs in a string, upper-cased: every start position, so a rejected window hides nothing.
sub vins_in {
  my ($s) = @_;
  my @v;
  return @v unless $s =~ /WB/i;    # a cheap test first: the lookahead below tries every position
  while ($s =~ /(?=(WB(?:$VIN_CH){15}))/gi) {
    my $m = $1;
    push @v, uc $m if $m =~ /\d/ && ($m eq uc $m || $m eq lc $m);
  }
  return @v;
}

# The VINs in hex-encoded bytes: runs of hex digits, maybe split by spaces, commas or dashes or
# written 0x.., read from both an even and an odd start.
sub hex_vins_in {
  my ($line) = @_;
  my @v;
  return @v unless $line =~ /57[\s,-]*(?:0[xX])?42/;    # "WB" in hex, in every form read below
  while ($line =~ /((?:0[xX])?[0-9A-Fa-f]+(?:(?:[\s,-]+(?:0[xX])?|0[xX])[0-9A-Fa-f]+)*)/g) {
    (my $hex = $1) =~ s/0[xX]//g;
    $hex =~ s/[^0-9A-Fa-f]//g;
    next if length($hex) < 34;
    for my $off (0, 1) {
      my $h = substr($hex, $off);
      $h = substr($h, 0, length($h) - length($h) % 2);
      push @v, vins_in(pack("H*", $h));
    }
  }
  return @v;
}

sub scan {
  my ($oid, $path, $data, $inner) = @_;
  if (!$inner && substr($data, 0, 2) eq "\x1f\x8b") {
    my $out;
    return scan($oid, $path, $out, " (in its gzip content)") if gunzip(\$data => \$out, MultiStream => 1);
  }
  $inner //= "";
  my $owner_exempt = $path =~ m{^docs/(history|superpowers|research|native)/};
  my $recording = $path =~ m{^(dev|mac-mcp/test/data)/} && $path =~ /\.(json|jsonl|ndjson)$/i;
  my $n = 0;
  for my $line (split /\n/, $data, -1) {
    $n++;
    my %found = map { $_ => 1 } vins_in($line), hex_vins_in($line);
    if (%found) {
      my @other = grep { !exists $allow_value{vin}{$_} } sort keys %found;
      my $reason = @other ? undef : join("; ", map { $allow_value{vin}{$_} } sort keys %found);
      hit("vin", $path, ":$n", "holds a VIN-shaped run$inner", $oid, $reason);
    }
    # index() first: the pattern starts with a character class, which perl cannot search for quickly.
    if (!$owner_exempt && (index($line, "Users") >= 0 || index($line, "/home/") >= 0)) {
      while ($line =~ m{(?:/Users/|/home/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9][A-Za-z0-9._-]*)}g) {
        next if $test_user{$1};
        hit("owner-path", $path, ":$n", "names a user\x27s home folder$inner", $oid);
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
      # Only the first part of the key, so a key that is itself a value is never printed whole.
      my ($first) = $key =~ /^([A-Za-z0-9]{1,8}_)/;
      hit("recording", $path, "", "holds an identification field" . (defined $first ? " (a key starting $first)" : "") . $inner, $oid);
      last;
    }
  }
}

if (@blobs) {
  my $cat = git_from_file(oid_file(map { $_->[0] } @blobs), "cat-file", "--batch");
  local $/ = "\n";
  for my $b (@blobs) {
    my $header = <$cat>;
    die "check-public-tree: git cat-file --batch ended early\n" unless defined $header;
    chomp $header;
    my ($oid, $type, $size) = split / /, $header;
    die "check-public-tree: git cat-file: $header\n" unless defined $size && $oid eq $b->[0];
    my $data = "";
    my $got = $size ? read($cat, $data, $size) : 0;
    die "check-public-tree: short read of $oid\n" unless $got == $size;
    read($cat, my $nl, 1);
    scan($oid, $b->[1], $data) if $type eq "blob";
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
  my ($path, $oid) = @_;
  my @args = defined $oid
    ? ("log", "--all", "--format=%h", "--find-object=$oid")
    : ("--literal-pathspecs", "log", "--all", "--format=%h", "--diff-filter=A", "--", $path);
  my $key = join("\0", @args);
  $commit_of{$key} //= (git_out("\n", @args))[-1] // "unknown";
  return $commit_of{$key};
}

# A path as one printable line: a newline or other control byte is written as an escape.
sub shown {
  my ($p) = @_;
  my %esc = ("\n" => "\\n", "\t" => "\\t", "\r" => "\\r");
  $p =~ s{([\x00-\x1f\x7f])}{$esc{$1} // sprintf("\\x%02x", ord $1)}ge;
  return $p;
}

my $failed = 0;
for my $h (@hits) {
  my ($rule, $path, $loc, $what, $oid, $reason) = @$h;
  my $line = "$rule: " . shown($path) . "$loc $what";
  $line .= " (commit " . commit_of($path, $oid) . ")" if $mode eq "history";
  $reason //= allowed($rule, $path);
  if (defined $reason) {
    print "allowed: $line (allowed: $reason)\n" if $show_allowed;
  } else {
    print "$line\n";
    $failed = 1;
  }
}
exit $failed;
'
