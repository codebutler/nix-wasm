# BusyBox-compatible shims and hook overrides for nixpkgs generic/setup.sh in
# the wasm32 native stdenv (userspace/wasm-native.nix).
#
# Inlined into wasm-native-stdenv's preHook (sourced by GNU Bash) and directly
# unit-tested by runtime/seed-overlay-init.test.js. BusyBox 1.36.1 supplies
# tar/find/stat/touch/cp/mv/sort/head/tail/gzip, which lack a few GNU-only long
# options that nixpkgs' setup.sh and defaultNativeBuildInputs hooks invoke.

tar() {
  local args=()
  local use_lzip=0
  local is_create=0
  local archive=""
  local file_idx=-1
  local expect_file=0
  local arg
  for arg in "$@"; do
    if [ "$expect_file" -eq 1 ]; then
      archive="$arg"
      file_idx="${#args[@]}"
      args+=("$arg")
      expect_file=0
      continue
    fi
    case "$arg" in
      --mode=*|--warning=*|--no-same-owner)
        continue
        ;;
      --lzip)
        use_lzip=1
        continue
        ;;
      --file=*)
        archive="${arg#--file=}"
        args+=("-f")
        file_idx="${#args[@]}"
        args+=("$archive")
        continue
        ;;
      -c|--create|-*c*f|c*f)
        is_create=1
        case "$arg" in
          *f) expect_file=1 ;;
        esac
        args+=("$arg")
        continue
        ;;
      -f|-*f|[xt]*f)
        expect_file=1
        args+=("$arg")
        continue
        ;;
    esac
    args+=("$arg")
  done
  if [ "$is_create" -eq 0 ] && [ "$use_lzip" -eq 0 ]; then
    case "$archive" in
      *.tar.lz|*.tlz) use_lzip=1 ;;
    esac
  fi
  if [ "$use_lzip" -eq 1 ] && [ "$file_idx" -ge 0 ] && [ -n "$archive" ] && [ "$archive" != "-" ]; then
    args[$file_idx]="-"
    lzip -dc "$archive" | command tar "${args[@]}"
  else
    command tar "${args[@]}"
  fi
}

stat() {
  local args=()
  local arg
  for arg in "$@"; do
    case "$arg" in
      --printf)
        args+=("-c")
        ;;
      --printf=*)
        args+=("-c" "${arg#--printf=}")
        ;;
      *)
        args+=("$arg")
        ;;
    esac
  done
  command stat "${args[@]}"
}

touch() {
  local args=()
  local expect_date=0
  local arg val
  for arg in "$@"; do
    if [ "$expect_date" -eq 1 ]; then
      val="$arg"
      if [[ "$val" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}[[:space:]T][0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?([[:space:]]*[+-][0-9]{4}|Z)?$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      args+=("$val")
      expect_date=0
      continue
    fi
    case "$arg" in
      --date|-d)
        args+=("-d")
        expect_date=1
        ;;
      --date=*)
        val="${arg#--date=}"
        if [[ "$val" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}[[:space:]T][0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?([[:space:]]*[+-][0-9]{4}|Z)?$ ]]; then
          val="${BASH_REMATCH[1]}"
        fi
        args+=("-d" "$val")
        ;;
      *)
        args+=("$arg")
        ;;
    esac
  done
  command touch "${args[@]}"
}

mv() {
  local args=()
  local target_dir=""
  local expect_target=0
  local arg
  for arg in "$@"; do
    if [ "$expect_target" -eq 1 ]; then
      target_dir="$arg"
      expect_target=0
      continue
    fi
    case "$arg" in
      --no-clobber)
        args+=("-n")
        ;;
      -t)
        expect_target=1
        ;;
      --target-directory=*)
        target_dir="${arg#--target-directory=}"
        ;;
      *)
        args+=("$arg")
        ;;
    esac
  done
  if [ -n "$target_dir" ]; then
    command mv "${args[@]}" "$target_dir"
  else
    command mv "${args[@]}"
  fi
}

rmdir() {
  local args=()
  local ignore_non_empty=0
  local arg
  for arg in "$@"; do
    case "$arg" in
      --ignore-fail-on-non-empty)
        ignore_non_empty=1
        ;;
      *)
        args+=("$arg")
        ;;
    esac
  done
  if [ "$ignore_non_empty" -eq 1 ]; then
    command rmdir "${args[@]}" 2>/dev/null || true
  else
    command rmdir "${args[@]}"
  fi
}

readlink() {
  if [ "$#" -eq 2 ] && [ "$1" = "-m" ]; then
    local p="$2"
    case "$p" in
      /*) ;;
      *) p="${PWD%/}/$p" ;;
    esac
    local IFS='/'
    local raw_parts=()
    read -ra raw_parts <<< "$p"
    local parts=()
    local seg
    for seg in "${raw_parts[@]}"; do
      case "$seg" in
        ""|.) continue ;;
        ..)
          if [ "${#parts[@]}" -gt 0 ]; then
            unset 'parts[${#parts[@]}-1]'
          fi
          ;;
        *) parts+=("$seg") ;;
      esac
    done
    local cur="/"
    if [ "${#parts[@]}" -gt 0 ]; then
      cur="/$(printf '%s/' "${parts[@]}")"
      cur="${cur%/}"
    fi
    local tail=""
    while [ -n "$cur" ] && [ "$cur" != "/" ] && [ ! -e "$cur" ]; do
      tail="/${cur##*/}${tail}"
      cur="${cur%/*}"
      [ -z "$cur" ] && cur="/"
    done
    local base
    base="$(command readlink -f "$cur" 2>/dev/null || printf '%s' "$cur")"
    if [ "$base" = "/" ]; then
      printf '%s\n' "${tail:-/}"
    else
      printf '%s\n' "${base}${tail}"
    fi
    return 0
  fi
  command readlink "$@"
}

cp() {
  local args=()
  local arg
  for arg in "$@"; do
    case "$arg" in
      --preserve=*)
        args+=("-p")
        ;;
      *)
        args+=("$arg")
        ;;
    esac
  done
  command cp "${args[@]}"
}

# Installed via postHook (runs after nixpkgs defaultNativeBuildInputs hooks are
# sourced) to replace hooks that invoke GNU-only `find -printf`, `sort -z`,
# `tail -z`, `head -c -1`, `gzip -n`, or `patchelf`.
_wasmNativeInstallBusyboxHooks() {
  updateSourceDateEpoch() {
    local path="$1"
    [[ $path == -* ]] && path="./$path"
    local ref="${NIX_BUILD_TOP:-/tmp}/.."
    local time
    time="$(find "$path" -type f '!' -newer "$ref" -exec stat -c '%Y' {} + | sort -n | tail -n 1)"
    if [ -n "$time" ] && [ "$time" -gt "${SOURCE_DATE_EPOCH:-0}" ]; then
      echo "setting SOURCE_DATE_EPOCH to timestamp $time"
      export SOURCE_DATE_EPOCH="$time"
    fi
  }

  compressManPages() {
    local dir="$1"
    if [ -L "$dir"/share ] || [ -L "$dir"/share/man ] || [ ! -d "$dir/share/man" ]; then
      return
    fi
    echo "gzipping man pages under $dir/share/man/"
    local f target
    while IFS= read -r -d '' f; do
      gzip -f "$f"
    done < <(find "$dir"/share/man/ -type f -a '!' -regex '.*\.\(bz2\|gz\|xz\)$' -print0)
    while IFS= read -r -d '' f; do
      target="$(readlink -f "$f")"
      if [ -f "$target".gz ]; then
        ln -sf "$target".gz "$f".gz && rm "$f"
      fi
    done < <(find "$dir"/share/man/ -type l -a '!' -regex '.*\.\(bz2\|gz\|xz\)$' -print0)
  }

  auditTmpdir() {
    local dir="$1"
    [ -e "$dir" ] || return 0
    echo "checking for references to $TMPDIR/ in $dir..."
    local file filename fdir
    while IFS= read -r -d '' file; do
      if isScript "$file"; then
        filename=${file##*/}
        fdir=${file%/*}
        if [ -e "$fdir/.$filename-wrapped" ] && grep -q -F "$TMPDIR/" "$file"; then
          echo "wrapper script $file contains a forbidden reference to $TMPDIR/"
          exit 1
        fi
      fi
    done < <(find "$dir" -type f '!' -path '*/.build-id/*' -print0)
  }
  _wasmNativeConfigureSetup() {
    local script="${configureScript:-./configure}"
    if [ -f "$script" ] && grep -q -- '--build=' "$script" 2>/dev/null; then
      local existing=""
      local f
      for f in ${configureFlags[@]+"${configureFlags[@]}"}; do
        existing+=" $f"
      done
      case "$existing" in
        *" --build="*|*" --build "*) ;;
        *)
          appendToVar configureFlags \
            "--build=wasm32-unknown-linux-musl" \
            "--host=wasm32-unknown-linux-musl"
          ;;
      esac
    fi

    # Seeded pkg-config is pkg-config-unwrapped (no static wrapper). Ensure
    # static Libs.private / Requires.private (e.g. libidn2 -> -lunistring,
    # libssl -> -lcrypto) are resolved during in-guest static builds.
    local pc_real pc_dir pc_wrap
    pc_real="$(command -v pkg-config 2>/dev/null || true)"
    pc_dir="${NIX_BUILD_TOP:-/tmp}/.wasm-native-bin"
    pc_wrap="$pc_dir/pkg-config"
    if [ -n "$pc_real" ] && [ "$pc_real" != "$pc_wrap" ]; then
      mkdir -p "$pc_dir"
      cat > "$pc_wrap" <<EOF
#!${BASH:-/bin/sh}
exec "${pc_real}" --static "\$@"
EOF
      chmod +x "$pc_wrap"
      export PATH="$pc_dir:$PATH"
      export PKG_CONFIG="$pc_wrap"
    fi
  }

  preConfigureHooks+=(_wasmNativeConfigureSetup)
}

postHook="${postHook-}
_wasmNativeInstallBusyboxHooks"
