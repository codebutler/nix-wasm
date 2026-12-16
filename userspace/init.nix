# PID 1 inittab for the wasm guest: busybox `init` reads this.
#
# Phase 1 of codebutler/yorenix#93: instead of hardcoding every daemon line in
# one file, each guest service derivation (`userspace/services.nix`) owns its
# own `inittabLines` (and materializes `$out/inittab.d/<NN>-<name>`). This
# module composes the enabled services in deterministic `(order, serviceName)`
# order into `/etc/inittab` for busybox-init.
#
# All profile-managed paths are profile-absolute (/run/current-system/sw/bin)
# so the guest needs NO `busybox --install` and NO FHS-path population.
# Build the inittab by explicit newline-join — do NOT use a `''` block: it
# strips only the COMMON leading indent, so a single misaligned line keeps its
# leading space and busybox then reads the tty id as whitespace.
{ lib ? pkgs.lib, pkgs, services }:
let
  serviceList =
    if builtins.isList services then services
    else builtins.attrValues services;

  enabled = lib.filter (s: s.enable or true) serviceList;

  ordered = lib.sort (a: b:
    let
      oa = a.order or 50;
      ob = b.order or 50;
    in
    if oa != ob then oa < ob
    else (a.serviceName or "") < (b.serviceName or "")
  ) enabled;

  lines = lib.concatMap (s: s.inittabLines or [ ]) ordered;
  text = lib.optionalString (lines != [ ]) (lib.concatStringsSep "\n" lines + "\n");
in
{
  inherit text lines;
  inittab = pkgs.writeText "inittab" text;
}
