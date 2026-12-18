**Scope** — I reviewed the projection changes through the current working files in EXL3, TabbyAPI and SiftKit, including the 27B commits, the local Flash Next changes, their request, cache, calibration and scoring callers, the dashboard and their tests. The review excludes unrelated repository debt. The snippets show the earlier code. Line numbers point to the fixes.

# Thirteen projection findings, ranked by risk

### 1. Map bytes could change between verification and loading

- **What it is** — Tabby `backends/exllamav3/projection.py:39–53`, EXL3 `exllamav3/projection.py:214–247` and `projection_profile.py:64–69` opened a map repeatedly.
- **Purpose** — Bind only the map matching the requested digest and calibration profile.
- **Why it's an issue** — Independent reads undermine the identity check. Replacing the file between reads could pair one digest with another set of tensors.
- **The fix** — Tabby, the inspector and both benchmark drivers pass the hashed byte snapshot to the serving loader. The loader decodes tensors and metadata from that snapshot. Resolver tests check the exact argument and reject a changed file on cache hits.
- **Context**
  ```python
  sha256(path.read_bytes()).hexdigest()
  directions = load_serving_map(path, self.info)
  ```

### 2. A frozen request still held a mutable hook table

- **What it is** — EXL3 `exllamav3/projection.py:250–271` retained the caller's dictionary and trusted a separate strength.
- **Purpose** — Reuse a request binding through prefill, decode and job requeues.
- **Why it's an issue** — Mutating the dictionary or supplying hooks at another strength could change computation without changing the cache key. Python also accepted booleans as numeric strengths.
- **The fix** — Copy and freeze the mapping, require nonempty projection hooks bound to their own blocks at the declared positive strength, and validate numeric input. Tests mutate the original table and exercise mismatches, invalid strengths and requeues.
- **Context**
  ```python
  hooks: dict
  if not 0 <= s <= 1:
  ```

### 3. A late chat toggle could overwrite a newer edit

- **What it is** — SiftKit `src/status-server/routes/chat.ts:555–582` awaited inspection before saving an older session snapshot.
- **Purpose** — Reject activation when a map is unavailable.
- **Why it's an issue** — Fingerprinting can take over a minute. Saving the old snapshot could revert a new title, model or other setting, or resurrect a deleted session.
- **The fix** — Re-read the session immediately before saving an enabled toggle and return HTTP 409 if it changed. The route test suspends the lookup, saves a title and verifies that it survives.
- **Context**
  ```ts
  await ctx.projectionMaps.binding(getActiveModelPreset(resolveChatPreviewConfig(currentConfig, updated)));
  saveChatSessionMetadata(runtimeRoot, updated);
  ```

### 4. A stale map operation could remove or replace newer work

- **What it is** — SiftKit `src/status-server/projection-store.ts:101–140` checked the candidate but applied destructive operations without verifying the destination again.
- **Purpose** — Publish atomically after calibration and support deletion from settings.
- **Why it's an issue** — The original confirmation could be minutes old. An unconditional rename also lets an automatic import overwrite a map created while inspection was in progress.
- **The fix** — Verify the displayed digest immediately before replacement or deletion. Publish new files with an exclusive hard link from the fully written staging file. The stale-delete test preserves a replacement, and the live test exercises import, regeneration and deletion. External writes between the final digest read and rename or unlink remain possible.
- **Context**
  ```ts
  await rename(staging, output);
  await rm(this.file(target));
  ```

### 5. Cancellation released the resolver lock too early

- **What it is** — Tabby `backends/exllamav3/projection.py:11–33` locked the coroutine awaiting a worker thread.
- **Purpose** — Serialize fingerprinting and preparation for concurrent chat requests.
- **Why it's an issue** — Cancellation releases an async lock while the worker can continue changing shared state. The regression test observed a second bind inside the first.
- **The fix** — Acquire a thread lock in the worker. The event loop stays free while the cancelled worker finishes. The cancellation test checks that another bind waits.
- **Context**
  ```python
  async with self.lock:
      return await asyncio.to_thread(self._bind, Path(directory), model, draft, request)
  ```

### 6. A resolver could reuse hooks for another target or draft

- **What it is** — Tabby `backends/exllamav3/projection.py:34–50` cached identity once and compared only digest and strength on later requests.
- **Purpose** — Avoid repeatedly reading a large model.
- **Why it's an issue** — The cached hooks reference actual target modules. A changed MTP head could also bypass the compatibility check on a cache hit.
- **The fix** — Bind the resolver to both object identities on its first successful fingerprint. Reject a different target or draft before consulting the cached binding. The resolver tests cover both substitutions.
- **Context**
  ```python
  if self.info is None:
      self.info = identity(model.config)
  ```

### 7. A partial quant could receive a valid fingerprint

- **What it is** — EXL3 `exllamav3/projection.py:143–155` only required one file matching a wildcard.
- **Purpose** — Identify sharded EXL3 quantizations.
- **Why it's an issue** — Interrupted copies, misnumbered files and mixed shard totals passed the initial check. Hashing incomplete models also wasted time.
- **The fix** — Validate consecutive shard numbers and the declared total before reading their contents. Retain the separate QFN embedding check. Three malformed shard sets now fail regression tests.
- **Context**
  ```python
  shards = sorted(root.glob("model-*-of-*.safetensors"))
  if not shards:
      raise ValueError("Expected sharded EXL3 model")
  ```

### 8. Partial benchmark runs could silently relabel old results

- **What it is** — EXL3 `projection_sweep.py:240–254,287–313` overwrote run settings and shared teacher logits by dataset directory.
- **Purpose** — Run selected benchmark groups again without repeating all generations.
- **Why it's an issue** — A changed model, dataset or map could leave earlier completions under a new settings file. Separate runs could overwrite one another's reference logits.
- **The fix** — Verify existing settings and matching stock before writes, hash the actual input bytes and keep reference files under the run output. The QFN pilot uses the same guard. Tests reject mixed, missing and incompatible settings.
- **Context**
  ```python
  save("settings", settings)
  teacher(lab, data, folder, args.data.parent / "reference", False, noise=True)
  ```

### 9. Releasing a lease twice could admit work during calibration

- **What it is** — SiftKit `src/status-server/preset-runtime-coordinator.ts:307–321` restored the model and ended the admission block on every disposal.
- **Purpose** — Return the GPU to the resident model after calibration.
- **Why it's an issue** — Disposing an old lease during a newer calibration could restore the wrong model and close the newer admission block. The test reproduced a blocker underflow.
- **The fix** — Mark the lease released before the first asynchronous restore. Disposing it again has no effect. The test holds a second lease and verifies both admission and model events.
- **Context**
  ```ts
  if (state === 'ready') await this.readyRuntime(preset);
  ```

### 10. Inspector and calibrator could use different Python environments

- **What it is** — SiftKit `src/status-server/projection-maps.ts:42–67` built the store with the initial engine path for the server's entire lifetime.
- **Purpose** — Cache expensive fingerprints across requests.
- **Why it's an issue** — After an engine edit, an old interpreter could approve a candidate generated by a different environment, or mask a broken interpreter path.
- **The fix** — Recreate the store when the saved interpreter changes and retain one store per in-flight operation. A process test switches to an absent interpreter and verifies that inspection fails.
- **Context**
  ```ts
  this.store = new ProjectionStore(join(dirname(configPath), 'projection-maps'), readConfig(configPath).Server.Engines.Exl3.PythonPath);
  ```

### 11. The chat switch briefly inherited another model's readiness

- **What it is** — SiftKit `dashboard/src/tabs/ChatTab.tsx:294–296,528–530` keyed the switch by session and preset ID alone.
- **Purpose** — Reset the control when selecting a different chat or preset.
- **Why it's an issue** — Editing the model path on the same preset left the previous ready state visible until the next inspection completed.
- **The fix** — Resolve the selected model once and include its path in the component key. A React rerender test verifies immediate disabling and the subsequent missing-map message.
- **Context**
  ```tsx
  key={selectedSession.id + ':' + (selectedSession.modelPresetOverrideId ?? selectedSession.defaultModelPreset.id)}
  ```

### 12. Map actions and responses disagreed on digest requirements

- **What it is** — SiftKit `packages/contracts/src/projection.ts:3–27` made confirmation optional for every action and accepted arbitrary strings in status responses.
- **Purpose** — Reuse one API contract in settings and chat.
- **Why it's an issue** — Invalid responses could reach controls, and incomplete destructive requests reached model inspection before failing. Three separate checksum rules could drift.
- **The fix** — Use a shared SHA-256 schema and an action-discriminated request. Require a digest exactly for regeneration and deletion. Tests cover every action and both map-bearing statuses.
- **Context**
  ```ts
  expectedMap: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  ```

### 13. Malformed model or export metadata could break the status endpoint

- **What it is** — EXL3 `projection_profile.py:15–36,49–59` accessed unchecked JSON fields and returned export names the SiftKit contract could reject.
- **Purpose** — Discover compatible decoders and automatically import a verified prior export.
- **Why it's an issue** — An invalid nested configuration could terminate the inspector. An inadmissible directory name could mask a valid export of the same map.
- **The fix** — Validate config structure before deriving identity and skip inadmissible export names before matching. Tests cover malformed containers and a valid export alongside an invalid name.
- **Context**
  ```python
  text = raw.get("text_config", raw)
  architecture = next(iter(raw.get("architectures", [])), None)
  ```

## Verification

| Check | Result |
|---|---|
| SiftKit server | 5,219 passed, 7 skipped on the full rerun. The first run hit the port 8098 guard on an ephemeral test fixture. |
| Dashboard and process tests | 813 dashboard and 16 process tests passed |
| TypeScript and lint | `npm run typecheck` and `npm run lint` passed |
| EXL3 | 516 passed, 71 skipped across projection, generator, model setup, tokenizer and graph tests, including the WASI scoring tests |
| TabbyAPI | 553 passed, 2 failed. Both failures also reproduced on the pre-projection revision `9c60108` under Windows. |
| 27B | The real worker regenerated the map in a temporary store. Preset sharing, failed regeneration, deletion and chat binding tests passed. The model coordinator and chat engine were recording fixtures. |
| Flash Next | A fresh authenticated Tabby instance returned 5 on all six xhigh greedy requests with a 16,384-token limit and MTP. Stock → 0.05 → stock → 0.05 → 0.10 → 0.05 reused 0, 0, 768, 768, 0 and 768 tokens. |

The two existing Windows failures are `tests/test_disk_cache_config.py::test_expands_user_home` and `tests/test_port_probe.py::test_wildcard_listener_blocks_a_specific_bind`. The first assumes a Unix home directory. The second expects a wildcard socket to prevent a more specific bind. This review did not change those paths or repeat the full quality sweep.

## Code size

Counts include the projection commits and local changes, measured against each projection commit's parent. The runtime counts include blank lines and comments in the Git diff. The EXL3 runtime includes the map loader, validation and shared projection math. The separate scripts cover calibration, inspection, probes, evaluation and scoring.

| Scope | EXL3 | TabbyAPI |
|---|---:|---:|
| Runtime | +414 / −30 | +78 / −0 |
| Supporting scripts in the repositories | +1,306 | 0 |
| Tests, including the new QFN file | +760 / −1 | +89 / −0 |

Together the runtime changes add 462 net lines. The count excludes SiftKit, external experiment outputs, sample configuration, documentation and fixture data.
