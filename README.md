# VPS Watch

Resource monitor for the machine that runs the BB server — and, optionally, for any other Linux VPS over SSH.

## Sources

| Source | What it does |
| --- | --- |
| **Этот сервер BB** (`local`, default) | Runs a read-only shell script on the BB server every minute: `/proc/stat`, `/proc/meminfo`, `/proc/net/*`, `/proc/diskstats`, `/proc/*/stat`, `df /`. No SSH, no agent. |
| **SSH** (`ssh`) | The same script over one short SSH call per interval (5–60 min). Needs an alias with key auth and a trusted host key on the BB server. |
| **History** (`history`) | Imports records written by the optional `collector/vps-metrics.py` on a VPS (see `collector/`). |

## What you see

- **Dashboard** (sidebar → VPS Watch): ring gauges for CPU / RAM / root disk, network and disk IO rates, interactive charts for 1 h – 7 d (CPU average + peak + iowait, RAM + swap, network, load vs. cores, disk IO, disk fill), and the top-10 processes by CPU or memory.
- **Sidebar footer widget** (Activity icon): CPU / RAM / disk bars and a 1-hour CPU sparkline.
- **Navigation badge**: appears only when something needs attention (RAM ≥ 85 %, disk ≥ 80 %, CPU ≥ 90 %, stale data, collection errors).

CPU is the share of all ticks between two samples (iowait counts as idle; shown separately, as is steal). Per-process CPU is shown like `top`: percent of one core. Memory "used" excludes reclaimable cache (`MemTotal − MemAvailable`). Network rates use the default-route interface. Binary units (GiB, MiB).

## Storage

Samples live in the plugin's SQLite database (`samples` table), one row per measurement, kept for 8 days (~11.5k rows at 1-minute sampling). Charts are bucket-averaged to at most 240 points. Upgrading from 0.1 switches the source to `local` and drops the old kv samples, because they belonged to another host.

## CLI

- `bb vps-watch status` — human-readable current metrics and top processes, from cache.
- `bb vps-watch status --json` — the same as JSON.
- `bb vps-watch history [--hours 1|6|24|72|168]` — bucketed chart data as JSON.

## Tests

`node --experimental-strip-types --test core.test.mjs server.test.mjs` (after `bb plugin build .`) and `python3 -m unittest discover -s collector -p 'test_*.py'`.
