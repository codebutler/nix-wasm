# Sixos-style `infuse` + services-as-derivations guest system evaluator.
#
# Phase 1 of codebutler/yorenix#93: replaces the curated NixOS `lib.evalModules`
# closure (and its systemd/initrd/PAM stub options) with pure-Nix `infuse`
# composition over discrete service derivations (`userspace/services.nix`).
#
# Every subsystem (`base`, `caCerts`, `nix`, `syslogd`, `dbus`, `statusNotifier`,
# `fonts`, `gtk`, `sommelierWayland`, `sommelierXwayland`, `x11TrayBridge`,
# `ninepd`, `getty`) is an overridable service derivation producing its own
# `$out/{etc,inittab.d,env.d,activate.d,service.json}` and structured `passthru`.
#
# Profiles (MMU default vs NOMMU) are composed via `.infuse { ... }` (or the
# `infusions` argument), guaranteeing zero drift between `/etc`, `systemPath`,
# `/etc/inittab`, and `/etc/profile` — e.g. disabling `services.dbus` on NOMMU
# atomically removes `guestDbus`, `/etc/dbus-1/session.conf`,
# `DBUS_SESSION_BUS_ADDRESS`, and the `dbus-daemon` respawn entry.
#
# Phase 1 keeps the runtime/init handoff (`busybox-init`) untouched. Phase 2
# (`s6`) can consume the exact same evaluated service set.
{ cross
, busybox
, nixPackage ? cross.nix
, dbusPackage ? null
, extraSystemPackages ? [ ]
, extraPathsToLink ? [ ]
, useSQLiteWAL ? true
, nrConsoles ? 8
, infusions ? [ ]
}:
let
  lib = cross.lib;
  pkgs = cross;
  infuseLib = import ./infuse.nix { inherit lib; };

  baseServices = import ./services.nix {
    inherit
      lib
      pkgs
      cross
      busybox
      nixPackage
      dbusPackage
      extraSystemPackages
      extraPathsToLink
      useSQLiteWAL
      nrConsoles
      ;
  };

  baseSpec = {
    services = baseServices;
    extraEnv = { };
    extraEtc = { };
    extraProfileExports = [ ];
    extraPackages = [ ];
    extraPathsToLink = [ ];
    profilePath = "/root/.nix-profile/bin:/run/current-system/sw/bin:/bin:/sbin";
    # busybox hush/ash FANCY_PROMPT interprets \u\h\w\$ + \[\]-bracketed
    # zero-width color escapes. Root's \$ renders as '#'.
    prompt = "PS1='\\[\\033[1;32m\\]\\u@\\h\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]\\$ '";
  };

  sortServices = list:
    lib.sort (a: b:
      let
        oa = a.order or 50;
        ob = b.order or 50;
      in
      if oa != ob then oa < ob
      else (a.serviceName or "") < (b.serviceName or "")
    ) list;

  renderEnvLine = k: v:
    let
      val =
        if builtins.isList v
        then lib.concatStringsSep ":" (map toString v)
        else toString v;
    in
    ''export ${k}="${val}"'';

  evalSpec = spec:
    let
      # Validate that every entry in `spec.services` is a service derivation.
      validatedServices = lib.mapAttrs (attrName: svc:
        if builtins.isAttrs svc && (svc.isYoreService or false) && lib.isDerivation svc then
          svc
        else
          throw "userspace/system.nix: services.${attrName} is not a Yore service derivation (built with userspace/service.nix)"
      ) spec.services;

      enabledServices = sortServices (
        lib.filter (s: s.enable) (builtins.attrValues validatedServices)
      );

      # ---- System profile (/run/current-system/sw) ---------------------------
      packages =
        (lib.concatMap (s: s.packages) enabledServices)
        ++ spec.extraPackages;

      pathsToLink = lib.unique (
        (lib.concatMap (s: s.pathsToLink) enabledServices)
        ++ spec.extraPathsToLink
      );

      systemPath = pkgs.buildEnv {
        name = "system-path";
        paths = packages;
        inherit pathsToLink;
        ignoreCollisions = true;
        postBuild = ''
          # Remove wrapped binaries; they shouldn't be accessible via PATH.
          if [ -d "$out/bin" ]; then
            find "$out/bin" -maxdepth 1 -name ".*-wrapped" -type l -delete
            find "$out/bin" -maxdepth 1 -name ".*-wrapped_*" -type l -delete
          fi
        '';
      };

      # ---- Environment variables (/etc/set-environment + /etc/profile) -------
      # Fail loud if two enabled services define conflicting values for the same
      # environment variable; `spec.extraEnv` can override or unset (via null).
      serviceEnvOwners = lib.foldl'
        (acc: svc:
          lib.foldl'
            (inner: k:
              let val = svc.env.${k}; in
              if builtins.hasAttr k inner && inner.${k}.value != val then
                throw "userspace/system.nix: conflicting env var '${k}' between services '${inner.${k}.owner}' and '${svc.serviceName}'"
              else
                inner // { ${k} = { value = val; owner = svc.serviceName; }; }
            )
            acc
            (builtins.attrNames svc.env)
        )
        { }
        enabledServices;

      mergedServiceEnv = lib.mapAttrs (_: entry: entry.value) serviceEnvOwners;
      env = lib.filterAttrs (_: v: v != null) (mergedServiceEnv // spec.extraEnv);

      setEnvironmentText = ''
        # DO NOT EDIT -- this file has been generated automatically.

        # Prevent this file from being sourced by child shells.
        export __NIXOS_SET_ENVIRONMENT_DONE=1

        ${lib.concatStringsSep "\n" (lib.mapAttrsToList renderEnvLine env)}
      '';
      setEnvironment = pkgs.writeText "set-environment" setEnvironmentText;

      profileExports =
        (lib.concatMap (s: s.profileExports) enabledServices)
        ++ spec.extraProfileExports;

      profileText = lib.concatStringsSep "\n" (
        [ "export PATH=${spec.profilePath}" ]
        ++ profileExports
        ++ [
          "[ -r /etc/set-environment ] && . /etc/set-environment"
          spec.prompt
        ]
      ) + "\n";
      profile = pkgs.writeText "profile" profileText;

      # ---- Static /etc tree --------------------------------------------------
      # Collect `/etc/<target>` from all enabled services, detecting collisions
      # at eval time. Text entries point into each service derivation's own
      # `${svc}/etc/${target}` so service derivations are real runtime store
      # objects; source entries link directly to `${entry.source}`.
      serviceEtcMap = lib.foldl'
        (acc: svc:
          lib.foldl'
            (inner: target:
              let
                entry = svc.etc.${target};
                resolvedSource =
                  if entry ? source && entry.source != null
                  then "${entry.source}"
                  else "${svc}/etc/${target}";
              in
              if builtins.hasAttr target inner then
                throw "userspace/system.nix: duplicate /etc entry '${target}' defined by services '${inner.${target}.owner}' and '${svc.serviceName}'"
              else
                inner // {
                  ${target} = {
                    source = resolvedSource;
                    owner = svc.serviceName;
                  };
                }
            )
            acc
            (builtins.attrNames svc.etc)
        )
        { }
        enabledServices;

      extraEtcMap = lib.mapAttrs (target: entry:
        let
          hasSource = entry ? source && entry.source != null;
          hasText = entry ? text && entry.text != null;
          safeName = "yore-etc-${lib.replaceStrings [ "/" " " ] [ "-" "-" ] target}";
        in
        if hasSource && hasText then
          throw "userspace/system.nix: extraEtc.'${target}' specifies both `source` and `text`"
        else if hasSource then
          { source = "${entry.source}"; owner = "extraEtc"; }
        else if hasText then
          { source = "${pkgs.writeText safeName entry.text}"; owner = "extraEtc"; }
        else
          throw "userspace/system.nix: extraEtc.'${target}' must specify either `source` or `text`"
      ) spec.extraEtc;

      etcEntries =
        serviceEtcMap
        // {
          "set-environment" = { source = "${setEnvironment}"; owner = "system"; };
          "profile" = { source = "${profile}"; owner = "system"; };
        }
        // extraEtcMap;

      etcCommands = lib.mapAttrsToList (target: entry:
        ''
          mkdir -p "$out/etc/$(dirname ${lib.escapeShellArg target})"
          ln -s ${lib.escapeShellArg entry.source} "$out/etc/"${lib.escapeShellArg target}
        ''
      ) etcEntries;

      etc = pkgs.runCommandLocal "etc"
        {
          passthru.targets = builtins.attrNames etcEntries;
        }
        ''
          set -euo pipefail
          mkdir -p "$out/etc"
          ${lib.concatStringsSep "\n" etcCommands}
        '';

      # ---- Accounts (/etc/passwd + /etc/group) -------------------------------
      mergeAccounts = kind: attr:
        lib.foldl'
          (acc: svc:
            lib.foldl'
              (inner: name:
                let val = svc.${attr}.${name}; in
                if builtins.hasAttr name inner && inner.${name}.value != val then
                  throw "userspace/system.nix: conflicting ${kind} '${name}' between services '${inner.${name}.owner}' and '${svc.serviceName}'"
                else
                  inner // { ${name} = { value = val; owner = svc.serviceName; }; }
              )
              acc
              (builtins.attrNames svc.${attr})
          )
          { }
          enabledServices;

      users = lib.mapAttrs (_: e: e.value) (mergeAccounts "user" "users");
      groups = lib.mapAttrs (_: e: e.value) (mergeAccounts "group" "groups");

      passwdResult = import ./passwd.nix { inherit lib pkgs users groups; };

      # ---- PID 1 inittab + stage-2 activate ----------------------------------
      inittabResult = import ./init.nix {
        inherit lib pkgs;
        services = enabledServices;
      };

      activateResult = import ./activate.nix {
        inherit lib pkgs;
        services = enabledServices;
      };
    in
    {
      inherit
        spec
        enabledServices
        packages
        pathsToLink
        systemPath
        env
        setEnvironment
        setEnvironmentText
        profile
        profileText
        etc
        etcEntries
        users
        groups
        ;
      services = validatedServices;
      passwd = passwdResult.passwd;
      group = passwdResult.group;
      passwdText = passwdResult.passwdText;
      groupText = passwdResult.groupText;
      inittab = inittabResult.inittab;
      inittabText = inittabResult.text;
      activate = activateResult.activate;
      activateText = activateResult.text;

      # Sixos-style chainable infusion: derive a new evaluated system from this
      # one (e.g. `wasmSystem = wasmSystemFork.infuse nommuInfusion;`).
      infuse = infusion: evalSpec (infuseLib.infuse spec infusion);
      infuseAll = moreInfusions: evalSpec (infuseLib.infuseAll spec moreInfusions);
    };
in
evalSpec (infuseLib.infuseAll baseSpec infusions)
