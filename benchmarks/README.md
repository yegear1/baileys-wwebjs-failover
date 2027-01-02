# Benchmarks

Deterministic, hermetic benchmarks for `baileys-wwebjs-failover`. Build first (`pnpm build`) before running JS benchmarks.

## Available Scripts

| Script | Modes | Metric | Purpose |
| :--- | :--- | :--- | :--- |
| `bench_outbound_normalize.mjs` | `--mode canonical\|native` (`--iters 20000`) | `METRIC:elapsed_ms=<ms>` | Outbound payload validation and normalization throughput |
| `bench_startup_import.mjs` | `--mode main\|dedup` | Wall-clock ms + `METRIC:rss_mb=<MB>` | Cold module import latency and baseline process RSS |
| `bench_qr_service.mjs` | `--mode poll\|cold` | `METRIC:elapsed_ms=<ms>` | QR pairing SVG rendering (repeated polls vs distinct tokens) |
| `bench_test_suite.sh` | — | Wall-clock ms | Full `pnpm test` suite duration |

## Running with `bench_compare.py`

```bash
pnpm build
mkdir -p .agent/scratch/perf

python3 -I "$SKILL_DIR/bench_compare.py" run --warmup 3 --runs 10 \
  --metric-regex 'METRIC:elapsed_ms=([0-9.]+)' --unit ms \
  --out .agent/scratch/perf/outbound-canonical.json -- \
  node benchmarks/bench_outbound_normalize.mjs --mode canonical

python3 -I "$SKILL_DIR/bench_compare.py" run --warmup 3 --runs 10 --track-rss \
  --out .agent/scratch/perf/startup-main-time.json -- \
  node benchmarks/bench_startup_import.mjs --mode main

python3 -I "$SKILL_DIR/bench_compare.py" run --warmup 3 --runs 10 \
  --metric-regex 'METRIC:rss_mb=([0-9.]+)' --unit MB \
  --out .agent/scratch/perf/startup-main-rss.json -- \
  node benchmarks/bench_startup_import.mjs --mode main

python3 -I "$SKILL_DIR/bench_compare.py" run --warmup 3 --runs 10 \
  --metric-regex 'METRIC:elapsed_ms=([0-9.]+)' --unit ms \
  --out .agent/scratch/perf/qr-poll.json -- \
  node benchmarks/bench_qr_service.mjs --mode poll

python3 -I "$SKILL_DIR/bench_compare.py" run --warmup 1 --runs 10 \
  --out .agent/scratch/perf/test-suite.json -- \
  ./benchmarks/bench_test_suite.sh
```

> **Note:** Pin `REDIS_URL=redis://127.0.0.1:16379` to a single local Redis instance when benchmarking `bench_test_suite.sh` to isolate Vitest runtime from Docker daemon container churn.
