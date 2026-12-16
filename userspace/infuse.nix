# userspace/infuse.nix — pure-Nix sixos-style `infuse` combinator.
#
# Phase 1 of codebutler/yorenix#93: replaces the curated NixOS `lib.evalModules`
# closure with explicit, bottom-up, pure-Nix config/service composition modeled
# on amjoseph's `infuse.nix` (used by sixos).
#
# Self-contained (zero flake input / zero network fetch / works offline).
#
# Semantics of `infuse target infusion`:
#   - `null`          : no-op (leaves `target` untouched; does not create missing keys)
#   - function `f`    : applies `f target` (throws if `target` is missing)
#   - attrset         : applies directives (keys prefixed with `"__"`) in a fixed,
#                       predictable order, then recurses into ordinary attr fields:
#       * `__delete`  : `true` removes the attribute from its parent attrset
#                       (`false` is a no-op; cannot combine `true` with other keys)
#       * `__assign`  : replaces `target` (or creates a missing attribute)
#       * `__default` : sets value only if `target` is missing or `null`
#       * `__prepend` : prepends to a list, string, or attrset
#       * `__append`  : appends to a list, string, or attrset
#       * `__input`   : infuses an overridable value's `.override` arguments
#       * `__output`  : infuses a derivation's `.overrideAttrs` attributes
#       * `__map`     : maps an infusion over every element of a list or every
#                       value of an attrset
#       * `<field>`   : descends recursively into `target.<field>` (auto-vivifies
#                       `{}` when missing so nested `__assign` / `__default` work)
#
# Safety guarantees (fail loud with full attribute path):
#   - Bare scalars, lists, paths, and derivations are rejected as infusion values
#     (wrap literal replacements in `{ __assign = ...; }` or `{ __default = ...; }`).
#   - Unknown `__*` directives throw immediately rather than silently creating keys.
#   - Conflicting directives (`__assign` + `__default`, or `__delete = true` + others)
#     throw immediately.
{ lib }:
let
  # Internal sentinels — distinguish absent keys from explicit `null`, and mark
  # attributes scheduled for deletion by `__delete = true`.
  missing = { __infuseMissing = true; };
  deleted = { __infuseDeleted = true; };

  isMissing = v: builtins.isAttrs v && (v.__infuseMissing or false);
  isDeleted = v: builtins.isAttrs v && (v.__infuseDeleted or false);
  isPlainAttrs = v: builtins.isAttrs v && !(lib.isDerivation v);

  knownDirectives = [
    "__assign"
    "__default"
    "__prepend"
    "__append"
    "__input"
    "__output"
    "__map"
    "__delete"
  ];

  formatPath = path:
    if path == [ ] then "<root>"
    else lib.concatStringsSep "." path;

  concatOrdered = op: path: lhs: rhs:
    if builtins.isList lhs && builtins.isList rhs then
      lhs ++ rhs
    else if builtins.isString lhs && builtins.isString rhs then
      lhs + rhs
    else if isPlainAttrs lhs && isPlainAttrs rhs then
      lhs // rhs
    else
      throw "infuse: ${op} at '${formatPath path}' cannot combine ${builtins.typeOf lhs} with ${builtins.typeOf rhs}";

  applyInput = path: cur: inInf:
    if isMissing cur || !(builtins.isAttrs cur) || !(cur ? override) then
      throw "infuse: __input at '${formatPath path}' requires an overridable target with `.override`"
    else
      cur.override (old: infuseAt (path ++ [ "__input" ]) old inInf);

  applyOutput = path: cur: outInf:
    if isMissing cur || !(builtins.isAttrs cur) || !(cur ? overrideAttrs) then
      throw "infuse: __output at '${formatPath path}' requires a derivation target with `.overrideAttrs`"
    else if builtins.isFunction outInf then
      cur.overrideAttrs outInf
    else if isPlainAttrs outInf then
      cur.overrideAttrs (_final: prev:
        let
          outPath = path ++ [ "__output" ];
          infused = infuseAt outPath prev outInf;
          outNames = builtins.attrNames outInf;
          hasDirectives = builtins.any (k: lib.hasPrefix "__" k) outNames;
        in
        if hasDirectives then
          infused
        else
          # Return only the touched keys as a minimal delta for mkDerivation.overrideAttrs.
          builtins.listToAttrs (
            lib.concatMap (k:
              if builtins.hasAttr k infused
              then [ { name = k; value = infused.${k}; } ]
              else [ ]
            ) outNames
          )
      )
    else
      throw "infuse: __output at '${formatPath path}' must be a function or plain attrset";

  applyMap = path: cur: mapInf:
    if isMissing cur then
      throw "infuse: __map at '${formatPath path}' cannot run on a missing attribute"
    else if builtins.isList cur then
      map (elem: infuseAt (path ++ [ "<elem>" ]) elem mapInf) cur
    else if isPlainAttrs cur then
      builtins.mapAttrs (k: v: infuseAt (path ++ [ k ]) v mapInf) cur
    else
      throw "infuse: __map at '${formatPath path}' requires a list or plain attrset, got ${builtins.typeOf cur}";

  infuseFields = path: cur: fields:
    let
      base =
        if isMissing cur then { }
        else if isPlainAttrs cur then cur
        else
          throw "infuse: cannot descend into ${if lib.isDerivation cur then "derivation" else builtins.typeOf cur} at '${formatPath path}' (use __input or __output for derivations)";
    in
    lib.foldl'
      (acc: k:
        let
          oldVal = if builtins.hasAttr k base then base.${k} else missing;
          newVal = infuseAt (path ++ [ k ]) oldVal fields.${k};
        in
        if isDeleted newVal then
          builtins.removeAttrs acc [ k ]
        else if isMissing newVal then
          acc
        else
          acc // { ${k} = newVal; }
      )
      base
      (builtins.attrNames fields);

  infuseAttrs = path: target: infusion:
    let
      allKeys = builtins.attrNames infusion;
      directiveKeys = builtins.filter (lib.hasPrefix "__") allKeys;
      fieldKeys = builtins.filter (k: !(lib.hasPrefix "__" k)) allKeys;

      unknownDirectives = builtins.filter (k: !(builtins.elem k knownDirectives)) directiveKeys;
      checkUnknown =
        if unknownDirectives != [ ] then
          throw "infuse: unknown directive(s) ${lib.concatStringsSep ", " unknownDirectives} at '${formatPath path}'"
        else
          true;

      directives = builtins.listToAttrs (map (k: { name = k; value = infusion.${k}; }) directiveKeys);
      fields = builtins.listToAttrs (map (k: { name = k; value = infusion.${k}; }) fieldKeys);

      hasDelete = directives ? __delete;
      deleteActive = hasDelete && (
        if builtins.isBool directives.__delete then
          directives.__delete
        else
          throw "infuse: __delete at '${formatPath path}' must be a boolean"
      );

      checkDeleteExclusive =
        if deleteActive && (builtins.length directiveKeys > 1 || fieldKeys != [ ]) then
          throw "infuse: __delete = true at '${formatPath path}' cannot be combined with other directives or fields"
        else
          true;

      checkAssignDefault =
        if (directives ? __assign) && (directives ? __default) then
          throw "infuse: cannot combine __assign and __default at '${formatPath path}'"
        else
          true;
    in
    assert checkUnknown;
    assert checkDeleteExclusive;
    assert checkAssignDefault;
    if deleteActive then
      deleted
    else
      let
        # Step 1: initialize or replace target.
        v1 =
          if directives ? __assign then
            directives.__assign
          else if directives ? __default then
            if isMissing target || target == null then directives.__default else target
          else
            target;

        # Step 2: prepend / append.
        v2 =
          if directives ? __prepend then
            if isMissing v1 then
              throw "infuse: __prepend at '${formatPath path}' cannot run on a missing attribute (add __default or __assign)"
            else
              concatOrdered "__prepend" path directives.__prepend v1
          else
            v1;

        v3 =
          if directives ? __append then
            if isMissing v2 then
              throw "infuse: __append at '${formatPath path}' cannot run on a missing attribute (add __default or __assign)"
            else
              concatOrdered "__append" path v2 directives.__append
          else
            v2;

        # Step 3: derivation / overridable combinators (__input before __output).
        v4 =
          if directives ? __input then
            applyInput path v3 directives.__input
          else
            v3;

        v5 =
          if directives ? __output then
            applyOutput path v4 directives.__output
          else
            v4;

        # Step 4: recursive field descent.
        v6 =
          if fieldKeys != [ ] then
            infuseFields path v5 fields
          else
            v5;

        # Step 5: __map over resulting list or attrset.
        v7 =
          if directives ? __map then
            applyMap path v6 directives.__map
          else
            v6;
      in
      v7;

  infuseAt = path: target: infusion:
    if infusion == null then
      target
    else if builtins.isFunction infusion then
      if isMissing target then
        throw "infuse: cannot apply function to missing attribute '${formatPath path}' (use __assign or __default to create it)"
      else
        infusion target
    else if lib.isDerivation infusion then
      throw "infuse: bare derivation at '${formatPath path}' — wrap in { __assign = drv; } or a function (_: drv)"
    else if builtins.isAttrs infusion then
      infuseAttrs path target infusion
    else
      throw "infuse: invalid infusion value of type ${builtins.typeOf infusion} at '${formatPath path}' — wrap literal replacements in { __assign = ...; } or { __default = ...; }";

  infuse = target: infusion:
    let
      res = infuseAt [ ] target infusion;
    in
    if isDeleted res then
      throw "infuse: cannot apply __delete = true at '<root>'"
    else if isMissing res then
      target
    else
      res;

  infuseAll = target: infusions:
    lib.foldl' infuse target infusions;

  compose = infusions: target:
    infuseAll target infusions;
in
{
  inherit infuse infuseAll compose;

  # Concise constructors for readability alongside raw `{ __* = ...; }` syntax.
  assign = value: { __assign = value; };
  default = value: { __default = value; };
  append = value: { __append = value; };
  prepend = value: { __prepend = value; };
  delete = { __delete = true; };
}
