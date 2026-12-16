# yore-ninep-root.sh — 9P2000.L guest root (`rootfstype=9p`) + `switch_root`
# bootstrap helpers for codebutler/pc#2562.
#
# Sourced/inlined into the initramfs /init (userspace/bootstrap.nix) and also
# directly testable under POSIX /bin/sh (runtime/ninep-root-init.test.js).
# Written in strict BusyBox-hush-compatible POSIX sh (no `set -u`, no `local`,
# no arrays, no `realpath`).

# Parse /proc/cmdline (or $YORE_CMDLINE_FILE) into CMD_* variables.
yore_parse_cmdline() {
  CMD_ROOT=
  CMD_ROOTFSTYPE=
  CMD_ROOTFLAGS=
  CMD_INIT=
  CMD_YORE_ROOT=
  CMD_SWITCH_ROOT=
  CMD_YORE_ARCH=
  CMD_NIXSTORE_TAG=
  CMD_NIXSTORE_ANAME=
  CMD_NIXSTORE_FLAGS=
  CMD_YORE_HOST=
  CMD_YORE_USER=
  CMD_YORE_RESET=
  CMD_YORE_SYSTEM=

  _cmdline_file=${YORE_CMDLINE_FILE:-/proc/cmdline}
  [ -r "$_cmdline_file" ] || return 0
  _cmdline=$(cat "$_cmdline_file" 2>/dev/null || true)

  for _tok in $_cmdline; do
    case "$_tok" in
      root=*) CMD_ROOT=${_tok#root=} ;;
      rootfstype=*) CMD_ROOTFSTYPE=${_tok#rootfstype=} ;;
      rootflags=*) CMD_ROOTFLAGS=${_tok#rootflags=} ;;
      init=*) CMD_INIT=${_tok#init=} ;;
      yore.root=*) CMD_YORE_ROOT=${_tok#yore.root=} ;;
      yore.switch_root=*) CMD_SWITCH_ROOT=${_tok#yore.switch_root=} ;;
      yore.arch=*) CMD_YORE_ARCH=${_tok#yore.arch=} ;;
      yore.nixstore=*) CMD_NIXSTORE_TAG=${_tok#yore.nixstore=} ;;
      yore.nixstore_aname=*) CMD_NIXSTORE_ANAME=${_tok#yore.nixstore_aname=} ;;
      yore.nixstore_flags=*) CMD_NIXSTORE_FLAGS=${_tok#yore.nixstore_flags=} ;;
      yore.host=*) CMD_YORE_HOST=${_tok#yore.host=} ;;
      yore.user=*) CMD_YORE_USER=${_tok#yore.user=} ;;
      yore.reset=*) CMD_YORE_RESET=${_tok#yore.reset=} ;;
      yore.system=*) CMD_YORE_SYSTEM=${_tok#yore.system=} ;;
    esac
  done
}

# Returns 0 when the kernel cmdline requests a 9P guest root.
yore_is_ninep_root() {
  [ "$CMD_ROOTFSTYPE" = "9p" ] || [ "$CMD_YORE_ROOT" = "9p" ]
}

# Adapt 9P mount options for NOMMU (!forkMode), where direct/unbuffered reads
# fail netfs get_user_pages with -EFAULT. MMU (forkMode=1) uses options verbatim.
yore_adapt_ninep_opts() {
  _opts="$1"
  if [ "${YORE_FORK_MODE:-1}" = "1" ]; then
    printf '%s\n' "$_opts"
    return 0
  fi
  case "$_opts" in
    *cache=none*)
      _opts=$(printf '%s' "$_opts" | sed 's/cache=none/cache=loose,ignoreqv/g')
      ;;
    *cache=loose*)
      case "$_opts" in
        *ignoreqv*) ;;
        *) _opts="$_opts,ignoreqv" ;;
      esac
      ;;
    *)
      _opts="$_opts,cache=loose,ignoreqv"
      ;;
  esac
  printf '%s\n' "$_opts"
}

# Seed essential initramfs binaries and applet symlinks into an empty or
# unseeded 9P root so /bin/sh, /sbin/init, sommelier, ninepd, yorectl, and
# udhcpc remain reachable after switch_root removes the initramfs rootfs.
yore_seed_ninep_root() {
  _newroot="$1"
  _initrd_bin=${YORE_INITRD_BIN:-/bin}
  _initrd_udhcpc=${YORE_INITRD_UDHCPC_SCRIPT:-/usr/share/udhcpc/default.script}
  _stamp="$_newroot/.yore-ninep-seeded"

  if [ -f "$_stamp" ] && [ -x "$_newroot/bin/busybox" ]; then
    echo "yore: 9p root already seeded (warm boot)"
    return 0
  fi

  echo "yore: seeding base binaries into 9p root (cold boot / reset)"
  mkdir -p "$_newroot/bin" "$_newroot/sbin" "$_newroot/usr/share/udhcpc"

  if [ -f "$_initrd_bin/busybox" ]; then
    cp -f "$_initrd_bin/busybox" "$_newroot/bin/busybox"
    chmod 0755 "$_newroot/bin/busybox"
    for _entry in "$_initrd_bin"/*; do
      [ -L "$_entry" ] || continue
      _target=$(readlink "$_entry" 2>/dev/null || true)
      if [ "$_target" = "busybox" ]; then
        _name=${_entry##*/}
        ln -sf busybox "$_newroot/bin/$_name"
      fi
    done
    [ -e "$_newroot/bin/sh" ] || [ -L "$_newroot/bin/sh" ] || ln -sf busybox "$_newroot/bin/sh"
    [ -e "$_newroot/sbin/init" ] || [ -L "$_newroot/sbin/init" ] || ln -sf ../bin/busybox "$_newroot/sbin/init"
  fi

  for _tool in sommelier ninepd yorectl seed-cache-release; do
    if [ -f "$_initrd_bin/$_tool" ] && [ ! -L "$_initrd_bin/$_tool" ]; then
      cp -f "$_initrd_bin/$_tool" "$_newroot/bin/$_tool"
      chmod 0755 "$_newroot/bin/$_tool"
    fi
  done

  if [ -f "$_initrd_udhcpc" ]; then
    cp -f "$_initrd_udhcpc" "$_newroot/usr/share/udhcpc/default.script"
    chmod 0755 "$_newroot/usr/share/udhcpc/default.script"
  fi

  date -u +"seeded=%Y-%m-%dT%H:%M:%SZ" > "$_stamp" 2>/dev/null \
    || echo "seeded=1" > "$_stamp"
}

# Escape a string for safe single-quoted inclusion in generated sh code.
yore_sh_escape() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

# Write the in-root stage-2 launcher into $NEWROOT/run/yore-stage2 (tmpfs, so
# it leaves no persistent clutter in YoreFS /Home/Library/linux).
yore_write_stage2() {
  _newroot="$1"
  _root_tag=$(yore_sh_escape "$2")
  _fork_mode=$(yore_sh_escape "${YORE_FORK_MODE:-1}")
  _nixpkgs_ch=$(yore_sh_escape "${YORE_NIXPKGS_CHANNEL:-}")
  _cmd_host=$(yore_sh_escape "$CMD_YORE_HOST")
  _cmd_init=$(yore_sh_escape "$CMD_INIT")
  _stage2="$_newroot/run/yore-stage2"

  cat > "$_stage2" <<EOF
#!/bin/sh
export PATH=/run/current-system/sw/bin:/bin:/sbin:/usr/bin:/usr/sbin

YORE_ROOT_TAG='${_root_tag}'
YORE_FORK_MODE='${_fork_mode}'
YORE_NIXPKGS_CHANNEL='${_nixpkgs_ch}'
CMD_YORE_HOST='${_cmd_host}'
CMD_INIT='${_cmd_init}'
YORE_STAGE2_EXEC_CMD="\${YORE_STAGE2_EXEC_CMD:-}"
YORE_STAGE2_ROOT="\${YORE_STAGE2_ROOT:-}"

# Helper for hermetic host-side unit tests where stage-2 runs against a tempdir
# instead of real / (empty in production inside switch_root).
_r="\$YORE_STAGE2_ROOT"

if [ -n "\$CMD_YORE_HOST" ] && [ -z "\$_r" ]; then
  hostname "\$CMD_YORE_HOST" 2>/dev/null || true
fi

# Start DHCP in the switched root namespace so /etc/resolv.conf and
# /usr/share/udhcpc/default.script resolve against the real 9P root.
if [ -z "\$_r" ] && [ -e /sys/class/net/eth0 ]; then
  sh -c 'ip link set eth0 up 2>/dev/null; udhcpc -i eth0 -f -t 0 -A 2 >/dev/null 2>&1 &'
fi

# Resolve /nix/var/nix/profiles/system without realpath.
_profile="\$_r/nix/var/nix/profiles/system"
_sys=\$(readlink "\$_profile" 2>/dev/null || true)
case "\$_sys" in
  /*) ;;
  "") ;;
  *) _sys=\$(readlink "\$_r/nix/var/nix/profiles/\$_sys" 2>/dev/null || true) ;;
esac

if [ -n "\$_sys" ] && { [ -e "\$_r\$_sys/init" ] || { [ -n "\$_r" ] && [ -L "\$_r\$_sys/init" ]; }; }; then
  sh "\$_r\$_sys/activate" "\$_sys"

  _seed_reg="\$_r/nix/var/nix/seed-registration"
  _nix_db="\$_r/nix/var/nix/db/db.sqlite"
  if [ -s "\$_seed_reg" ] && [ ! -s "\$_nix_db" ] && [ -x "\$_r\$_sys/sw/bin/nix-store" ]; then
    mkdir -p "\$_r/nix/var/nix/db"
    if "\$_r\$_sys/sw/bin/nix-store" --load-db < "\$_seed_reg"; then
      echo "yore: registered seed Nix closure"
    else
      echo "yore: seed Nix closure registration failed"
    fi
  fi

  if [ "\$YORE_FORK_MODE" != "1" ] && [ -x "\$_r\$_sys/sw/bin/ash" ]; then
    ln -sf "\$_sys/sw/bin/ash" "\$_r/bin/sh"
  fi

  rm -rf "\$_r/root/.nix-defexpr"
  mkdir -p "\$_r/root/.nix-defexpr/wasm-tools" "\$_r/root/.nix-defexpr/nixpkgs"
  if [ -f "\$_r/nix-cache/pkgs.nix" ]; then
    cp "\$_r/nix-cache/pkgs.nix" "\$_r/root/.nix-defexpr/wasm-tools/default.nix" 2>/dev/null || true
  fi
  if [ -n "\$YORE_NIXPKGS_CHANNEL" ]; then
    printf 'import %s { }\n' "\$YORE_NIXPKGS_CHANNEL" > "\$_r/root/.nix-defexpr/nixpkgs/default.nix"
  fi

  echo "yore: switched root to 9p (\$YORE_ROOT_TAG); booting Nix userspace from \$_sys"
  if [ -n "\$YORE_STAGE2_EXEC_CMD" ]; then
    exec \$YORE_STAGE2_EXEC_CMD "\$_sys/init"
  fi
  exec "\$_sys/init"
fi

# Minimal / non-Nix 9P root: seed basic /etc entries only when absent so a
# pre-populated rootfs keeps its own configuration verbatim.
mkdir -p "\$_r/etc" "\$_r/var/log" "\$_r/var/run" "\$_r/tmp" "\$_r/root"
if [ ! -f "\$_r/etc/passwd" ]; then
  printf 'root::0:0:root:/root:/bin/sh\n' > "\$_r/etc/passwd"
fi
if [ ! -f "\$_r/etc/group" ]; then
  printf 'root:x:0:\n' > "\$_r/etc/group"
fi
if [ ! -f "\$_r/etc/profile" ]; then
  printf 'export PATH=/run/current-system/sw/bin:/bin:/sbin\nexport TERM=xterm-256color\n' > "\$_r/etc/profile"
fi
if [ ! -f "\$_r/etc/inittab" ]; then
  printf 'hvc0::respawn:/bin/getty -L -i -n -l /bin/sh 0 hvc0 xterm-256color\n' > "\$_r/etc/inittab"
fi

_target_init=/bin/sh
if [ -n "\$CMD_INIT" ] && [ "\$CMD_INIT" != "/init" ] && [ -x "\$_r\$CMD_INIT" ]; then
  _target_init="\$CMD_INIT"
elif [ -x "\$_r/sbin/init" ]; then
  _target_init=/sbin/init
fi

echo "yore: switched root to 9p (\$YORE_ROOT_TAG); exec \$_target_init"
if [ -n "\$YORE_STAGE2_EXEC_CMD" ]; then
  exec \$YORE_STAGE2_EXEC_CMD "\$_target_init"
fi
exec "\$_target_init"
EOF
  chmod 0755 "$_stage2"
}

# Mount the 9P guest root + RO cache=loose /nix/store + virtual filesystems,
# seed cold boots, and switch_root into stage-2.
# Returns non-zero if the 9P root mount failed so /init can fall back cleanly.
yore_try_ninep_root() {
  yore_parse_cmdline
  yore_is_ninep_root || return 1

  _mount=${YORE_MOUNT_CMD:-mount}
  _switch_root=${YORE_SWITCH_ROOT_CMD:-switch_root}
  _chroot=${YORE_CHROOT_CMD:-chroot}
  _newroot=${YORE_NEWROOT:-/newroot}
  _base_9p=${YORE_DEFAULT_9P_OPTS:-trans=virtio,version=9p2000.L,msize=512000}

  _root_tag=${CMD_ROOT:-linuxroot}
  _root_flags=${CMD_ROOTFLAGS:-$_base_9p,cache=none}
  _root_flags=$(yore_adapt_ninep_opts "$_root_flags")

  mkdir -p "$_newroot"
  if ! "$_mount" -t 9p -o "$_root_flags" "$_root_tag" "$_newroot" 2>/dev/null; then
    echo "yore: 9p root mount ($_root_tag) failed; falling back to initramfs boot"
    return 1
  fi
  echo "yore: mounted 9p root ($_root_tag) on $_newroot"

  # Support yore.reset=system: clear system state while preserving /home and /nix/store.
  if [ "$CMD_YORE_RESET" = "system" ]; then
    echo "yore: resetting 9p root system state (preserving /home)"
    rm -rf "$_newroot/.yore-ninep-seeded" \
           "$_newroot/.yore-linux-installed" \
           "$_newroot/etc" \
           "$_newroot/nix/var/nix/profiles" \
           "$_newroot/var/log" \
           "$_newroot/var/run"
  fi

  # Create standard FHS + virtual mountpoint skeleton on the 9P root.
  mkdir -p "$_newroot/proc" "$_newroot/sys" "$_newroot/dev" \
           "$_newroot/dev/pts" "$_newroot/dev/shm" \
           "$_newroot/tmp" "$_newroot/run" "$_newroot/etc" \
           "$_newroot/var/log" "$_newroot/var/run" "$_newroot/var/tmp" \
           "$_newroot/bin" "$_newroot/sbin" \
           "$_newroot/usr/bin" "$_newroot/usr/sbin" "$_newroot/usr/share/udhcpc" \
           "$_newroot/root" "$_newroot/home" "$_newroot/mnt/yore" \
           "$_newroot/nix/store" "$_newroot/nix/var/nix/profiles" \
           "$_newroot/nix/var/nix/db" "$_newroot/nix/var/nix/gcroots" \
           "$_newroot/nix-cache"
  chmod 1777 "$_newroot/tmp" 2>/dev/null || true

  # Seed essential initramfs tools on cold boot / after reset-by-delete.
  yore_seed_ninep_root "$_newroot"

  # Mount the dedicated read-only cache=loose /nix/store channel.
  # Try without aname= first (pc's NinePRootServer pre-anchors anamePrefix on
  # the nixstore connection), then fall back to explicit aname= when provided.
  _nixstore_tag=${CMD_NIXSTORE_TAG:-nixstore}
  _nixstore_flags=${CMD_NIXSTORE_FLAGS:-$_base_9p,cache=loose,ro}
  _nixstore_flags=$(yore_adapt_ninep_opts "$_nixstore_flags")
  _nixstore_mounted=
  if [ -n "$_nixstore_tag" ]; then
    if "$_mount" -t 9p -o "$_nixstore_flags" "$_nixstore_tag" "$_newroot/nix/store" 2>/dev/null; then
      _nixstore_mounted=1
      echo "yore: mounted 9p nixstore ($_nixstore_tag) on $_newroot/nix/store"
    elif [ -n "$CMD_NIXSTORE_ANAME" ] \
         && "$_mount" -t 9p -o "$_nixstore_flags,aname=$CMD_NIXSTORE_ANAME" "$_nixstore_tag" "$_newroot/nix/store" 2>/dev/null; then
      _nixstore_mounted=1
      echo "yore: mounted 9p nixstore ($_nixstore_tag:$CMD_NIXSTORE_ANAME) on $_newroot/nix/store"
    else
      echo "yore: 9p nixstore ($_nixstore_tag) mount failed — using $_newroot/nix/store from root"
    fi
  fi

  # If the host specified yore.system=/nix/store/... and no system profile
  # exists yet, stat/lstat its /init (triggering lazy NAR materialization on
  # nixstore) and wire generation 1. Use -L in addition to -e because before
  # switch_root, absolute symlinks into /nix/store/... (mounted at
  # $_newroot/nix/store, not /nix/store) appear dangling.
  if [ -n "$CMD_YORE_SYSTEM" ] \
     && [ ! -e "$_newroot/nix/var/nix/profiles/system" ] \
     && [ ! -L "$_newroot/nix/var/nix/profiles/system" ]; then
    case "$CMD_YORE_SYSTEM" in
      /nix/store/*)
        if [ -e "$_newroot$CMD_YORE_SYSTEM/init" ] || [ -L "$_newroot$CMD_YORE_SYSTEM/init" ]; then
          ln -sfn "$CMD_YORE_SYSTEM" "$_newroot/nix/var/nix/profiles/system-1-link"
          ln -sfn system-1-link "$_newroot/nix/var/nix/profiles/system"
          echo "yore: selected 9p system profile $CMD_YORE_SYSTEM"
        else
          echo "yore: requested yore.system=$CMD_YORE_SYSTEM not found in /nix/store"
        fi
        ;;
    esac
  fi

  # Mount auxiliary host exports inside the new root (best-effort).
  _aux_ro="$_base_9p"
  if [ "${YORE_FORK_MODE:-1}" != "1" ]; then
    _aux_ro="$_base_9p,cache=loose,ignoreqv"
  fi
  "$_mount" -t 9p -o "$_base_9p,aname=/" yoreroot "$_newroot/mnt/yore" 2>/dev/null || true
  "$_mount" -t 9p -o "$_aux_ro,aname=nixcache" nixcache "$_newroot/nix-cache" 2>/dev/null || true

  # Virtual filesystems: tmpfs on MMU (forkMode=1), ramfs on NOMMU (forkMode=0).
  if [ "${YORE_FORK_MODE:-1}" = "1" ]; then
    _memfs=tmpfs
  else
    _memfs=ramfs
  fi
  "$_mount" -t "$_memfs" -o mode=1777 none "$_newroot/tmp" 2>/dev/null || true
  "$_mount" -t "$_memfs" -o mode=0755 none "$_newroot/run" 2>/dev/null || true

  # Move kernel virtual filesystems into the new root before switch_root.
  "$_mount" --move /proc "$_newroot/proc" 2>/dev/null || true
  "$_mount" --move /sys "$_newroot/sys" 2>/dev/null || true
  "$_mount" --move /dev "$_newroot/dev" 2>/dev/null || true

  # Ensure standard procfs-backed /dev/fd aliases exist in the new root's /dev.
  if [ -d "$_newroot/dev" ]; then
    [ -e "$_newroot/dev/fd" ] || [ -L "$_newroot/dev/fd" ] || ln -snf /proc/self/fd "$_newroot/dev/fd" 2>/dev/null || true
    [ -e "$_newroot/dev/stdin" ] || [ -L "$_newroot/dev/stdin" ] || ln -snf /proc/self/fd/0 "$_newroot/dev/stdin" 2>/dev/null || true
    [ -e "$_newroot/dev/stdout" ] || [ -L "$_newroot/dev/stdout" ] || ln -snf /proc/self/fd/1 "$_newroot/dev/stdout" 2>/dev/null || true
    [ -e "$_newroot/dev/stderr" ] || [ -L "$_newroot/dev/stderr" ] || ln -snf /proc/self/fd/2 "$_newroot/dev/stderr" 2>/dev/null || true
  fi

  yore_write_stage2 "$_newroot" "$_root_tag"

  if [ "${YORE_STAGE2_DRY_RUN:-0}" = "1" ]; then
    return 0
  fi

  if [ "$CMD_SWITCH_ROOT" = "0" ] || [ "$CMD_SWITCH_ROOT" = "false" ]; then
    echo "yore: entering 9p root via chroot (yore.switch_root=$CMD_SWITCH_ROOT)"
    exec "$_chroot" "$_newroot" /bin/sh /run/yore-stage2
  fi

  echo "yore: switch_root to $_newroot ($CMD_ROOTFSTYPE)"
  exec "$_switch_root" "$_newroot" /bin/sh /run/yore-stage2
  echo "yore: switch_root failed; retrying via chroot"
  exec "$_chroot" "$_newroot" /bin/sh /run/yore-stage2
}
