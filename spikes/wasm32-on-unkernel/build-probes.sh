#!/usr/bin/env bash
set -eu
# Run in the host toolchain environment. MUSL and RT are repo Nix outputs.
: "${MUSL:?path to musl output}" "${RT:?path to compilerRt output}" "${OUT:?output directory}"
CLANG=${CLANG:-clang}
WASM_LD=${WASM_LD:-wasm-ld}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
obj="$OUT/loop.o"
builtins="$RT/lib/wasm32-unknown-unknown/libclang_rt.builtins.a"
"$CLANG" --target=wasm32-unknown-unknown --sysroot="$MUSL" -matomics -mbulk-memory -D__linux__ -O2 -c "$here/loop.c" -o "$obj"
# Tiny custom entry. All external functions are real nix-wasm musl syscall imports.
for i in 0 1 2 3 4 5 6; do echo "__wasm_syscall_$i"; done > "$OUT/probe.imports"
shared=(--allow-undefined-file="$OUT/probe.imports" --export=_start "$obj" "$MUSL/lib/libc.a" "$builtins")
"$WASM_LD" "${shared[@]}" -o "$OUT/loop.wasm"
"$WASM_LD" --import-memory --export-table --global-base=131072 -z stack-size=131072 "${shared[@]}" -o "$OUT/direct.nwasm"
# Nix-wasm's loader expects PIC dylink, shared memory, exported accessors.
"$CLANG" --target=wasm32-unknown-unknown --sysroot="$MUSL" -fPIC -matomics -mbulk-memory -D__linux__ -O2 -c "$here/loop.c" -o "$obj"
"$WASM_LD" -shared -Bsymbolic --no-entry --export-all -u __get_tls_base --import-memory --shared-memory \
  --max-memory=4294967296 --import-table --no-merge-data-segments "${shared[@]}" -o "$OUT/probe"
