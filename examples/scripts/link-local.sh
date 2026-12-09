#!/usr/bin/env bash
# Link the in-repo @sdl-bridge packages and their dependency tree into an
# example frontend. Until the packages are published, this is equivalent to a
# normal `pnpm install` without pulling duplicate copies of `graphql`.
#
# Usage (from an example directory): ../scripts/link-local.sh .
set -euo pipefail

target="${1:-.}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
core="$repo_root/packages/js/packages/core"
cli="$repo_root/packages/js/packages/cli"
target="$(cd "$target" && pwd)"
node_modules="$target/node_modules"

if [[ ! -f "$core/dist/index.js" || ! -f "$cli/dist/index.js" ]]; then
  echo "Build the JS workspace first: pnpm --dir \"$repo_root/packages/js\" build" >&2
  exit 1
fi

rm -rf "$node_modules"
mkdir -p "$node_modules/@sdl-bridge" "$node_modules/.bin"

for entry in "$core"/node_modules/*; do
  name="$(basename "$entry")"
  if [[ "$name" == ".bin" ]]; then
    continue
  fi
  ln -s "$entry" "$node_modules/$name"
done

ln -s "$core" "$node_modules/@sdl-bridge/core"
ln -s "$cli" "$node_modules/@sdl-bridge/cli"

cat > "$node_modules/.bin/sdl-bridge" <<EOF
#!/usr/bin/env sh
exec node "$cli/dist/index.js" "\$@"
EOF
chmod +x "$node_modules/.bin/sdl-bridge"

echo "Linked @sdl-bridge packages into $target/node_modules"
