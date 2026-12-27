#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
# Use the pinned binaries installed by the workspace. No service listener or account is needed.
node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild infra/relay/testkit/historyWorker.ts \
  --bundle --format=esm --platform=browser --external:cloudflare:workers --outfile="$out/history.mjs"
cat > "$out/test.capnp" <<'CAPNP'
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "history", worker = (
    compatibilityDate = "2026-10-01",
    modules = [(name = "history.mjs", esModule = embed "history.mjs")],
    bindings = [(name = "MIRROR", durableObjectNamespace = "MirrorFixture")],
    durableObjectNamespaces = [(className = "MirrorFixture", uniqueKey = "test-only", enableSql = true)],
    durableObjectStorage = (localDisk = "store")
  )), (name = "store", disk=(path = ".", writable = true))]
);
CAPNP
for phase in publish resume verify; do
  sed "s/bindings = \[/bindings = [(name = \"PHASE\", text = \"$phase\"), /" "$out/test.capnp" > "$out/phase.capnp"
  node_modules/.pnpm/workerd@*/node_modules/workerd/bin/workerd test --directory-path "store=$out" "$out/phase.capnp"
done
