# Curated NixOS-module evaluation for the wasm32 NOMMU guest (spec Approach B).
# Reuses real NixOS module code (etc, system-path, nix, shells/system env,
# users-groups) to GENERATE config, with a stub module absorbing the
# systemd/initrd/activation options those modules write into. No systemd/perl.
#
# Pin coupling: the module path list and the stub option set are specific to the
# pinned nixpkgs rev (which modules declare/read which options moves between
# releases — e.g. nix.enable/nix.package live in the systemd-pulling
# nix-daemon.nix here, so we re-declare them below). Revisit both on a bump.
{ nixpkgs, cross, busybox, toolchain ? [ ], nixPackage ? cross.nix
, dbusPackage ? null
, extraSystemPackages ? [ ], useSQLiteWAL ? true }:
let
  lib = cross.lib;
  modulesPath = nixpkgs + "/nixos/modules";
  # Upstream's minimal-NixOS evaluator (nixos/lib/eval-config-minimal.nix, via
  # the nixos/lib entry point): lib.evalModules + `class = "nixos"` + the
  # `modulesPath` specialArg. This is the upstream-maintained seam for exactly
  # this curated-module-list shape ("A minimal module list … allows modules to
  # be independently usable, supporting new use cases" — its own doc comment;
  # regular NixOS eval routes through it too), so use it instead of hand-rolling
  # the same call on raw `lib.evalModules`. The `class` stamp additionally
  # rejects a non-NixOS module slipping into the list. Upstream marks the
  # interface experimental; the flake pin insulates us, and the
  # `minimalModules` featureFlag is the documented opt-in (also silences its
  # warning). Upstream provides `modulesPath` (string form) in specialArgs; the
  # local `modulesPath` binding above builds the file paths of the curated list
  # and the utils.nix import below — same store dir.
  nixosLib = import (nixpkgs + "/nixos/lib") {
    inherit lib;
    featureFlags.minimalModules = { };
  };
  result = nixosLib.evalModules {
    specialArgs = { inherit lib; };
    modules = [
      (modulesPath + "/misc/assertions.nix")
      (modulesPath + "/misc/ids.nix")
      (modulesPath + "/system/build.nix")
      (modulesPath + "/system/etc/etc.nix")
      (modulesPath + "/config/system-path.nix")
      (modulesPath + "/config/users-groups.nix")
      (modulesPath + "/config/nix.nix")
      (modulesPath + "/config/shells-environment.nix")
      (modulesPath + "/config/system-environment.nix")
      # CA trust anchors: the real NixOS module bakes the Mozilla root bundle
      # (pkgs.cacert — data-only: native buildcatrust over NSS certdata.txt, so
      # it cross-"builds" trivially) at /etc/ssl/certs/ca-certificates.crt (+ the
      # ca-bundle.crt / pki/tls compat paths). Required since the guest
      # substitutes over real HTTPS (nix-wasm.cachix.org, #82/#167): without it
      # nix's curl has no trust anchors — every narinfo fetch fails "Problem
      # with the SSL CA cert (77)" and nix falls back to a doomed from-source
      # build plan. Nix finds this canonical path by itself
      # (getDefaultSSLCertFile); other openssl consumers get it via the
      # SSL_CERT_FILE/NIX_SSL_CERT_FILE vars below.
      (modulesPath + "/security/ca.nix")

      # Stub: declare the options the curated modules write into but whose
      # DEFINING modules (systemd, initrd, activation) we deliberately exclude.
      # NOT inert — several DEFAULTS are load-bearing: sysusers.enable=false +
      # userborn.enable=false select the static passwd/group branch in
      # users-groups.nix (the behaviour we want, spec §3.2), and wrapperDir must
      # equal upstream's default because system-environment.nix puts it on PATH.
      # Caveat: the `types.attrs`/list stubs (systemd.services, initrd.systemd.*)
      # silently ABSORB writes (no submodule checking) — by design, but it means
      # a future nixpkgs bump that needs one of these honoured fails SILENTLY,
      # not loudly. Only a brand-new (undeclared) option errors at eval. Revisit
      # the stub set on a nixpkgs bump.
      ({ lib, ... }: {
        options.boot.initrd.systemd.enable = lib.mkOption { type = lib.types.bool; default = false; };
        options.boot.initrd.systemd.users = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.boot.initrd.systemd.groups = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.boot.initrd.systemd.contents = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.boot.initrd.systemd.storePaths = lib.mkOption { type = lib.types.listOf lib.types.anything; default = [ ]; };
        options.systemd.services = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.systemd.tmpfiles.rules = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ ]; };
        options.systemd.tmpfiles.settings = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.system.activationScripts = lib.mkOption { type = lib.types.attrs; default = { }; };
        options.systemd.sysusers.enable = lib.mkOption { type = lib.types.bool; default = false; };
        options.services.userborn.enable = lib.mkOption { type = lib.types.bool; default = false; };
        options.security.wrapperDir = lib.mkOption { type = lib.types.path; default = "/run/wrappers/bin"; };
      })

      ({ config, lib, ... }: {
        options.nix.enable = lib.mkOption { type = lib.types.bool; default = true; };
        options.nix.package = lib.mkOption { type = lib.types.package; default = nixPackage; };
        config = {
          _module.args.pkgs = cross;
          _module.args.utils = import (modulesPath + "/../lib/utils.nix") {
            inherit lib config; pkgs = cross;
          };
        };
      })

      # Our config: a minimal NOMMU profile. Guest shell is busybox ash; bash is
      # native in this repo (deps-overlay maps it to buildPackages) so it is NOT
      # a guest binary and must not go in the profile.
      ({ lib, pkgs, ... }: let
        # The guest supports exactly ONE terminal (Ghostty/xterm-256color), and
        # terminfo entries are self-contained (use= refs are resolved into each
        # entry at compile time), so we ship ONLY that entry instead of ncurses'
        # full ~1876-entry DB. Not a stub — the complete, real xterm-256color
        # description; just scoped to what the guest can be. Shrinks the system
        # closure (and its 9p mount) from ~4200 entries to a handful.
        terminfoMin = pkgs.runCommand "terminfo-xterm-256color" { } ''
          mkdir -p $out/share/terminfo/x
          cp ${pkgs.ncurses}/share/terminfo/x/xterm-256color $out/share/terminfo/x/
        '';
        # DejaVu Sans + a minimal fonts.conf + a fontconfig cache built at build
        # time; keyed to the build path so fontconfig rescans once on first FcInit.
        guestFonts = import ./fonts.nix { inherit pkgs; };
        # Compiled GSettings schemas (org.gtk.Settings.*) + hicolor icon theme +
        # the Adwaita Xcursor theme. GTK aborts without the compiled schemas;
        # schemas are compiled with the NATIVE glib-compile-schemas
        # (pkgs.buildPackages.glib). See gtk-assets.nix.
        gtkAssets = import ./gtk-assets.nix { inherit pkgs cross; };
        # autologin: getty's `-l` execs this instead of /bin/login (single-user
        # guest, passwordless root). Shipped as a PROFILE package so it resolves
        # at /run/current-system/sw/bin/autologin (no FHS copy). Shebang /bin/sh
        # = the busybox sh baked in the initramfs (persists run-in-place).
        autologin = pkgs.writeTextFile {
          name = "autologin";
          executable = true;
          destination = "/bin/autologin";
          text = ''
            #!/bin/sh
            exec /run/current-system/sw/bin/login -f root
          '';
        };
      in {
        environment.systemPackages = lib.mkForce ([
          busybox         # patched wasm busybox: init, hush (guest shell), coreutils + getty/login/syslogd applets
          terminfoMin     # terminfo for the one supported terminal
          autologin       # /run/current-system/sw/bin/autologin (inittab references it)
          guestFonts      # DejaVu Sans + fonts.conf + prebuilt fc-cache (M2 text stack)
          gtkAssets       # compiled GSettings schemas + hicolor icon + Adwaita cursor theme (M3b)
          cross.galculator  # M4: GTK3 calculator. In systemPackages (not just the
                            # initramfs extraBins) so its store path — and thus its
                            # $out/share/galculator/ui/*.ui, loaded at runtime from the
                            # hardcoded PACKAGE_UI_DIR — enters the served /nix closure.
          cross.librsvg     # GNOME-games tier: rsvg-convert on PATH (the tier's
                            # headless gate renders a game tileset SVG in-guest);
                            # the games link the .a statically at build.
          cross.gnome-mahjongg  # GNOME games: tile solitaire. systemPackages so its
                                # share/gnome-mahjongg/{themes,maps} ride the closure.
          cross.five-or-more    # GNOME games: Color Lines. share/five-or-more/themes
                                # + its GtkBuilder .ui files ride the closure.
          cross.iagno           # GNOME games: Reversi (sound stubbed). Assets
                                # gresource-embedded; schema rides the closure.
          cross.gnome-mines     # GNOME games: Minesweeper (3.16 — pre
                                # libgnome-games-support). SVG HUD icons now load
                                # via the built-in gdk-pixbuf SVG loader (#146).
          cross.four-in-a-row   # GNOME games: Connect Four (sound stubbed). Its
                                # SVG tileset loads via the gdk-pixbuf SVG loader.
          cross.tali            # GNOME games: Yahtzee dice (SVG via gdk-pixbuf).
          cross.gcalctool   # the classic GNOME calculator (+ gcalccmd console front-
                            # end). Same reason as galculator: its buttons-*.ui panels
                            # load at runtime from the baked UI_DIR store path, and its
                            # org.gnome.gcalctool schema must ride the closure for the
                            # gtk-assets compiled-schema dir (g_settings_new aborts if
                            # the schema is missing).
          cross.l3afpad     # GTK3 text editor (leafpad fork, #122) — the first real
                            # GTK3 productivity app. systemPackages (NOT initramfs
                            # extraBins — the gcalctool tmpfs lesson) so the binary
                            # loads from the evictable squashfs and its window icon
                            # (baked ICONDIR = $out/share/pixmaps) rides the closure.
          cross.xchat       # M-X5 of the XChat/X11 epic: the headline IRC client
                            # (GTK2/X11, userspace/xchat.nix). systemPackages (not
                            # initramfs extraBins) so its own $out/share/pixmaps/
                            # xchat.png + $out/share/applications/xchat.desktop
                            # ride the served closure (same pattern as l3afpad's
                            # baked-ICONDIR icon — XCHATSHAREDIR is this package's
                            # own store path, no pathsToLink entry needed).
          cross.file        # file(1): identify a file's type. libmagic reads its
                            # compiled database from the package's own store path
                            # (share/misc/magic.mgc, baked in at build), so it
                            # needs no pathsToLink entry.
        ] ++ lib.optional (dbusPackage != null) dbusPackage  # One guest session bus for SNI and desktop notifications (MMU/fork only).
          ++ toolchain ++ extraSystemPackages);  # toolchain: nix, ash — on PATH from the closure; extraSystemPackages: guest acceptance programs whose store paths must ride the served closure (dltest's side modules)
        environment.defaultPackages = lib.mkForce [ ];
        environment.variables.TERM = "xterm-256color";
        # The in-guest nixpkgs channel pins and lazily fetches its own nixpkgs
        # source. Do not put `${nixpkgs}` in /etc/set-environment: closureInfo
        # follows that textual store reference and would copy the complete
        # 52k-file source tree into every first-boot seed install.
        # UTF-8 locale: musl has C.UTF-8 built in (no glibcLocales / i18n.* stack,
        # which would pull the wrong libc). This is what busybox ash's
        # CHECK_UNICODE_IN_ENV reads to turn on width-aware line editing. Flows the
        # NixOS-native way: the shells-environment module renders it into
        # /etc/set-environment, which /etc/profile sources below.
        environment.variables.LANG = "C.UTF-8";
        # Link ncurses' terminfo DB into the profile and point ncurses at it, so
        # curses apps (sl, …) find xterm-256color. system.path's default
        # pathsToLink does NOT include /share/terminfo, so add it explicitly.
        # Also link /share/fonts so DejaVu lands at
        # /run/current-system/sw/share/fonts (the guest path in fonts.conf).
        # /share/terminfo + /share/fonts are M2; /share/glib-2.0/schemas and
        # /share/icons are M3b (GTK GSettings schemas + hicolor icon + Adwaita
        # cursor theme).
        environment.pathsToLink = [
          "/share/terminfo"
          "/share/fonts"
          "/share/glib-2.0/schemas"
          "/share/icons"
          "/share/galculator"   # M4: galculator .ui files (profile symlink; the
                                # binary loads them from its own store path directly)
          "/share/gnome-mahjongg" # mahjongg tilesets + maps (profile symlink;
                                  # the binary reads its baked store path)
          "/share/five-or-more"   # five-or-more ball themes + .ui files
          "/share/gnome-mines"    # mines css + interface.ui
          "/share/four-in-a-row"  # four-in-a-row .ui + pixmaps
          "/share/tali"           # tali dice SVGs
          "/share/applications"   # every GUI app's .desktop entry (GNOME
                                  # games, gcalctool, galculator all install
                                  # one) merged at /run/current-system/sw/
                                  # share/applications — the enumeration
                                  # surface for a future launcher/app-menu in
                                  # the pc shell (Name/Icon/Exec, with icons
                                  # already merged via /share/icons above).
          "/share/gcalctool"    # gcalctool buttons-*.ui files (same pattern: the
                                # binary reads its baked UI_DIR store path; the
                                # profile symlink is for discoverability)
        ];
        environment.variables.TERMINFO_DIRS = "/run/current-system/sw/share/terminfo";
        # fontconfig: point at the baked-in conf + cache so FcInit resolves
        # "DejaVu Sans" without a runtime rescan.
        environment.etc."fonts/fonts.conf".source = "${guestFonts}/etc/fonts/fonts.conf";
        environment.variables.FONTCONFIG_FILE = "/etc/fonts/fonts.conf";
        environment.variables.FONTCONFIG_PATH = "/etc/fonts";
        # GTK GSettings: point at the compiled schemas in the system profile so
        # GLib finds org.gtk.Settings.* without a runtime rescan or XDG lookup.
        environment.variables.GSETTINGS_SCHEMA_DIR = "/run/current-system/sw/share/glib-2.0/schemas";
        # XDG_DATA_DIRS: icons + schemas live under the system profile's share/.
        environment.variables.XDG_DATA_DIRS = "/run/current-system/sw/share";
        # Cursor theme: GDK/libwayland-cursor search XCURSOR_PATH for the named
        # theme's cursors/ dir. The guest's default search path (/usr/share/icons,
        # …) is empty, so without this every cursor request fails with
        # "Gdk-Message: Unable to load <name> from the cursor theme". Point it at
        # the Adwaita Xcursor theme baked into gtk-assets (share/icons, already in
        # pathsToLink). XCURSOR_SIZE=24 matches Sommelier's XCURSOR_SIZE_BASE.
        environment.variables.XCURSOR_PATH = "/run/current-system/sw/share/icons";
        environment.variables.XCURSOR_THEME = "Adwaita";
        environment.variables.XCURSOR_SIZE = "24";
        # DISPLAY so an X11 app "just runs" at the prompt — the standing X server
        # is sommelier -X + Xwayland on :1 (init.nix xwaylandLine). Without this
        # a bare `xeyes`/`xchat` fails "Can't open display:" even though the
        # server is up. GDK_USE_XSHM=0 / QT_X11_NO_MITSHM=1: the kernel has no
        # SysV IPC, so MIT-SHM's shmget is ENOSYS and GDK treats that as a fatal
        # X IO error (11) rather than falling back to PutImage. These MUST live
        # here (→ /etc/set-environment → /etc/profile) AND as explicit exports
        # in environment.etc."profile".text below. FORBIDDEN: the host typing
        # `export DISPLAY=…` into an hvc to paper over a missing image line
        # (pc `.claude/rules/linux.md`). A stale published ISO is a
        # publish-linux-channel republish, not a keystroke.
        environment.variables.DISPLAY = ":1";
        environment.variables.DBUS_SESSION_BUS_ADDRESS = lib.mkIf (dbusPackage != null) "unix:path=/tmp/yore-session-bus";
        # dbus-daemon's built-in --session path is /etc/dbus-1/session.conf.
        # This system has no full NixOS D-Bus module to populate that file.
        environment.etc."dbus-1/session.conf" = lib.mkIf (dbusPackage != null) {
          text = ''
            <!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
              "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
            <busconfig>
              <type>session</type>
              <listen>unix:path=/tmp/yore-session-bus</listen>
              <policy context="default">
                <allow send_destination="*"/>
                <allow receive_sender="*"/>
                <allow own="*"/>
              </policy>
            </busconfig>
          '';
        };
        environment.variables.GDK_USE_XSHM = "0";
        environment.variables.QT_X11_NO_MITSHM = "1";

        # TLS trust anchors for everything openssl-linked. security/ca.nix (in
        # the module list above) installs the bundle at the canonical
        # /etc/ssl/certs/ca-certificates.crt; nix.wasm's own default CA lookup
        # (getDefaultSSLCertFile) probes exactly that path, but the cross
        # openssl's compiled-in OPENSSLDIR is its cert-less store path, so any
        # OTHER openssl consumer (a future curl/wget/git install) needs the
        # standard env vars. Flows via /etc/set-environment → /etc/profile like
        # the vars above.
        environment.variables.SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
        environment.variables.NIX_SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";

        users.mutableUsers = false;
        users.users.root = {
          uid = 0;
          # single-user guest: passwordless autologin (Task 4 emits empty pw field)
          shell = "/bin/sh";   # busybox ash, linked by the bootstrap
        };

        # /etc/profile: busybox ash sources it as a login shell. PATH order:
        # the nix user profile (nix-env -iA'd pkgs run by name), the system
        # profile (busybox + the folded toolchain: nix/clang/wasm-ld/cc/make —
        # NO MORE /opt/bin side-mount; the toolchain is just Nix packages here),
        # then the baked initramfs /bin,/sbin. Then source set-environment
        # (TERM, TERMINFO_DIRS) which ash does not auto-source.
        # A colored prompt lives here (not environment.interactiveShellInit): that
        # NixOS option is rendered into the module-generated /etc/profile, but we
        # override /etc/profile with this custom text, so it would never be sourced.
        # busybox ash's FANCY_PROMPT interprets \u\h\w\$ + \[\]-bracketed zero-width
        # color escapes. Root's \$ renders as '#'.
        environment.etc."profile".text = ''
          export PATH=/root/.nix-profile/bin:/run/current-system/sw/bin:/bin:/sbin
          export WAYLAND_DISPLAY=wayland-0
          export XDG_RUNTIME_DIR=/tmp
          export DISPLAY=:1
        '' + lib.optionalString (dbusPackage != null) ''
          export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/yore-session-bus
        '' + ''
          export GDK_USE_XSHM=0
          export QT_X11_NO_MITSHM=1
          [ -r /etc/set-environment ] && . /etc/set-environment
          PS1='\[\033[1;32m\]\u@\h\[\033[0m\]:\[\033[1;34m\]\w\[\033[0m\]\$ '
        '';

        nix.enable = true;
        nix.settings.experimental-features = [ "nix-command" "flakes" ];
        # Exactly like real NixOS: the guest substitutes from a real, signed HTTP
        # binary cache over its OWN TCP/IP — the virtio-net NIC → pc's vnet bridge
        # → the wan0 Wisp uplink → the internet. `nix-wasm.cachix.org` is THIS
        # platform's cache: CI (cachix-action) pushes every wasm32 output to it,
        # and cache.nixos.org carries no wasm32-NOMMU builds, so it is the only
        # useful substituter (a real machine on a custom platform is in the same
        # position — its Cachix IS its cache). The former `file:///nix-cache`
        # substituter (a 9P-served local cache) was the network-less scaffold;
        # with real egress it is retired, so the guest behaves exactly like a real
        # machine — including that installing a package not already in the store
        # needs the network (no offline substitution — same as real NixOS).
        #
        # Requires the wan0 uplink to be up (opt-in in pc's TCP/IP control panel;
        # DNS for `nix-wasm.cachix.org` is forwarded over the uplink by vnet). With
        # it down the store still works offline but substitution fails — again,
        # exactly as a real machine with no network behaves.
        nix.settings.substituters = lib.mkForce [ "https://nix-wasm.cachix.org" ];
        # A real signed cache → real signature checking (nixpkgs' default `true`;
        # the `file://` scaffold turned it off). This is the cache's public key.
        nix.settings.trusted-public-keys = lib.mkForce [
          "nix-wasm.cachix.org-1:UlXbCihIfmQnzcyTQuRutvD0IPVVoHHAoIamxBJZUb0="
        ];
        nix.settings.require-sigs = lib.mkForce true;
        # Force `substitute` ON explicitly (codebutler/yorenix#1). The NEW nix CLI
        # (`nix profile`, `nix build`, …) probes for Internet in src/nix/main.cc and,
        # if it reads no connectivity, sets `useSubstitutes = false` UNLESS it was
        # explicitly overridden — which would silently disable ALL substitution.
        # Pinning it here marks it `overridden` so substitution stays on regardless
        # of what the probe concludes about the (Wisp-tunnelled) link. `nix-env -iA`
        # is a separate entry point that skips that probe (it has its own gap — see
        # always-allow-substitutes below).
        nix.settings.substitute = true;
        # Substitute even derivations marked `allowSubstitutes = false`
        # (codebutler/yorenix#1 follow-up). nixpkgs' TRIVIAL builders —
        # `runCommand` / `writeShellScriptBin` / `writeText`, which is what
        # `guest-cc` / `guest-cxx` are — set `allowSubstitutes = false` +
        # `preferLocalBuild = true`: on a normal machine rebuilding a tiny wrapper
        # locally is cheaper than a network round-trip. But the wasm guest CANNOT
        # build ANYTHING (no fork/exec builder; the deriver's `system` is the x86_64/
        # aarch64 BUILD host, not wasm32) — so `nix-env -iA guest-cc` (which realises
        # the deriver, i.e. a `Built{drvPath}`, and honours `allowSubstitutes`) tried
        # to BUILD the output and died with "platform mismatch … Required: aarch64-
        # linux, Current: wasm32-linux", even though the prebuilt output IS in the
        # cache. (`nix profile install <outPath>` sidestepped it only because an
        # Opaque store-path install never consults `allowSubstitutes`.) This knob
        # makes Nix ignore that attribute and substitute the cached output — the only
        # correct behaviour for a build-incapable guest — so `nix-env -iA guest-cc`
        # and `nix-env -iA guest-clang-wasm32` install from the cache like any other
        # package (fixes the `wrapperless-cc-e2e` install path).
        nix.settings.always-allow-substitutes = true;
        # The MMU profile uses Nix's default WAL mode. NOMMU still returns
        # SQLITE_IOERR from SQLite's WAL-index shared-memory protocol even on
        # direct ramfs, so its caller passes false and Nix uses upstream's
        # supported truncate-journal path. Serialized SQLite mutexing remains
        # enabled in both profiles.
        nix.settings.use-sqlite-wal = useSQLiteWAL;
        nix.settings.sandbox = false;
        # Single-user guest: build/realize as the calling user (root). Empty
        # build-users-group disables build-user isolation — otherwise nix aborts
        # with "build users group 'nixbld' has no members" (there are none, and
        # NOMMU can't sandbox anyway).
        nix.settings.build-users-group = "";
        # wasm has no seccomp; nix's default syscall filter aborts the build
        # without this ("seccomp is not supported on this platform").
        nix.settings.filter-syscalls = false;
        # No remote build hook (#175). The default buildHook is `nix
        # __build-remote`, which nix spawns for EVERY plain local build (even
        # with empty `builders` — DerivationBuildingGoal::tryBuildHook gates
        # only on a non-empty buildHook setting) just so the hook can decline.
        # This guest can never build remotely, so that spawn is pure dead
        # weight: on NOMMU it silently posix_spawn'd a full extra nix exec per
        # build; on the software-MMU real-fork guest it was the first failure
        # in build-from-source-e2e ("unexpected EOF reading a line" from the
        # hook — the fork+exec'd hook child died before speaking the
        # protocol). An empty setting disables the hook entirely, exactly
        # like a real single-machine NixOS with no remote builders; builds go
        # straight to the local derivation goal. (builtin:* builds like
        # nix-env's buildenv were never affected — preferLocalBuild skips the
        # hook, which is why the nix-env install smoke passed while the plain
        # builds failed.)
        nix.settings.build-hook = "";
      })
    ];
  };
in
{ config = result.config; }
