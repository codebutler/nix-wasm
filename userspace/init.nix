# PID 1 inittab for the wasm guest: busybox `init` reads this. One
# getty->autologin->ash chain per hvc console, plus a file-backed syslogd. All
# program paths are PROFILE-ABSOLUTE (/run/current-system/sw/bin) — busybox's
# applets (getty/login/syslogd/init/sh) and our autologin package all live in
# the system profile, so the guest needs NO `busybox --install` and NO FHS-path
# population. This is the busyrc pattern (systemd-free NixOS prior art).
#
# nrConsoles MUST match the count of single-port virtio-console DEVICES the
# transport registers — CONSOLE_DEVICES in runtime/virtio/console-device.js (also
# exported as the JS host's HVC_CONSOLES) and VW_DEV_CONSOLE_BASE..+8 in kernel
# patch 0019: the stock virtio_console driver registers one hvc line per device,
# so a getty count below the device count leaves consoles idle and above it fails
# to open (/dev/hvcN absent). Both are 8; changing this without the device count
# desyncs.
{ lib, pkgs, nrConsoles ? 8, enableDbus ? true }:
let
  sw = "/run/current-system/sw/bin";
  # getty passes `xterm-256color` as the termtype so TERM is correct from login
  # on (the pc terminal is Ghostty/xterm-compatible; busybox's bare default
  # vt102 is wrong). -L local line, -i skip issue, -n skip login-name prompt,
  # -l <prog> exec autologin instead of /bin/login. baud 0 = keep line speed.
  # One getty->autologin->ash chain per hvc console, as a list of inittab lines.
  consoleLines = lib.map
    (i: "hvc${toString i}::respawn:${sw}/getty -L -i -n -l ${sw}/autologin 0 hvc${toString i} xterm-256color")
    (lib.range 0 (nrConsoles - 1));
  syslogLine = "::respawn:${sw}/sh -c '${sw}/syslogd -n -O /var/log/messages -s 16 -b 1; sleep 5'";
  # Sommelier: the guest-side Wayland compositor shim (userspace/sommelier.nix).
  # GUEST-owned autostart (issue #31) so EVERY host/embedder gets the Wayland proxy
  # without JS-side startup choreography (previously pc's kernel-service.js
  # ensureWaylandProxy / the web demo's main.js wrote the launch to a hidden hvc).
  # FORBIDDEN to reintroduce that: do not type `sommelier` / `waylandproxyd` /
  # `export WAYLAND_DISPLAY` onto an hvc from the host. Daemons belong here;
  # login-shell env belongs in userspace/system.nix.
  # Sommelier --parent binds $XDG_RUNTIME_DIR/wayland-0 for guest GUI clients and
  # bridges the Wayland wire protocol to the host compositor over /dev/wl0 (virtwl).
  # INITRAMFS-absolute paths (/bin/sh, /bin/sommelier): sommelier ships in the
  # initramfs `extraBins` (baked /bin), so this comes up BEFORE the served /nix
  # closure is activated and does not depend on the system profile. The env is set
  # INLINE (busybox init does not source /etc/profile for ::respawn entries),
  # matching /etc/profile's values.
  # Guard on /dev/wl0 so a kernel without virtwl doesn't hot-respawn; the trailing
  # `sleep 5` backs off if Sommelier ever exits (same pattern as syslogd above).
  waylandLine = "::respawn:/bin/sh -c 'mkdir -p /tmp; [ -e /dev/wl0 ] && XDG_RUNTIME_DIR=/tmp WAYLAND_DISPLAY=wayland-0 /bin/sommelier --parent >>/var/log/sommelier.log 2>&1; sleep 5'";
  # M-X3 (XChat/X11 epic): a SECOND, independent Sommelier instance dedicated
  # to X11 forwarding (-X). This is NOT a peer of the --parent daemon above —
  # sommelier's `--parent` mode returns immediately into its own accept loop
  # (sl_run_parent) and never reaches the "spawn xwayland" code path at all,
  # and the flags it forwards to per-client peer instances (sommelier.cc's
  # posix_spawn-ported peer-spawn block) do NOT include -X/--xwayland-path —
  # verified by reading sommelier.cc before writing this comment. So X
  # support is architecturally a separate, standalone `sommelier -X` process
  # that opens its OWN connection to the host compositor via /dev/wl0 (virtwl
  # supports multiple concurrent contexts — VIRTIO_WL_CMD_VFD_NEW_CTX; every
  # wl-eyes/wl-anim/wl-input-probe run already opens a second one alongside
  # this daemon) and spawns/owns Xwayland itself; X CLIENT apps then connect
  # over Xwayland's own X11 socket, never through this Sommelier's Wayland
  # socket. `--x-display=1` forces a deterministic DISPLAY=:1 (xdisplay=0
  # behaves identically to "unset" in sommelier.cc's `if (xdisplay > 0)`
  # gate, so it must be >=1) — distinct from Xvfb's own :9 in the M-X1/M-X2
  # smokes, so the two servers are trivially distinguishable in a client's
  # `xdpyinfo` output. No --xwayland-path= needed: userspace/sommelier.nix
  # bakes the matching cross-built Xwayland's store path in as the build-time
  # default. Same /dev/wl0 guard + respawn/backoff shape as waylandLine;
  # ${xwayland}/bin/Xwayland only becomes reachable once the served /nix
  # squashfs is mounted, so an early respawn attempt harmlessly retries.
  #
  # NO trailing `[program]`: this is a standing X SERVER, not an X session
  # running one app. Stock sommelier requires a `[program]` even under -X and
  # execs it as the session leader when Xwayland signals display-ready
  # (`sl_handle_display_ready_event`), which is the "run this app under X"
  # shape ChromeOS uses (`sommelier -X … /usr/bin/some-app`). We want a
  # daemon that simply serves :1 for whatever connects later, and sommelier
  # itself (Xwayland + the XWM) IS that service — there is no leader to run.
  # patches/sommelier/0004 makes server-only a first-class mode; see its
  # comment in userspace/sommelier.nix for why a filler program was the wrong
  # answer (the first attempt passed a bogus `x11-unused`, whose failed exec
  # asserted and killed X: `Assertion failed: …display_ready_event`, leaving
  # only `sommelier --parent` in the guest's `ps`).
  # 0005 passes `-noreset` to the Xwayland sommelier spawns. Without it,
  # Xwayland 24.1's default `-terminate` exits ~1s after the last X client
  # disconnects, sommelier hangup-exits on the WM fd, and this line's
  # trailing `sleep 5` is the "open a new tab and it works again" delay.
  xwaylandLine = "::respawn:/bin/sh -c 'mkdir -p /tmp; [ -e /dev/wl0 ] && XDG_RUNTIME_DIR=/tmp WAYLAND_DISPLAY=wayland-0 /bin/sommelier -X --x-display=1 >>/var/log/sommelier-x.log 2>&1; sleep 5'";
  # One session bus for native Wayland and X11 applications. Run in the
  # foreground so busybox init reaps and restarts it. The socket address is
  # fixed in /etc/profile for all login-launched GUI programs.
  dbusLine = "::respawn:/bin/sh -c 'mkdir -p /tmp; rm -f /tmp/yore-session-bus; ${sw}/dbus-daemon --session --nofork --address=unix:path=/tmp/yore-session-bus >>/var/log/dbus-session.log 2>&1; sleep 5'";
  # The watcher owns the guest SNI name and projects native Wayland items over
  # vsock. It retries the host connection internally; busybox init restarts it
  # if its process exits.
  statusNotifierLine = "::respawn:/bin/sh -c 'while [ ! -S /tmp/yore-session-bus ]; do sleep 1; done; DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/yore-session-bus ${sw}/guest-status-notifier >>/var/log/guest-status-notifier.log 2>&1; sleep 5'";
  # The XEmbed notification area is a guest-owned service. It waits for the
  # standing :1 Xwayland server, owns _NET_SYSTEM_TRAY_S0, and connects to
  # Yore's Linux tray listener over vsock 1026. The binary lives in the
  # activated system profile, so early attempts simply retry after 5 seconds.
  trayLine = "::respawn:/bin/sh -c 'DISPLAY=:1 ${sw}/x11-tray-bridge >>/var/log/x11-tray-bridge.log 2>&1; sleep 5'";
  # ninepd: the read-only 9P rootfs server behind pc's /Linux mount (pc#472).
  # Dials OUT to the host on vsock 1025 and serves the LIVE guest filesystem —
  # Filer browsing + the tray launcher's .desktop reads. INITRAMFS-absolute
  # path (/bin/ninepd via extraBins), same posture as sommelier above. The
  # daemon retries the dial and reconnects internally (pc may not be listening
  # yet at init, and it replaces the mount on a fresh dial-in), so ::respawn +
  # `sleep 5` is only the crash safety net.
  ninepdLine = "::respawn:/bin/sh -c '/bin/ninepd >>/var/log/ninepd.log 2>&1; sleep 5'";
  # Build the inittab by explicit newline-join — do NOT use a `''` block: it strips
  # only the COMMON leading indent, so a single misaligned line keeps its leading
  # space and busybox then reads the tty id as whitespace ("can't open /dev/  ").
in
pkgs.writeText "inittab"
  (lib.concatStringsSep "\n" (
    [ syslogLine ]
    ++ lib.optionals enableDbus [ dbusLine statusNotifierLine ]
    ++ [ waylandLine xwaylandLine trayLine ninepdLine ]
    ++ consoleLines
  ) + "\n")
