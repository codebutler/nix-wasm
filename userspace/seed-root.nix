# seed-root.nix — deterministic directory tree shared by the legacy squashfs
# installer and the preseeded writable state-disk baseline.
{ pkgs, toplevel, channel ? null }:
let
  closure = pkgs.closureInfo {
    rootPaths = [ toplevel ] ++ pkgs.lib.optional (channel != null) channel;
  };
  processModel = toplevel.processModel or (throw
    "userspace/seed-root.nix: toplevel is missing passthru.processModel");
  processModelValid = builtins.elem processModel [ "nommu-spawn" "mmu-fork" ] || throw
    "userspace/seed-root.nix: unknown process model `${processModel}`";
in
assert processModelValid;
pkgs.runCommand "wasm-seed-root"
  {
    passthru = {
      inherit processModel;
      systemPath = toString toplevel;
    };
  }
  ''
    mkdir -p $out/nix/store $out/nix/var/nix/profiles
    while read -r p; do
      cp -a "$p" $out/nix/store/
    done < ${closure}/store-paths

    # The copy must be the closure, byte for byte in size. A release build on
    # the Rosetta host once shipped gcalctool cut to exactly 32 MiB and
    # galculator to 28 MiB (exec then failed with SIGILL, exit 132) while the
    # store paths themselves were whole. Compare every entry's type, regular
    # file size, and link target with its source and fail rather than seed a
    # broken system. Normalize %s to 0 for non-regular entries (such as
    # directories, whose ext4 allocation size varies with entry history).
    manifest() {
      find "$1" \( -type f -printf '%y %s %l %P\n' \) -o -printf '%y 0 %l %P\n' | sort
    }
    while read -r p; do
      d=$out/nix/store/$(basename "$p")
      if ! diff <(manifest "$p") <(manifest "$d") >/dev/null; then
        echo "ERROR: seed copy of $p differs from the store path:" >&2
        diff <(manifest "$p") <(manifest "$d") | head -20 >&2
        exit 1
      fi
    done < ${closure}/store-paths

    ln -s ${toplevel} $out/nix/var/nix/profiles/system-1-link
    ln -s system-1-link $out/nix/var/nix/profiles/system
    cp ${closure}/registration $out/nix/var/nix/seed-registration

    # The browser state disk is capped at 1.75 GiB. Gate the expanded tree,
    # not either compressed transport, so both delivery formats obey the same
    # installation budget.
    seed_bytes=$(du -s --block-size=1 $out/nix | cut -f1)
    seed_inodes=$(find $out/nix -xdev | wc -l)
    max_seed_bytes=$((1280 * 1024 * 1024))
    max_seed_inodes=100000
    echo "seed root: $seed_bytes bytes, $seed_inodes inodes"
    if [ "$seed_bytes" -gt "$max_seed_bytes" ]; then
      echo "ERROR: expanded seed exceeds 1280 MiB state-disk budget" >&2
      exit 1
    fi
    if [ "$seed_inodes" -gt "$max_seed_inodes" ]; then
      echo "ERROR: expanded seed exceeds 100000-inode state-disk budget" >&2
      exit 1
    fi
  ''
