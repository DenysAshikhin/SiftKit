# Projection map management implementation plan

**Goal** — Generate and manage a verified map for a saved local EXL3 preset in SiftKit.
**Architecture** — SiftKit owns storage, the dashboard endpoint and the managed GPU lifecycle. A standalone child process runs the existing calibration CLI using the configured Python environment. The subsequent [chat integration](../../projection-on-demand.md) consumes the verified map.
**Tech stack** — TypeScript, Zod, React, Node test, Vitest and the local EXL3 calibration CLI.
**Spec** — The approved preset workflow includes automatic import, generate, regenerate, delete, a separate strength and recovery of the previously resident model.

## Global constraints

Only saved, managed local presets under the configured root are eligible. The initial adapter supports the tested dense 64-layer Qwen decoder. Use the pinned Freeweights input and all-band-32 output. Keep model files untouched.

## Tasks

- [x] In tests/preset-runtime-coordinator.test.ts exercise admission, active-work drain and restoration. Extend src/status-server/preset-runtime-coordinator.ts with exclusive calibration access. Verify with node --test.
- [x] In tests/projection-maps.test.ts cover identity, imports, malformed maps, shared maps, replacement and deletion. Add contracts and src/status-server/projection-maps.ts plus a worker launcher. Check generated tensors on the local 27B.
- [x] Exercise the dashboard endpoint and preset settings in route and component tests. Wire saved preset IDs to the server, report job progress, and persist strength independently of map identity.
- [x] Run related suites, npm run typecheck and npm run lint. Verify the real map with the EXL3 loader.

## Review focus

Check concurrent operations, stale preset paths, incorrect model weights, failed regeneration and restoration with a manually unloaded model. Never accept a worker or output path from the browser.

## Operating notes

Open **Settings → Model presets → Identity & launch → Projection map** for a saved, managed EXL3 preset. The first lookup hashes the quantization shards. Further lookups reuse that result while the file metadata stays unchanged. SiftKit imports the measured 27B map once when both the fingerprint and map checksum match. Deletion keeps the empty model directory so an explicit deletion survives a restart.

The status server uses the saved EXL3 Python interpreter and the existing `projection_freeweights.py` CLI. Its default checkout is `C:\AI\exl3\dev-20261011\src`. Set `SIFTKIT_EXL3_SOURCE` to use another checkout with the same calibration CLI and projection support. The first generation downloads the [pinned Freeweights source](https://github.com/JakeATX/freeweights/blob/8351b766016831e8d5ca1af7f929038b7f278c1c/src/decensor.cpp) as data and verifies the SHA-256 before parsing. The cache and the maps reside under `.siftkit/projection-maps`. The managed runtime may stop its own Tabby process during unload. Calibration can therefore clear in-memory prompt caches.

Database upgrade 110 adds `ProjectionStrength` to presets, session snapshots and admitted runs, preserving explicit values. Upgrade 111 adds the per-chat switch, initially off.

## Verification record

- The fresh 27B map loaded with EXL3 and matched all 22 benchmark tensors exactly. The import and regeneration checks used an isolated database, the real calibration process and a recording runtime for unload and restore.
- The live test covers rejection of a stale delete and recovery after a failed worker. Run it on a free GPU with `SIFTKIT_TEST_PROJECTION_MODEL` set to the benchmarked quant directory and `node --test --test-name-pattern "live 27B projection" tests/preset-runtime-coordinator.test.ts`.
- The integrated server suite passed 5,213 tests with seven opt-in checks skipped. The dashboard passed 812. Type checking, lint and the Vite production build passed.
