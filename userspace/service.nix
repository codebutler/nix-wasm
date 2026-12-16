# userspace/service.nix — sixos-style service-as-derivation constructor.
#
# Phase 1 of codebutler/yorenix#93: every guest subsystem and daemon is a
# first-class, overridable Nix derivation whose store output carries its own
# standardized runtime contributions:
#
#   $out/
#     service.json          # structured manifest for inspection / future s6 tooling
#     etc/<target>          # files or symlinks contributed to /etc
#     inittab.d/<NN>-<name> # busybox-init respawn/action lines (Phase 1 runtime)
#     env.d/<NN>-<name>     # shell exports contributed to /etc/set-environment
#     activate.d/<NN>-<name># shell hook run during $sys/activate
#
# Structured `passthru` mirrors the same contributions for pure-Nix composition
# by `userspace/system.nix`, `userspace/init.nix`, `userspace/activate.nix`, and
# `userspace/passwd.nix` — and for Phase 2 (`s6`) to consume without changing
# the eval layer.
#
# Wrapped in `lib.makeOverridable` so `userspace/infuse.nix` can transform any
# service's inputs via `__input` and its derivation attrs via `__output`.
#
# When `enable = false`, the service emits empty contributions in `passthru` and
# only `service.json` in `$out` — and `system.nix` filters disabled services out
# before building `etc`, `systemPath`, `inittab`, and `activate`, guaranteeing
# zero closure leakage from disabled services (e.g. `guestDbus` on NOMMU).
{ lib, pkgs }:
let
  padOrder = n:
    let s = toString n;
    in if builtins.stringLength s == 1 then "0" + s else s;

  renderEnvLine = k: v:
    let
      val =
        if builtins.isList v
        then lib.concatStringsSep ":" (map toString v)
        else toString v;
    in
    ''export ${k}="${val}"'';

  mkServiceRaw =
    { name
    , enable ? true
    , order ? 50
    , description ? ""
    , packages ? [ ]
    , pathsToLink ? [ ]
    , etc ? { }
    , env ? { }
    , profileExports ? [ ]
    , inittabLines ? [ ]
    , activationSnippet ? ""
    , users ? { }
    , groups ? { }
    }:
    let
      prefix = "${padOrder order}-${name}";

      validatedEtc = lib.mapAttrs (target: entry:
        let
          hasSource = entry ? source && entry.source != null;
          hasText = entry ? text && entry.text != null;
        in
        if hasSource && hasText then
          throw "userspace/service.nix: service '${name}' etc entry '${target}' specifies both `source` and `text`"
        else if !hasSource && !hasText then
          throw "userspace/service.nix: service '${name}' etc entry '${target}' must specify either `source` or `text`"
        else
          entry
      ) etc;

      cleanEnv = lib.filterAttrs (_: v: v != null) env;

      textEtcNames = builtins.attrNames (
        lib.filterAttrs (_: e: e ? text && e.text != null) validatedEtc
      );
      sourceEtcNames = builtins.attrNames (
        lib.filterAttrs (_: e: e ? source && e.source != null) validatedEtc
      );

      # Materialize text entries via writeText and COPY their bytes into $out/etc
      # so the temporary writeText store path is build-time only (never pulled into
      # the guest seed closure) and there are zero shell-escaping hazards.
      etcTextCommands = map (target:
        let
          safeName = "yore-svc-${name}-${lib.replaceStrings [ "/" " " ] [ "-" "-" ] target}";
          srcFile = pkgs.writeText safeName validatedEtc.${target}.text;
        in
        ''
          mkdir -p "$out/etc/$(dirname ${lib.escapeShellArg target})"
          cp ${lib.escapeShellArg "${srcFile}"} "$out/etc/"${lib.escapeShellArg target}
        ''
      ) textEtcNames;

      etcSourceCommands = map (target:
        ''
          mkdir -p "$out/etc/$(dirname ${lib.escapeShellArg target})"
          ln -s ${lib.escapeShellArg "${validatedEtc.${target}.source}"} "$out/etc/"${lib.escapeShellArg target}
        ''
      ) sourceEtcNames;

      inittabText = lib.optionalString (inittabLines != [ ])
        (lib.concatStringsSep "\n" inittabLines + "\n");
      inittabFile = pkgs.writeText "yore-inittab-${name}" inittabText;

      envLines = lib.mapAttrsToList renderEnvLine cleanEnv;
      envText = lib.optionalString (envLines != [ ])
        (lib.concatStringsSep "\n" envLines + "\n");
      envFile = pkgs.writeText "yore-env-${name}" envText;

      activateFile = pkgs.writeText "yore-activate-${name}" (activationSnippet + "\n");

      manifestJson = builtins.toJSON {
        inherit name enable order description;
        etc = if enable then builtins.attrNames validatedEtc else [ ];
        env = if enable then builtins.attrNames cleanEnv else [ ];
        hasInittab = enable && inittabLines != [ ];
        hasActivate = enable && activationSnippet != "";
        users = if enable then builtins.attrNames users else [ ];
        groups = if enable then builtins.attrNames groups else [ ];
      };
      manifestFile = pkgs.writeText "yore-service-${name}.json" (manifestJson + "\n");
    in
    pkgs.runCommandLocal "yore-service-${name}"
      {
        passthru = {
          isYoreService = true;
          serviceName = name;
          inherit enable order description;
          packages = if enable then packages else [ ];
          pathsToLink = if enable then pathsToLink else [ ];
          etc = if enable then validatedEtc else { };
          env = if enable then cleanEnv else { };
          profileExports = if enable then profileExports else [ ];
          inittabLines = if enable then inittabLines else [ ];
          activationSnippet = if enable then activationSnippet else "";
          users = if enable then users else { };
          groups = if enable then groups else { };
        };
      }
      ''
        set -euo pipefail
        mkdir -p "$out"
        cp ${lib.escapeShellArg "${manifestFile}"} "$out/service.json"
        ${lib.optionalString enable ''
          ${lib.concatStringsSep "\n" etcTextCommands}
          ${lib.concatStringsSep "\n" etcSourceCommands}
          ${lib.optionalString (inittabLines != [ ]) ''
            mkdir -p "$out/inittab.d"
            cp ${lib.escapeShellArg "${inittabFile}"} "$out/inittab.d/"${lib.escapeShellArg prefix}
          ''}
          ${lib.optionalString (envLines != [ ]) ''
            mkdir -p "$out/env.d"
            cp ${lib.escapeShellArg "${envFile}"} "$out/env.d/"${lib.escapeShellArg prefix}
          ''}
          ${lib.optionalString (activationSnippet != "") ''
            mkdir -p "$out/activate.d"
            cp ${lib.escapeShellArg "${activateFile}"} "$out/activate.d/"${lib.escapeShellArg prefix}
          ''}
        ''}
      '';
in
lib.makeOverridable mkServiceRaw
