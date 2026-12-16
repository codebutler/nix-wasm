# userspace/services.nix — composable guest service derivations.
#
# Phase 1 of codebutler/yorenix#93: replaces the curated NixOS `lib.evalModules`
# list (`etc.nix`, `system-path.nix`, `users-groups.nix`, `nix.nix`,
# `shells-environment.nix`, `system-environment.nix`, `security/ca.nix`) and the
# monolithic `userspace/init.nix` with discrete, overridable service derivations.
#
# Every service is constructed via `overridableWithDefaults` so its entire
# parameter attrset (including defaults) is visible to `infuse` under `__input`
# and its derivation attributes are visible under `__output`.
#
# Service ordering (`order`):
#   05 base              — busybox, terminfo, autologin, accounts, runtime dirs
#   08 caCerts           — Mozilla CA bundle (/etc/ssl, /etc/pki, SSL_CERT_FILE)
#   09 nix               — nix.wasm + /etc/nix/nix.conf
#   10 syslogd           — file-backed busybox syslogd
#   20 dbus              — session D-Bus daemon + /etc/dbus-1/session.conf (MMU)
#   25 statusNotifier    — Wayland SNI watcher over vsock (MMU, needs dbus)
#   30 fonts             — DejaVu Sans + /etc/fonts/fonts.conf + fontconfig cache
#   35 gtk               — GSettings schemas, hicolor/Adwaita icons, GUI apps
#   40 sommelierWayland  — standing Wayland proxy (`sommelier --parent`)
#   50 sommelierXwayland — standing X11 server (`sommelier -X --x-display=1`)
#   60 x11TrayBridge     — XEmbed system tray bridge over vsock
#   70 ninepd            — 9P live-rootfs daemon behind pc's /Linux mount
#   80 getty             — hvc0..hvc(N-1) getty -> autologin -> login shell
{ lib
, pkgs
, cross
, busybox
, nixPackage ? cross.nix
, dbusPackage ? null
, extraSystemPackages ? [ ]
, extraPathsToLink ? [ ]
, useSQLiteWAL ? true
, nrConsoles ? 8
}:
let
  mkService = import ./service.nix { inherit lib pkgs; };

  # Bind explicit defaults as `origArgs` of `lib.makeOverridable` so `infuse`
  # `__input` sees every default argument (allowing nested infusions like
  # `services.nix.__input.settings.use-sqlite-wal.__assign = false` or function
  # infusions like `services.getty.__input.nrConsoles = n: n + 1`).
  overridableWithDefaults = defaults: f:
    lib.makeOverridable (args: f (defaults // args)) defaults;

  sw = "/run/current-system/sw/bin";

  # ---- Shared data derivations (pure data / trivial host-side builders) -----
  # The guest supports exactly ONE terminal (Ghostty/xterm-256color), and
  # terminfo entries are self-contained (use= refs are resolved into each entry
  # at compile time), so we ship ONLY that entry instead of ncurses' full
  # ~1876-entry DB. Shrinks the system closure (and its 9p mount) from ~4200
  # entries to a handful.
  terminfoMin = pkgs.runCommand "terminfo-xterm-256color" { } ''
    mkdir -p $out/share/terminfo/x
    cp ${pkgs.ncurses}/share/terminfo/x/xterm-256color $out/share/terminfo/x/
  '';

  # autologin: getty's `-l` execs this instead of /bin/login (single-user guest,
  # passwordless root). Shipped as a PROFILE package so it resolves at
  # /run/current-system/sw/bin/autologin (no FHS copy). Uses writeTextFile (NOT
  # writeShellScript) so native bash is never dragged into the guest closure.
  autologin = pkgs.writeTextFile {
    name = "autologin";
    executable = true;
    destination = "/bin/autologin";
    text = ''
      #!/bin/sh
      exec /run/current-system/sw/bin/login -f root
    '';
  };

  # DejaVu Sans + minimal fonts.conf + prebuilt fontconfig cache (M2 text stack).
  defaultGuestFonts = import ./fonts.nix { inherit pkgs; };

  # Compiled GSettings schemas + hicolor icon theme + Adwaita Xcursor theme (M3b).
  defaultGtkAssets = import ./gtk-assets.nix { inherit pkgs cross; };

  # Standard NixOS system accounts and GIDs (matching nixos/modules/misc/ids.nix
  # and nixos/modules/config/users-groups.nix).
  defaultUsers = {
    root = {
      name = "root";
      uid = 0;
      group = "root";
      description = "System administrator";
      home = "/root";
      shell = "/bin/sh";
    };
    nobody = {
      name = "nobody";
      uid = 65534;
      group = "nogroup";
      description = "Unprivileged account (don't use!)";
      home = "/var/empty";
      shell = "/bin/sh";
    };
  };

  defaultGroups = lib.mapAttrs (name: gid: { inherit name gid; members = [ ]; }) {
    root = 0;
    wheel = 1;
    kmem = 2;
    tty = 3;
    disk = 6;
    audio = 17;
    floppy = 18;
    uucp = 19;
    lp = 20;
    cdrom = 24;
    tape = 25;
    video = 26;
    dialout = 27;
    utmp = 29;
    adm = 55;
    users = 100;
    input = 174;
    kvm = 302;
    render = 303;
    sgx = 304;
    shadow = 318;
    clock = 327;
    nixbld = 30000;
    nogroup = 65534;
  };

  # Pure-Nix nix.conf renderer (equivalent to nixpkgs `formats.nixConf`,
  # preserving NixOS/nix#9487 ordering where `extra-*` settings appear after
  # their non-extra counterparts).
  renderNixConf = settings: extraOptions:
    let
      formatAtom = v:
        if v == null then ""
        else if builtins.isBool v then (if v then "true" else "false")
        else if builtins.isInt v then toString v
        else if builtins.isFloat v then lib.strings.floatToString v
        else if builtins.isString v then v
        else if builtins.isPath v || lib.isDerivation v then toString v
        else throw "userspace/services.nix: unsupported nix.conf atom of type ${builtins.typeOf v}";
      formatVal = v:
        if builtins.isList v
        then lib.concatMapStringsSep " " formatAtom v
        else formatAtom v;
      mkLine = k: v: "${lib.escape [ "=" ] k} = ${formatVal v}";
      isExtra = k: lib.hasPrefix "extra-" k;
      nonNull = lib.filterAttrs (_: v: v != null) settings;
      nonExtra = lib.filterAttrs (k: _: !(isExtra k)) nonNull;
      extra = lib.filterAttrs (k: _: isExtra k) nonNull;
      allLines = (lib.mapAttrsToList mkLine nonExtra) ++ (lib.mapAttrsToList mkLine extra);
    in
    ''
      # Generated by yorenix userspace/services.nix (infuse). Do not edit!
      ${lib.concatStringsSep "\n" allLines}
    '' + lib.optionalString (extraOptions != "") (extraOptions + "\n");

  # Default guest Nix settings (see comments in git history / CLAUDE.md):
  # - Cachix-over-the-uplink (`nix-wasm.cachix.org`) with signature checking on
  # - `substitute = true` + `always-allow-substitutes = true` for trivial builders
  # - `use-sqlite-wal`: true on MMU, infused to false on NOMMU
  # - `sandbox = false`, `build-users-group = ""`, `filter-syscalls = false`,
  #   `build-hook = ""` for single-user wasm guest execution.
  defaultNixSettings = {
    experimental-features = [ "nix-command" "flakes" ];
    substituters = [ "https://nix-wasm.cachix.org" ];
    trusted-public-keys = [
      "nix-wasm.cachix.org-1:UlXbCihIfmQnzcyTQuRutvD0IPVVoHHAoIamxBJZUb0="
    ];
    trusted-users = [ "root" ];
    require-sigs = true;
    substitute = true;
    always-allow-substitutes = true;
    use-sqlite-wal = useSQLiteWAL;
    sandbox = false;
    build-users-group = "";
    filter-syscalls = false;
    build-hook = "";
    system-features = [ "nixos-test" "benchmark" "big-parallel" "kvm" ];
  };

  defaultGtkApps = [
    cross.galculator     # M4: GTK3 calculator (PACKAGE_UI_DIR rides closure)
    cross.librsvg        # GNOME-games tier: rsvg-convert on PATH
    cross.gnome-mahjongg # GNOME games: tile solitaire
    cross.five-or-more   # GNOME games: Color Lines
    cross.iagno          # GNOME games: Reversi
    cross.gnome-mines    # GNOME games: Minesweeper
    cross.four-in-a-row  # GNOME games: Connect Four
    cross.tali           # GNOME games: Yahtzee dice
    cross.gcalctool      # Classic GNOME calculator (+ gcalccmd)
    cross.l3afpad        # GTK3 text editor (leafpad fork, #122)
    cross.xchat          # M-X5: IRC client (GTK2/X11)
    cross.file           # file(1) + libmagic compiled database
  ];
in
{
  # ---- 05: Core system base --------------------------------------------------
  base = overridableWithDefaults
    {
      enable = true;
      inherit busybox;
      extraPackages = extraSystemPackages;
      pathsToLink = [
        "/bin"
        "/sbin"
        "/lib"
        "/etc/xdg"
        "/etc/gtk-2.0"
        "/etc/gtk-3.0"
        "/share/themes"
        "/share/terminfo"
        "/share/applications"
      ] ++ extraPathsToLink;
      users = defaultUsers;
      groups = defaultGroups;
      shells = [ "/bin/sh" ];
    }
    ({ enable, busybox, extraPackages, pathsToLink, users, groups, shells }:
      mkService {
        name = "base";
        inherit enable pathsToLink users groups;
        order = 5;
        description = "Core busybox userspace, terminfo, autologin, accounts, and runtime dirs";
        packages = [ busybox terminfoMin autologin ] ++ extraPackages;
        etc."shells".text = lib.concatStringsSep "\n" shells + "\n";
        # UTF-8 locale: musl has C.UTF-8 built in (no glibcLocales).
        # Do not put `${nixpkgs}` in env: closureInfo follows textual store
        # references and would copy the full 52k-file source tree into seed root.
        env = {
          TERM = "xterm-256color";
          LANG = "C.UTF-8";
          TERMINFO_DIRS = "/run/current-system/sw/share/terminfo";
        };
        # Mutable runtime state (cannot live in the immutable store).
        # login(1) records sessions into utmp; wtmp is never auto-created.
        activationSnippet = ''
          mkdir -p /var/log /var/run /tmp /root
          : > /var/run/utmp
          : > /var/log/wtmp
        '';
      }
    );

  # ---- 08: TLS CA trust anchors (replaces nixos/modules/security/ca.nix) -----
  caCerts = overridableWithDefaults
    {
      enable = true;
      cacert = pkgs.cacert;
      useCompatibleBundle = false;
    }
    ({ enable, cacert, useCompatibleBundle }:
      let
        caBundleName = if useCompatibleBundle then "ca-no-trust-rules-bundle.crt" else "ca-bundle.crt";
        caBundle = "${cacert}/etc/ssl/certs/${caBundleName}";
      in
      mkService {
        name = "ca-certs";
        inherit enable;
        order = 8;
        description = "Mozilla CA trust anchors for HTTPS Nix substitution and OpenSSL";
        etc = {
          "ssl/certs/ca-certificates.crt".source = caBundle;
          "ssl/certs/ca-bundle.crt".source = caBundle;
          "pki/tls/certs/ca-bundle.crt".source = caBundle;
          "ssl/trust-source".source = "${cacert.p11kit}/etc/ssl/trust-source";
        };
        env = {
          SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
          NIX_SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
        };
      }
    );

  # ---- 09: Nix package manager + /etc/nix/nix.conf ---------------------------
  nix = overridableWithDefaults
    {
      enable = true;
      package = nixPackage;
      extraToolchain = [ ];
      settings = defaultNixSettings;
      extraOptions = "";
    }
    ({ enable, package, extraToolchain, settings, extraOptions }:
      mkService {
        name = "nix";
        inherit enable;
        order = 9;
        description = "Guest Nix package manager and /etc/nix/nix.conf";
        packages = [ package ] ++ extraToolchain;
        etc."nix/nix.conf".text = renderNixConf settings extraOptions;
      }
    );

  # ---- 10: File-backed syslogd -----------------------------------------------
  syslogd = overridableWithDefaults
    {
      enable = true;
    }
    ({ enable }:
      mkService {
        name = "syslogd";
        inherit enable;
        order = 10;
        description = "Busybox file-backed syslog daemon";
        inittabLines = [
          "::respawn:${sw}/sh -c '${sw}/syslogd -n -O /var/log/messages -s 16 -b 1; sleep 5'"
        ];
      }
    );

  # ---- 20: Session D-Bus daemon (MMU/fork only; disabled on NOMMU) -----------
  dbus = overridableWithDefaults
    {
      enable = dbusPackage != null;
      package = dbusPackage;
      socketPath = "/tmp/yore-session-bus";
    }
    ({ enable, package, socketPath }:
      let
        checkPkg =
          if enable && package == null then
            throw "userspace/services.nix: services.dbus is enabled but `package` is null"
          else
            true;
        address = "unix:path=${socketPath}";
      in
      assert checkPkg;
      mkService {
        name = "dbus";
        inherit enable;
        order = 20;
        description = "Guest D-Bus session bus (MMU/fork profile only)";
        packages = lib.optional (enable && package != null) package;
        etc."dbus-1/session.conf".text = ''
          <!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
            "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
          <busconfig>
            <type>session</type>
            <listen>${address}</listen>
            <policy context="default">
              <allow send_destination="*"/>
              <allow receive_sender="*"/>
              <allow own="*"/>
            </policy>
          </busconfig>
        '';
        env.DBUS_SESSION_BUS_ADDRESS = address;
        profileExports = [
          "export DBUS_SESSION_BUS_ADDRESS=${address}"
        ];
        inittabLines = [
          "::respawn:/bin/sh -c 'mkdir -p /tmp; rm -f ${socketPath}; ${sw}/dbus-daemon --session --nofork --address=${address} >>/var/log/dbus-session.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 25: StatusNotifierItem watcher (MMU/fork only; needs session D-Bus) ---
  statusNotifier = overridableWithDefaults
    {
      enable = dbusPackage != null;
      socketPath = "/tmp/yore-session-bus";
    }
    ({ enable, socketPath }:
      mkService {
        name = "status-notifier";
        inherit enable;
        order = 25;
        description = "Guest StatusNotifierItem watcher projecting Wayland tray items over vsock";
        inittabLines = [
          "::respawn:/bin/sh -c 'while [ ! -S ${socketPath} ]; do sleep 1; done; DBUS_SESSION_BUS_ADDRESS=unix:path=${socketPath} ${sw}/guest-status-notifier >>/var/log/guest-status-notifier.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 30: Fontconfig + DejaVu Sans bundle -----------------------------------
  fonts = overridableWithDefaults
    {
      enable = true;
      guestFonts = defaultGuestFonts;
    }
    ({ enable, guestFonts }:
      mkService {
        name = "fonts";
        inherit enable;
        order = 30;
        description = "Guest DejaVu Sans font bundle and fontconfig configuration";
        packages = [ guestFonts ];
        pathsToLink = [ "/share/fonts" ];
        etc."fonts/fonts.conf".source = "${guestFonts}/etc/fonts/fonts.conf";
        env = {
          FONTCONFIG_FILE = "/etc/fonts/fonts.conf";
          FONTCONFIG_PATH = "/etc/fonts";
        };
      }
    );

  # ---- 35: GTK assets + desktop GUI application suite ------------------------
  gtk = overridableWithDefaults
    {
      enable = true;
      gtkAssets = defaultGtkAssets;
      apps = defaultGtkApps;
    }
    ({ enable, gtkAssets, apps }:
      mkService {
        name = "gtk";
        inherit enable;
        order = 35;
        description = "Compiled GSettings schemas, hicolor/Adwaita cursor themes, and desktop apps";
        packages = [ gtkAssets ] ++ apps;
        pathsToLink = [
          "/share/glib-2.0/schemas"
          "/share/icons"
          "/share/galculator"
          "/share/gnome-mahjongg"
          "/share/five-or-more"
          "/share/gnome-mines"
          "/share/four-in-a-row"
          "/share/tali"
          "/share/gcalctool"
        ];
        env = {
          GSETTINGS_SCHEMA_DIR = "/run/current-system/sw/share/glib-2.0/schemas";
          XDG_DATA_DIRS = "/run/current-system/sw/share";
          XCURSOR_PATH = "/run/current-system/sw/share/icons";
          XCURSOR_THEME = "Adwaita";
          XCURSOR_SIZE = "24";
        };
      }
    );

  # ---- 40: Sommelier Wayland proxy (`sommelier --parent`) --------------------
  # Guest-owned autostart (issue #31): INITRAMFS-absolute paths (/bin/sh,
  # /bin/sommelier) so it comes up before /nix activation. Guarded on /dev/wl0.
  sommelierWayland = overridableWithDefaults
    {
      enable = true;
      waylandDisplay = "wayland-0";
      runtimeDir = "/tmp";
    }
    ({ enable, waylandDisplay, runtimeDir }:
      mkService {
        name = "sommelier-wayland";
        inherit enable;
        order = 40;
        description = "Standing Sommelier Wayland proxy bridging /dev/wl0";
        profileExports = [
          "export WAYLAND_DISPLAY=${waylandDisplay}"
          "export XDG_RUNTIME_DIR=${runtimeDir}"
        ];
        inittabLines = [
          "::respawn:/bin/sh -c 'mkdir -p ${runtimeDir}; [ -e /dev/wl0 ] && XDG_RUNTIME_DIR=${runtimeDir} WAYLAND_DISPLAY=${waylandDisplay} /bin/sommelier --parent >>/var/log/sommelier.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 50: Sommelier X11 forwarding (`sommelier -X` + Xwayland on :1) --------
  # Separate standing X server process (M-X3); GDK_USE_XSHM=0 / QT_X11_NO_MITSHM=1
  # live both in /etc/set-environment AND as explicit exports in /etc/profile.
  sommelierXwayland = overridableWithDefaults
    {
      enable = true;
      displayNumber = 1;
      waylandDisplay = "wayland-0";
      runtimeDir = "/tmp";
    }
    ({ enable, displayNumber, waylandDisplay, runtimeDir }:
      let
        display = ":${toString displayNumber}";
      in
      mkService {
        name = "sommelier-xwayland";
        inherit enable;
        order = 50;
        description = "Standing Sommelier X11/Xwayland server on DISPLAY=${display}";
        env = {
          DISPLAY = display;
          GDK_USE_XSHM = "0";
          QT_X11_NO_MITSHM = "1";
        };
        profileExports = [
          "export DISPLAY=${display}"
          "export GDK_USE_XSHM=0"
          "export QT_X11_NO_MITSHM=1"
        ];
        inittabLines = [
          "::respawn:/bin/sh -c 'mkdir -p ${runtimeDir}; [ -e /dev/wl0 ] && XDG_RUNTIME_DIR=${runtimeDir} WAYLAND_DISPLAY=${waylandDisplay} /bin/sommelier -X --x-display=${toString displayNumber} >>/var/log/sommelier-x.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 60: X11 XEmbed system tray bridge -------------------------------------
  x11TrayBridge = overridableWithDefaults
    {
      enable = true;
      display = ":1";
    }
    ({ enable, display }:
      mkService {
        name = "x11-tray-bridge";
        inherit enable;
        order = 60;
        description = "XEmbed notification area bridge over vsock 1026";
        inittabLines = [
          "::respawn:/bin/sh -c 'DISPLAY=${display} ${sw}/x11-tray-bridge >>/var/log/x11-tray-bridge.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 70: ninepd read-only 9P rootfs daemon ---------------------------------
  ninepd = overridableWithDefaults
    {
      enable = true;
    }
    ({ enable }:
      mkService {
        name = "ninepd";
        inherit enable;
        order = 70;
        description = "Read-only 9P rootfs server behind pc /Linux mount (vsock 1025)";
        inittabLines = [
          "::respawn:/bin/sh -c '/bin/ninepd >>/var/log/ninepd.log 2>&1; sleep 5'"
        ];
      }
    );

  # ---- 80: Virtio-console getty -> autologin -> login shell chains -----------
  # nrConsoles MUST match CONSOLE_DEVICES / HVC_CONSOLES (8) in runtime and
  # VW_DEV_CONSOLE_BASE..+8 in kernel patch 0019.
  getty = overridableWithDefaults
    {
      enable = true;
      inherit nrConsoles;
    }
    ({ enable, nrConsoles }:
      mkService {
        name = "getty";
        inherit enable;
        order = 80;
        description = "Virtio-console getty/autologin respawn chains (${if nrConsoles > 0 then "hvc0..hvc${toString (nrConsoles - 1)}" else "none"})";
        inittabLines = map
          (i: "hvc${toString i}::respawn:${sw}/getty -L -i -n -l ${sw}/autologin 0 hvc${toString i} xterm-256color")
          (lib.range 0 (nrConsoles - 1));
      }
    );
}
