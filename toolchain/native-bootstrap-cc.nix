# Compiler facade used by the native wasm32 stdenv (#173). The actual compiler
# and LLVM object tools are cross-built guest executables from guestClang. This
# small host-built output only supplies conventional names and the setup hook a
# nixpkgs stdenv expects from its `cc` input.
{
  pkgs,
  guestClang,
  seedBash,
  ccSysroot,
}:
let
  drv = pkgs.runCommand "wasm-native-bootstrap-cc" { } ''
    mkdir -p $out/bin $out/nix-support

    # Keep the compiler wrappers intentionally small. clang.cfg/clang++.cfg next
    # to guest clang carry the target/sysroot/link ABI; these wrappers add the
    # dependency flags accumulated by the setup hook below.
    for lang in cc c++; do
      driver=clang
      [ "$lang" = c++ ] && driver=clang++
      cat > "$out/bin/$lang" <<EOF
#!${seedBash}/bin/bash
if [ "\$#" -eq 1 ]; then
  case "\$1" in
    --version|-v|-V|-dumpmachine|-dumpversion)
      exec ${guestClang}/bin/$driver "\$@"
      ;;
  esac
fi
compileFlags=( \''${NIX_CFLAGS_COMPILE:-} )
linkFlags=( \''${NIX_LDFLAGS:-} )
dontLink=0
for arg in "\$@"; do
  case "\$arg" in
    -c|-S|-E|-M|-MM|-MG|-fsyntax-only|--version|-v|-V|-dumpmachine|-dumpversion)
      dontLink=1
      ;;
  esac
done
if [ "\$dontLink" -eq 1 ]; then
  exec ${guestClang}/bin/$driver "\''${compileFlags[@]}" "\$@"
fi
exec ${guestClang}/bin/$driver "\''${compileFlags[@]}" "\$@" "\''${linkFlags[@]}"
EOF
      chmod +x "$out/bin/$lang"
    done

    for tool in clang clang++ wasm-ld llvm-ar llvm-ranlib llvm-nm \
                llvm-objcopy llvm-strip ar ranlib nm objcopy strip; do
      ln -s ${guestClang}/bin/$tool $out/bin/$tool
    done
    ln -s wasm-ld $out/bin/ld

    cat > $out/nix-support/setup-hook <<'EOF'
_wasmNativeCCRole() {
  case "$1" in
    -1) role_post="_FOR_BUILD" ;;
     0) role_post="" ;;
     1) role_post="_FOR_TARGET" ;;
     *) role_post="" ;;
  esac
}

wasmNativeCCAddCVars() {
  local role_post=""
  _wasmNativeCCRole "''${depHostOffset:-0}"
  if [ -d "$1/include" ]; then
    export NIX_CFLAGS_COMPILE''${role_post}+=" -isystem $1/include"
  fi
  if [ -d "$1/lib" ]; then
    export NIX_LDFLAGS''${role_post}+=" -L$1/lib"
  fi
  # Seeded pkg-config is pkg-config-unwrapped (no setup-hook of its own), so
  # accumulate PKG_CONFIG_PATH here alongside include/lib flags.
  if [ -d "$1/lib/pkgconfig" ]; then
    addToSearchPath "PKG_CONFIG_PATH''${role_post}" "$1/lib/pkgconfig"
    export "PKG_CONFIG_PATH''${role_post}"
  fi
  if [ -d "$1/share/pkgconfig" ]; then
    addToSearchPath "PKG_CONFIG_PATH''${role_post}" "$1/share/pkgconfig"
    export "PKG_CONFIG_PATH''${role_post}"
  fi
}

role_post=""
_wasmNativeCCRole "''${targetOffset:-0}"
addEnvHooks "$targetOffset" wasmNativeCCAddCVars
export NIX_CC''${role_post}=@out@
export CC''${role_post}=cc
export CXX''${role_post}=c++
unset -v role_post
EOF
    substituteInPlace $out/nix-support/setup-hook --replace-fail @out@ "$out"
  '';
in
drv
// rec {
  isClang = true;
  isGNU = false;
  inherit (guestClang) version;
  targetPrefix = "";
  cc = guestClang;
  libc = ccSysroot;
  bintools = drv // {
    inherit targetPrefix;
    isLLVM = true;
    inherit (guestClang) version;
    bintools = guestClang;
  };
}
