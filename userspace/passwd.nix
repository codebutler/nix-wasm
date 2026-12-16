# Static /etc/passwd + /etc/group for the wasm guest, derived from the
# infuse-composed service user/group model. Single-user guest: empty password
# field (no shadow) so getty autologin needs no credentials.
{ lib, pkgs, users, groups }:
let
  usersList = lib.attrValues users;
  groupsList = lib.attrValues groups;
  # Resolve a user's primary gid. Fail LOUD on an undefined group so a typo'd
  # group can never silently map to gid 0 (root) in /etc/passwd.
  gidOf = u:
    let
      g = groups.${u.group}
        or (throw "passwd.nix: user '${u.name}' has undefined primary group '${u.group}'");
    in
    g.gid;
  passwdLine = u:
    "${u.name}::${toString u.uid}:${toString (gidOf u)}:" +
    "${u.description or ""}:${u.home or "/var/empty"}:${u.shell or "/bin/sh"}";
  groupLine = g:
    "${g.name}:x:${toString g.gid}:${lib.concatStringsSep "," (g.members or [ ])}";
  passwdBody = lib.concatMapStringsSep "\n" passwdLine
    (lib.filter (u: (u.uid or null) != null) usersList);
  groupBody = lib.concatMapStringsSep "\n" groupLine
    (lib.filter (g: (g.gid or null) != null) groupsList);
  passwdText = passwdBody + "\n";
  groupText = groupBody + "\n";
in
{
  inherit passwdText groupText;
  passwd = pkgs.writeText "passwd" passwdText;
  group = pkgs.writeText "group" groupText;
}
