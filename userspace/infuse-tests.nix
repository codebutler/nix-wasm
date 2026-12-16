# userspace/infuse-tests.nix — pure-Nix evaluation tests for Phase 1 of
# codebutler/yorenix#93 (sixos-style `infuse` + services-as-derivations).
#
# Every assertion runs at Nix evaluation time (no wasm builds required) and
# outputs a tiny summary file when all checks pass. Wired into
# `checks.<system>.userspace-infuse-eval`.
{ pkgs
, cross
, nixpkgs
, wasmSystem
, wasmSystemFork
, wasmToplevel
, wasmToplevelFork
, guestDbus
, wasmAsh
, wasmBusybox
, wasmBusyboxFork
, nixWasmClean
, nixWasmForkClean
, sharedAppPackages
}:
let
  lib = cross.lib;
  infuseLib = import ./infuse.nix { inherit lib; };
  inherit (infuseLib) infuse infuseAll compose;
  mkService = import ./service.nix { inherit lib; pkgs = cross; };

  assertEq = name: actual: expected:
    if actual == expected then
      name
    else
      throw "infuse-tests: assertion '${name}' failed:\n  expected: ${builtins.toJSON expected}\n  actual:   ${builtins.toJSON actual}";

  assertTrue = name: cond:
    if cond then
      name
    else
      throw "infuse-tests: assertion '${name}' failed (expected true)";

  assertThrows = name: expr:
    if !(builtins.tryEval (builtins.deepSeq expr true)).success then
      name
    else
      throw "infuse-tests: assertion '${name}' failed (expected evaluation error, but succeeded)";

  hasSubstr = needle: haystack: lib.hasInfix needle haystack;
  hasPkg = target: list: builtins.any (p: p.drvPath == target.drvPath) list;

  # ---- 1. Pure-Nix `infuse` combinator unit tests ----------------------------
  sampleOverridable = lib.makeOverridable
    ({ pkgs, label ? "orig", tags ? [ "a" ], nested ? { x = 1; y = 2; } }:
      pkgs.runCommandLocal "infuse-test-${label}"
        {
          passthru = { inherit label tags nested; };
        }
        "mkdir -p $out"
    )
    { inherit pkgs; label = "orig"; tags = [ "a" ]; nested = { x = 1; y = 2; }; };

  infusedDrv = infuse sampleOverridable {
    __input = {
      label.__assign = "updated";
      tags.__append = [ "b" ];
      nested.x = n: n + 10;
    };
    __output.passthru.extra.__assign = "from-output";
  };

  infusedDrvFnOutput = infuse sampleOverridable {
    __output = _final: prev: {
      passthru = prev.passthru // { fromFn = true; };
    };
  };

  combinatorChecks = [
    (assertEq "null-noop"
      (infuse { a = 1; } null)
      { a = 1; })

    (assertEq "null-missing-stays-absent"
      (infuse { a = 1; } { b = null; })
      { a = 1; })

    (assertEq "fn-transform"
      (infuse { n = 4; s = "hi"; } { n = x: x * 3; s = s: s + "!"; })
      { n = 12; s = "hi!"; })

    (assertEq "assign-replace-and-autovivify"
      (infuse { a = 1; } { a.__assign = 2; b.c.__assign = "created"; })
      { a = 2; b = { c = "created"; }; })

    (assertEq "default-preserves-existing-falsy"
      (infuse { a = false; b = 0; c = ""; d = null; } {
        a.__default = true;
        b.__default = 99;
        c.__default = "fallback";
        d.__default = "filled-null";
        e.__default = "filled-missing";
      })
      { a = false; b = 0; c = ""; d = "filled-null"; e = "filled-missing"; })

    (assertEq "append-prepend-list"
      (infuse { xs = [ 2 ]; } { xs = { __prepend = [ 1 ]; __append = [ 3 ]; }; })
      { xs = [ 1 2 3 ]; })

    (assertEq "append-prepend-string"
      (infuse { s = "mid"; } { s = { __prepend = "pre-"; __append = "-post"; }; })
      { s = "pre-mid-post"; })

    (assertEq "append-prepend-attrs"
      (infuse { m = { b = 2; }; } { m = { __prepend = { a = 1; b = 0; }; __append = { c = 3; }; }; })
      { m = { a = 1; b = 2; c = 3; }; })

    (assertEq "default-then-append-missing"
      (infuse { } { xs = { __default = [ 1 ]; __append = [ 2 ]; }; })
      { xs = [ 1 2 ]; })

    (assertEq "delete-existing-and-missing-and-false"
      (infuse { a = 1; b = 2; c = 3; } {
        a.__delete = true;
        b.__delete = false;
        missingKey.__delete = true;
      })
      { b = 2; c = 3; })

    (assertEq "map-list"
      (infuse { xs = [ 1 2 3 ]; } { xs.__map = x: x * 2; })
      { xs = [ 2 4 6 ]; })

    (assertEq "map-attrs"
      (infuse { m = { a = 1; b = 2; }; } { m.__map = x: x + 10; })
      { m = { a = 11; b = 12; }; })

    (assertEq "infuseAll-compose-order"
      (compose [
        { n = x: x + 1; }
        { n = x: x * 10; }
      ] { n = 2; })
      { n = 30; })

    (assertEq "input-and-output-on-derivation-label" infusedDrv.label "updated")
    (assertEq "input-and-output-on-derivation-tags" infusedDrv.tags [ "a" "b" ])
    (assertEq "input-and-output-on-derivation-nested" infusedDrv.nested { x = 11; y = 2; })
    (assertEq "input-and-output-on-derivation-extra" infusedDrv.extra "from-output")
    (assertTrue "output-fn-on-derivation" infusedDrvFnOutput.fromFn)

    # Error-handling assertions (must fail loud)
    (assertThrows "reject-unknown-directive"
      (infuse { a = 1; } { __bogus = 1; }))
    (assertThrows "reject-bare-scalar"
      (infuse { a = 1; } { a = 2; }))
    (assertThrows "reject-bare-derivation"
      (infuse { } { d = sampleOverridable; }))
    (assertThrows "reject-fn-on-missing"
      (infuse { a = 1; } { missingKey = x: x + 1; }))
    (assertThrows "reject-assign-and-default"
      (infuse { a = 1; } { a = { __assign = 2; __default = 3; }; }))
    (assertThrows "reject-delete-with-fields"
      (infuse { a = { x = 1; }; } { a = { __delete = true; x.__assign = 2; }; }))
    (assertThrows "reject-root-delete"
      (infuse { a = 1; } { __delete = true; }))
    (assertThrows "reject-descend-into-scalar"
      (infuse { a = 1; } { a.b.__assign = 2; }))
    (assertThrows "reject-descend-into-derivation"
      (infuse { d = sampleOverridable; } { d.label.__assign = "bad"; }))
  ];

  # ---- 2. Service-as-derivation composition & mutation tests -----------------
  fourConsoleSys = wasmSystemFork.infuse {
    services.getty.__input.nrConsoles.__assign = 4;
  };

  customSvc = mkService {
    name = "custom-probe";
    order = 75;
    etc."custom/probe.conf".text = "probe=ok\n";
    env.CUSTOM_PROBE = "enabled";
    inittabLines = [ "::respawn:/bin/sh -c 'true; sleep 5'" ];
    activationSnippet = "mkdir -p /run/custom-probe";
  };

  customSys = wasmSystemFork.infuse {
    services.customProbe.__assign = customSvc;
  };

  collidingSvc = mkService {
    name = "etc-collider";
    order = 76;
    etc."nix/nix.conf".text = "conflict = true\n";
  };

  collidingSys = wasmSystemFork.infuse {
    services.collider.__assign = collidingSvc;
  };

  badGroupSys = wasmSystemFork.infuse {
    services.base.__input.users.ghost.__assign = {
      name = "ghost";
      uid = 1234;
      group = "nonexistent-group";
      description = "Broken user";
      home = "/var/empty";
      shell = "/bin/sh";
    };
  };

  serviceChecks = [
    (assertTrue "all-mmu-services-are-derivations"
      (lib.all (s: lib.isDerivation s && (s.isYoreService or false))
        (builtins.attrValues wasmSystemFork.services)))

    (assertTrue "all-nommu-services-are-derivations"
      (lib.all (s: lib.isDerivation s && (s.isYoreService or false))
        (builtins.attrValues wasmSystem.services)))

    (assertTrue "infuse-getty-4-consoles-has-hvc3"
      (hasSubstr "hvc3::respawn:" fourConsoleSys.inittabText))

    (assertTrue "infuse-getty-4-consoles-omits-hvc4"
      (!(hasSubstr "hvc4::respawn:" fourConsoleSys.inittabText)))

    (assertTrue "original-system-unchanged-still-has-hvc7"
      (hasSubstr "hvc7::respawn:" wasmSystemFork.inittabText))

    (assertTrue "custom-service-adds-etc"
      (builtins.hasAttr "custom/probe.conf" customSys.etcEntries))

    (assertEq "custom-service-adds-env"
      customSys.env.CUSTOM_PROBE "enabled")

    (assertTrue "custom-service-adds-inittab"
      (hasSubstr "::respawn:/bin/sh -c 'true; sleep 5'" customSys.inittabText))

    (assertTrue "custom-service-adds-activate-hook"
      (hasSubstr "mkdir -p /run/custom-probe" customSys.activateText))

    (assertThrows "duplicate-etc-fails-loud"
      (builtins.deepSeq collidingSys.etcEntries true))

    (assertThrows "undefined-passwd-group-fails-loud"
      (builtins.deepSeq badGroupSys.passwdText true))
  ];

  # ---- 3. MMU vs NOMMU behavioral parity & spawn-contract isolation ----------
  mmuNixConf = wasmSystemFork.services.nix.etc."nix/nix.conf".text;
  nommuNixConf = wasmSystem.services.nix.etc."nix/nix.conf".text;

  requiredCommonEtc = [
    "nix/nix.conf"
    "fonts/fonts.conf"
    "ssl/certs/ca-certificates.crt"
    "ssl/certs/ca-bundle.crt"
    "pki/tls/certs/ca-bundle.crt"
    "ssl/trust-source"
    "shells"
    "set-environment"
    "profile"
  ];

  requiredCommonEnv = {
    TERM = "xterm-256color";
    LANG = "C.UTF-8";
    TERMINFO_DIRS = "/run/current-system/sw/share/terminfo";
    FONTCONFIG_FILE = "/etc/fonts/fonts.conf";
    FONTCONFIG_PATH = "/etc/fonts";
    GSETTINGS_SCHEMA_DIR = "/run/current-system/sw/share/glib-2.0/schemas";
    XDG_DATA_DIRS = "/run/current-system/sw/share";
    XCURSOR_PATH = "/run/current-system/sw/share/icons";
    XCURSOR_THEME = "Adwaita";
    XCURSOR_SIZE = "24";
    DISPLAY = ":1";
    GDK_USE_XSHM = "0";
    QT_X11_NO_MITSHM = "1";
    SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
    NIX_SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
  };

  profileChecks = [
    # MMU profile: dbus enabled, guestDbus present, WAL true, no wasmAsh
    (assertTrue "mmu-dbus-enabled" wasmSystemFork.services.dbus.enable)
    (assertTrue "mmu-status-notifier-enabled" wasmSystemFork.services.statusNotifier.enable)
    (assertTrue "mmu-has-guestDbus" (hasPkg guestDbus wasmSystemFork.packages))
    (assertTrue "mmu-has-busybox-fork" (hasPkg wasmBusyboxFork wasmSystemFork.packages))
    (assertTrue "mmu-has-nix-fork" (hasPkg nixWasmForkClean wasmSystemFork.packages))
    (assertTrue "mmu-omits-wasmAsh" (!(hasPkg wasmAsh wasmSystemFork.packages)))
    (assertTrue "mmu-has-dbus-session-conf"
      (builtins.hasAttr "dbus-1/session.conf" wasmSystemFork.etcEntries))
    (assertEq "mmu-has-dbus-env"
      wasmSystemFork.env.DBUS_SESSION_BUS_ADDRESS "unix:path=/tmp/yore-session-bus")
    (assertTrue "mmu-profile-exports-dbus"
      (hasSubstr "export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/yore-session-bus" wasmSystemFork.profileText))
    (assertTrue "mmu-inittab-has-dbus-daemon"
      (hasSubstr "dbus-daemon --session --nofork --address=unix:path=/tmp/yore-session-bus" wasmSystemFork.inittabText))
    (assertTrue "mmu-inittab-has-status-notifier"
      (hasSubstr "guest-status-notifier" wasmSystemFork.inittabText))
    (assertTrue "mmu-nix-conf-wal-true"
      (hasSubstr "use-sqlite-wal = true" mmuNixConf))
    (assertEq "mmu-toplevel-processModel" wasmToplevelFork.processModel "mmu-fork")
    (assertEq "mmu-toplevel-bootMode" wasmToplevelFork.bootMode "mmu")

    # NOMMU profile: dbus disabled, guestDbus strictly excluded, WAL false, has wasmAsh
    (assertTrue "nommu-dbus-disabled" (!wasmSystem.services.dbus.enable))
    (assertTrue "nommu-status-notifier-disabled" (!wasmSystem.services.statusNotifier.enable))
    (assertEq "nommu-dbus-service-empty-packages" wasmSystem.services.dbus.packages [ ])
    (assertTrue "nommu-excludes-guestDbus" (!(hasPkg guestDbus wasmSystem.packages)))
    (assertTrue "nommu-has-busybox-nommu" (hasPkg wasmBusybox wasmSystem.packages))
    (assertTrue "nommu-has-nix-nommu" (hasPkg nixWasmClean wasmSystem.packages))
    (assertTrue "nommu-has-wasmAsh" (hasPkg wasmAsh wasmSystem.packages))
    (assertTrue "nommu-omits-dbus-session-conf"
      (!(builtins.hasAttr "dbus-1/session.conf" wasmSystem.etcEntries)))
    (assertTrue "nommu-omits-dbus-env"
      (!(builtins.hasAttr "DBUS_SESSION_BUS_ADDRESS" wasmSystem.env)))
    (assertTrue "nommu-profile-omits-dbus"
      (!(hasSubstr "DBUS_SESSION_BUS_ADDRESS" wasmSystem.profileText)))
    (assertTrue "nommu-inittab-omits-dbus-daemon"
      (!(hasSubstr "dbus-daemon" wasmSystem.inittabText)))
    (assertTrue "nommu-inittab-omits-status-notifier"
      (!(hasSubstr "guest-status-notifier" wasmSystem.inittabText)))
    (assertTrue "nommu-nix-conf-wal-false"
      (hasSubstr "use-sqlite-wal = false" nommuNixConf))
    (assertEq "nommu-toplevel-processModel" wasmToplevel.processModel "nommu-spawn")
    (assertEq "nommu-toplevel-bootMode" wasmToplevel.bootMode "nommu")

    # Shared invariants across BOTH profiles
    (assertTrue "mmu-has-all-common-etc"
      (lib.all (t: builtins.hasAttr t wasmSystemFork.etcEntries) requiredCommonEtc))
    (assertTrue "nommu-has-all-common-etc"
      (lib.all (t: builtins.hasAttr t wasmSystem.etcEntries) requiredCommonEtc))

    (assertTrue "mmu-has-all-common-env"
      (lib.all (k: wasmSystemFork.env.${k} == requiredCommonEnv.${k})
        (builtins.attrNames requiredCommonEnv)))
    (assertTrue "nommu-has-all-common-env"
      (lib.all (k: wasmSystem.env.${k} == requiredCommonEnv.${k})
        (builtins.attrNames requiredCommonEnv)))

    (assertTrue "mmu-has-all-shared-apps"
      (lib.all (p: hasPkg p wasmSystemFork.packages) sharedAppPackages))
    (assertTrue "nommu-has-all-shared-apps"
      (lib.all (p: hasPkg p wasmSystem.packages) sharedAppPackages))

    (assertTrue "inittab-has-all-core-daemons-and-8-consoles"
      (lib.all (needle:
        (hasSubstr needle wasmSystemFork.inittabText)
        && (hasSubstr needle wasmSystem.inittabText)
      ) [
        "syslogd -n -O /var/log/messages -s 16 -b 1"
        "/bin/sommelier --parent"
        "/bin/sommelier -X --x-display=1"
        "x11-tray-bridge"
        "/bin/ninepd"
        "hvc0::respawn:"
        "hvc7::respawn:"
      ]))

    (assertTrue "nix-conf-common-settings"
      (lib.all (needle:
        (hasSubstr needle mmuNixConf) && (hasSubstr needle nommuNixConf)
      ) [
        "experimental-features = nix-command flakes"
        "substituters = https://nix-wasm.cachix.org"
        "trusted-public-keys = nix-wasm.cachix.org-1:UlXbCihIfmQnzcyTQuRutvD0IPVVoHHAoIamxBJZUb0="
        "require-sigs = true"
        "substitute = true"
        "always-allow-substitutes = true"
        "sandbox = false"
        "build-users-group = "
        "filter-syscalls = false"
        "build-hook = "
      ]))

    (assertTrue "passwd-has-root-and-nobody"
      ((hasSubstr "root::0:0:System administrator:/root:/bin/sh" wasmSystemFork.passwdText)
       && (hasSubstr "nobody::65534:65534:" wasmSystemFork.passwdText)
       && (wasmSystemFork.passwdText == wasmSystem.passwdText)))

    (assertTrue "group-has-standard-gids"
      ((hasSubstr "root:x:0:" wasmSystemFork.groupText)
       && (hasSubstr "tty:x:3:" wasmSystemFork.groupText)
       && (hasSubstr "utmp:x:29:" wasmSystemFork.groupText)
       && (hasSubstr "nixbld:x:30000:" wasmSystemFork.groupText)
       && (hasSubstr "nogroup:x:65534:" wasmSystemFork.groupText)
       && (wasmSystemFork.groupText == wasmSystem.groupText)))

    (assertTrue "activate-busybox-hush-safe"
      (let
        activateCode = lib.concatStringsSep "\n" (
          builtins.filter
            (l: !(lib.hasPrefix "#" (lib.strings.trim l)))
            (lib.splitString "\n" wasmSystemFork.activateText)
        );
       in
       (lib.hasPrefix "#!/bin/sh\n" wasmSystemFork.activateText)
       && (hasSubstr "\nset -e\n" wasmSystemFork.activateText)
       && (!(hasSubstr "set -u" activateCode))
       && (!(hasSubstr "set -eu" activateCode))
       && (hasSubstr "ln -sfn \"$sys\" /run/current-system" activateCode)
       && (hasSubstr "ln -sfn \"$sys/etc\" /etc/static" activateCode)
       && (hasSubstr "/var/run/utmp" activateCode)
       && (hasSubstr "yore-bootloader" activateCode)))

    (assertTrue "set-environment-no-nixpkgs-leak"
      ((hasSubstr "export __NIXOS_SET_ENVIRONMENT_DONE=1" wasmSystemFork.setEnvironmentText)
       && (!(hasSubstr (builtins.unsafeDiscardStringContext nixpkgs.outPath) wasmSystemFork.setEnvironmentText))
       && (!(hasSubstr (builtins.unsafeDiscardStringContext nixpkgs.outPath) wasmSystem.setEnvironmentText))))
  ];

  allPassed = combinatorChecks ++ serviceChecks ++ profileChecks;
in
builtins.deepSeq allPassed (
  pkgs.writeText "userspace-infuse-eval-check" (
    "PASS (${toString (builtins.length allPassed)} checks)\n"
    + lib.concatStringsSep "\n" allPassed
    + "\n"
  )
)
