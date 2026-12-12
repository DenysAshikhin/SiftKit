# Qwen3.8 Flash Next at 262,144 tokens on the RTX 4090

The fastest tested setting was **116 GPU expert slots per layer** with 10 main
QSA layers and the MTP layer in RAM. To reproduce it in Tabby, set
`TABBY_MODEL_MAX_SEQ_LEN=262144`, `TABBY_MODEL_CACHE_SIZE=262144`,
`EXL3_SPARSE_KV_SYSMEM_LAYERS=10` and `TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS=396`.
Keep FP16 target and draft caches. After benchmarking, the active SiftKit QFN
preset was updated to `NumCtx=262144`, `NcpuMoe=396` and `KvOffloadLayers=10`.
In **Memory & compute**, **KV layers in RAM** shows the number of eligible main
layers. The draft layer is listed separately. Schema 107 moved the limit from the
shared EXL3 environment into each preset.
The existing 10 GiB RAM disk and 20,000-token compaction reserve remain enabled.

## What can be moved

EXL3 1.7.2 places the **first N eligible layers** of each cache in pinned host RAM.
It keeps the pooled index on the GPU and reads selected blocks over PCIe. There is no
setting for a rolling 32,768-token GPU window. Tabby creates separate target and MTP
caches, so a positive `EXL3_SPARSE_KV_SYSMEM_LAYERS` also moves the one MTP layer.
Tabby's `sysmem_kv_cache` controls saved prefixes. It does not place active attention layers.

See [EXL3's placement rules](https://github.com/turboderp-org/exllamav3/blob/5d906867b67f4803e65a6190d7304ee59bbdd1dc/doc/env_vars.md#L247-L268),
[QSA storage](https://github.com/turboderp-org/exllamav3/blob/5d906867b67f4803e65a6190d7304ee59bbdd1dc/exllamav3/cache/qsa.py#L28-L60)
and [Tabby's two caches](https://github.com/theroyallab/tabbyAPI/blob/5c1dcef/backends/exllamav3/model.py#L700-L706).

## Memory budget

The local 4.18 bpw checkpoint uses 12 QSA layers, 36 recurrent layers and one QSA
draft layer. Each QSA layer uses 2,048 bytes of FP16 K/V per token (two KV heads,
256 dimensions), 256 bytes of raw index keys and 64 bytes of pooled keys. At 262,144
tokens, one layer moves 512 MiB of K/V plus 64 MiB of raw keys. All 13 pooled indexes
always occupy 208 MiB of VRAM. These figures exclude recurrent state, compute buffers,
weights, and archived prefixes.

| Main layers moved | Draft moved | Active cache in RAM | Active cache in VRAM |
| ---: | :---: | ---: | ---: |
| 0 | No | 0 MiB | 7,696 MiB |
| 3 | Yes | 2,304 MiB | 5,392 MiB |
| 4 | Yes | 2,880 MiB | 4,816 MiB |
| 10 | Yes | 6,336 MiB | 1,360 MiB |
| 11 | Yes | 6,912 MiB | 784 MiB |
| 12 | Yes | 7,488 MiB | 208 MiB |

A hypothetical 32,768-token GPU window across all 13 layers would use 936 MiB
plus 208 MiB of pooled keys and put 6,552 MiB in RAM. Moving 10 main layers and
the MTP layer is closest by bytes. The two remaining main layers each retain their
entire history. The 195,000-token preset allocates 195,072 cache positions and uses
5,727 MiB of VRAM for active cache, so moving 10 at full context frees 4,367 MiB
relative to that preset.

Each routed expert has three 2,560 × 640 projections. Per the checkpoint's
`quantization_config.json`, one expert takes 2,476,812 bytes on 45 layers and
3,091,212 bytes on three. Lowering `NcpuMoe` by one adds one physical slot in
**each of 48 layers**, or 115.14 MiB of stored weights. The measured increase
from 80 to 116 slots was 4,220 MiB at load, about 117 MiB per increment including
allocator effects. This corresponds to about 4,100 tokens across all 13 movable
pools. One 576 MiB layer therefore funds roughly five increments. Four slots per
layer support promotion on misses. The router still selects ten experts per token.

## Runtime and workload

EXL3 branch `production-dev-20261211` at `5d29b59a` uses upstream `5d906867`
plus Windows NVML headroom (#389, `8e541009`) and GDN replay (#622, `5d29b59a`).
TabbyAPI advanced from `a6ff172` to `5c1dcef`. The CUDA 13.2 / Torch 2.14.0 wheel in
`C:/AI/exl3/packages/prod/5d29b59/` has SHA-256
`46b286d82b479d4e5690d816d25a8dc07cf4836c02b54f803125db1119b22965`.

Standalone Tabby on localhost, one sequence, FP16 target and draft, 1,024-token
chunks, dynamic MTP up to 3, hybrid draft 5, sparse draft head 8,192, CPU vision
offload, pinned CPU experts, 11 worker threads. Each load used a short arithmetic
warm-up. Three greedy, thinking-disabled requests shared 1,400 synthetic shipment
records and asked for TypeScript, SQL and statistical analysis. Each generated
384 tokens. Decode rate is total generated tokens divided by summed generation
seconds. Prefill uses only the first uncached request. The 262K runs allowed
1,024 MiB for recurrent checkpoints and reused 41,728 prompt tokens on repeat
requests. The 195K reference disabled checkpoints. Disk and host prefix archives
were disabled throughout the standalone tests.

## Measurements

Windows, Ryzen 9 7900X, 128 GB RAM, RTX 4090, PCIe 4.0 ×16. The layer column
gives `EXL3_SPARSE_KV_SYSMEM_LAYERS`. Slots are per layer. Rates are tokens/s.

| Max context | Layers | GPU slots | NcpuMoe | Free MiB at load | Free MiB after 42K | Cold prefill | Decode |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 195,000 | 0 | 80 | 432 | 1,025 | 459 | 923 | 38.9 |
| 262,144 | 3 | 80 | 432 | 1,365 | 819 | 868 | 56.1 |
| 262,144 | 4 | 85 | 427 | 1,305 | 741 | 971 | 44.4 |
| 262,144 | 10 | 80 | 432 | 5,405 | 4,841 | 946 | 38.3 |
| 262,144 | 10 | 80 | 432 | 5,405 | 4,853 | 868 | 52.5 |
| 262,144 | 10 | 116 | 396 | 1,185 | 619 | 939 | 60.6 |
| 262,144 | 10 | 116 | 396 | 1,185 | 617 | 942 | 61.0 |

At the same 10-layer offload, adding 36 slots per layer raised pooled decode
from 44.3 to 60.8 tokens/s (+37% across two launches each). In the smaller
trade, moving one more layer and adding five slots raised cold prefill by 12%
and lowered decode by 21% in one comparison. Timing varied across loads, and
draft acceptance varied across replies. These samples do not support a fixed
speed gain per expert. The 195K row gives context for the existing preset's
memory budget. Its cache settings differ, so it cannot isolate the cost of RAM.

The 116-slot configuration also processed a **261,243-token** prompt and generated
512 tokens. It reused 41,728 tokens and ingested 219,515 new ones in 263.97 s
(832 tokens/s). Generation took 8.72 s (58.7 tokens/s). Free VRAM after the request
was 463 MiB. Leave room for transient allocations, desktop VRAM use and different
prompt shapes. This test used text only.

The input contained 8,540 numbered shipment records. In one combined request,
QFN returned the correct fields for batches 17 and 8456 but incorrect fields for
4219. A single-record follow-up on the same prefix retrieved batch 4219 correctly.
This checks usable length and illustrates a retrieval failure. It does not establish
that KV placement caused the error.

## Validation

The installed wheel passed the CUDA probe and `pip check`. The source comparison
found only the expected missing vendor FLA license file in the wheel. Both local
patches were retained. EXL3 passed 155 tests, including the memory, recurrent
and QSA suites. A separate 51-test run preloaded the installed package. Tabby
passed 36 timing and context tests. All 72 selected wheel, preset and cache tests,
`npm run typecheck` and `npm run lint` passed. The managed stack stayed stopped,
so its launch and prefix archive behavior remain unverified.
