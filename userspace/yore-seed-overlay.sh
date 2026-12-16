# yore-seed-overlay.sh — inlined into userspace/bootstrap.nix.
# Mounts the legacy/harness /nix squashfs+memory overlay and registers the
# seeded /nix/store closure into /nix/var/nix/db/db.sqlite on first boot.
#
# Written strictly for BusyBox hush (no `local`, no `set -u`, no `~` expansion).

mount_seed_overlay() {
  # Legacy / recovery: squashfs lower + writable memory upper (ephemeral).
  # Used when no state disk is attached, or install failed. NOT the persistence path.
  #
  # On MMU (YORE_FORK_MODE=1), back upperdir/workdir with tmpfs
  # (CONFIG_TMPFS_XATTR=y) instead of the initramfs ramfs root: ramfs lacks
  # RENAME_WHITEOUT and extended attributes, so overlayfs falls back to
  # noxattr=true and returns -EIO from ovl_clear_empty()->ovl_set_opaque()
  # whenever a non-empty directory from base.squashfs is unlinked or replaced.
  _r="${YORE_OVERLAY_ROOT:-}"
  _mount="${YORE_MOUNT_CMD:-mount}"
  _dev="${YORE_SEED_BLK:-/dev/vda}"
  _upper_base="$_r/run"

  if [ "${YORE_FORK_MODE:-0}" = "1" ]; then
    mkdir -p "$_r/run/nix-overlay"
    if "$_mount" -t tmpfs -o size=75% tmpfs "$_r/run/nix-overlay" 2>/dev/null; then
      _upper_base="$_r/run/nix-overlay"
    fi
  fi

  mkdir -p "$_upper_base/nix-upper" "$_upper_base/nix-work" "$_r/mnt/nix-ro" "$_r/nix"
  if "$_mount" -t squashfs -o ro "$_dev" "$_r/mnt/nix-ro" 2>/dev/null; then
    "$_mount" -t overlay overlay \
      -o "lowerdir=$_r/mnt/nix-ro,upperdir=$_upper_base/nix-upper,workdir=$_upper_base/nix-work" \
      "$_r/nix" \
      || { echo "yore: /nix overlay failed; falling back to ramfs /nix"; mkdir -p "$_r/nix/store"; }
  else
    echo "yore: served store not mounted; booting empty ramfs /nix"
    mkdir -p "$_r/nix/store"
  fi
}

yore_register_seed_closure() {
  # Register the seeded /nix/store closure into db.sqlite on first boot so Nix
  # recognizes base store paths (busybox, zlib, openssl, pcre2, ...) as valid
  # instead of unlinking and re-substituting live system binaries from cache.
  _sys="$1"
  _r="${YORE_OVERLAY_ROOT:-}"
  _seed_reg="$_r/nix/var/nix/seed-registration"
  _nix_db="$_r/nix/var/nix/db/db.sqlite"
  _nix_store="$_r$_sys/sw/bin/nix-store"
  if [ -s "$_seed_reg" ] && [ ! -s "$_nix_db" ] && [ -x "$_nix_store" ]; then
    mkdir -p "$_r/nix/var/nix/db"
    if HOME="${YORE_NIX_HOME:-/root}" "$_nix_store" --load-db < "$_seed_reg"; then
      echo "yore: registered seed Nix closure"
    else
      echo "yore: seed Nix closure registration failed"
    fi
  fi
}
