**Scope** — Working changes and new files from this session in SiftKit, TabbyAPI and EXL3, their immediate request, cache and settings callers, and the associated tests. I checked the global and project engineering guidance and inspected the diffs directly. This review excludes unrelated repository debt. The snippets below show the code at the time of each review.

## Before integration

### 1. Process-wide projection
- **What it is** — `TabbyAPI/backends/exllamav3/model.py:827,1305` installed fixed projection at load.
- **Purpose** — Isolate the initial experiment.
- **Why it's an issue** — One mutable setting would couple chats and require reloads. The old guard also excluded thinking and MTP.
- **The fix** — Replaced the fixed settings with a request binding in Tabby and EXL3. The MTP head remains unchanged.
- **Context**
  ```python
  install(self.model, directions, config.model.projection_strength)
  ```

### 2. Checkout and benchmark literals
- **What it is** — `src/status-server/projection-maps.ts:14–15,31,61` identified the one previous export by two hardcoded hashes and embedded a checkout path.
- **Purpose** — Automatically adopt the 27B map.
- **Why it's an issue** — Legitimate regenerated maps have different file hashes. A second checkout path could diverge from the wheel build.
- **The fix** — The wheel command, worker and managed launcher use one checkout setting. An existing map must pass the live model and profile checks.
- **Context**
  ```ts
  target.key === originalFingerprint
  ```

### 3. Duplicate map validation
- **What it is** — `src/status-server/projection-store.ts:13–55` repeated EXL3's tensor and metadata rules.
- **Purpose** — Detect invalid maps before publishing them.
- **Why it's an issue** — A manually duplicated loader could accept a file that serving rejects.
- **The fix** — The EXL3 inspector and Tabby now call the same loader. SiftKit validates the worker response with Zod and rechecks the file digest at publication.
- **Context**
  ```ts
  const width = 5120;
  ```

## EXL3 and Tabby checkpoint

### 1. Missing binding on requeue
- **What it is** — `exllamav3/generator/job.py:1308` copied the tenant salt when recreating a job.
- **Purpose** — Continue long responses after checkpoint rollover.
- **Why it's an issue** — A projection override carried only on the initial request could switch back to stock or revive another cache entry.
- **The fix** — Requeue preserves both the binding and the salt. The regression checks both identities.
- **Context**
  ```python
  cache_salt = self.cache_salt,
  projection = self.projection,
  ```

### 2. Same-mode MTP batching
- **What it is** — `exllamav3/generator/generator.py:2602` initially separated only different projection objects.
- **Purpose** — Batch requests with identical settings.
- **Why it's an issue** — A shared resolver can return the same object twice. Two rows would violate the verified one-row recurrent MTP path.
- **The fix** — Projected jobs run alone. Stock jobs keep batching. Tested identical projected jobs and mixed requests together.
- **Context**
  ```python
  job.projection is not self.active_jobs[0].projection
  ```

### 3. Malformed map exceptions
- **What it is** — `projection_profile.py:35–40` missed the native safetensors exception.
- **Purpose** — Report a corrupt file to settings.
- **Why it's an issue** — A process failure would leave no actionable invalid-map status.
- **The fix** — Catch the native decode failure at the inspector boundary. Confirmed corruption and recovery with synthetic files.
- **Context**
  ```python
  except (ValueError, TypeError, KeyError, RuntimeError, AttributeError, SafetensorError) as exc:
  ```

## Chat and verification checkpoint

### 1. Concurrent lookups marked busy
- **What it is** — `src/status-server/projection-maps.ts:53–61` held the mutation flag during status checks.
- **Purpose** — Serialize writes.
- **Why it's an issue** — Two chats could receive different availability for the same map. A real paired lookup returned busy and ready.
- **The fix** — Share the pending fingerprint and import, permit concurrent reads, and acquire the mutation flag only for writes. Verified both lookups returned the same ready map.
- **Context**
  ```ts
  if (action === 'status') return this.store.inspect(target);
  this.phase = 'Checking map';
  ```

### 2. Duplicated dashboard polling
- **What it is** — `dashboard/src/tabs/ChatTab.tsx:179` and `dashboard/src/tabs/settings/ProjectionMapControls.tsx:21` each polled the map endpoint.
- **Purpose** — Display readiness in chat and generation progress in settings.
- **Why it's an issue** — Two independent refresh loops duplicated cancellation, retry and stale state handling.
- **The fix** — Both views now use the same hook. UI tests cover switching, deletion, save recovery and a failed regeneration.
- **Context**
  ```ts
  const { status, error } = useProjectionStatus(preset?.id, preset?.ModelPath, unavailable, false, Number(enabled));
  ```

### 3. Process test in a memory-only suite
- **What it is** — `tests/projection-maps.test.ts:9` used a real Python inspector on a virtual model directory.
- **Purpose** — Verify identity changes, atomic publication and corruption handling.
- **Why it's an issue** — Python could not see the test runner's in-memory files.
- **The fix** — Moved the test intact to `tests/process/projection-maps.test.ts`, verified it with the process runner, and kept route and settings coverage in the ordinary suite.
- **Context**
  ```ts
  const store = new ProjectionStore(join(root, 'maps'), SIFT_DEFAULT_EXL3_PYTHON_PATH);
  ```

## Flash Next review

Scope covers the EXL3 projection, calibration, inspection, probe and sweep changes, SiftKit map worker and store, their tests, and the adjacent Tabby request binding. The following three findings were fixed. Snippets show the earlier code.

### 1. Treating a gated decoder as a dense decoder
- **What it is** — `exllamav3/projection.py:20–69,280–301` and `projection_freeweights.py:112–118` assumed one 5,120-wide vector and absolute dense layer numbers.
- **Purpose** — Validate the original 27B map and capture the post-block residual.
- **Why it's an issue** — The hardcoded geometry excludes QFN. Flattening at the wrong boundary could capture a pending update or let the next block reuse a stale weighted state.
- **The fix** — Use one checked decoder layout across calibration and serving. Flush deferred updates, project four ordered streams jointly, invalidate derived values and scale the layer selections. CUDA and synthetic tests cover the boundary.
- **Context**
  ```python
  x.ndim != 3 or x.shape[2] != 5120
  LAYERS = (20, 32, 44)
  ```

### 2. Calibration lost the preset's offload settings
- **What it is** — `src/status-server/projection-maps.ts:29–39` launched a worker with only the model, source and output directory.
- **Purpose** — Generate a validated map outside the server.
- **Why it's an issue** — An implicit all-GPU load bypassed the selected split. The QFN quant exceeds this card's VRAM.
- **The fix** — Pass the saved split and engine environment to the worker. EXL3 validates the count against the layout before loading. Tests exercise splits of 0 and 388.
- **Context**
  ```ts
  ['-u', script, model, source, '--out', scratch]
  ```

### 3. A relative map directory changed meaning across processes
- **What it is** — `src/status-server/projection-store.ts:42–56` passed the incoming root unchanged to an inspector running from a different directory.
- **Purpose** — Reuse verified maps without rehashing the quant twice.
- **Why it's an issue** — The two processes could disagree about an existing map or deletion marker. Automatic import could then restore a deleted map.
- **The fix** — Resolve the root once at construction. The regression test checks resolution, and the native inspector test checks deletion persistence.
- **Context**
  ```ts
  this.root = root;
  ```
