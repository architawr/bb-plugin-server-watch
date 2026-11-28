# VPS Watch

Resource monitor for the machine that runs the BB server — and, optionally, for any other Linux VPS over SSH.

## Sources

| Source | What it does |
| --- | --- |
| **Этот сервер BB** (`local`, default) | Runs a read-only shell script on the BB server every minute: `/proc/stat`, `/proc/meminfo`, `/proc/net/*`, `/proc/diskstats`, `/proc/*/stat`, `df /`. No SSH, no agent. |
| **SSH** (`ssh`) | The same script over one short SSH call per interval (5–60 min). Needs an alias with key auth and a trusted host key on the BB server. |
| **History** (`history`) | Imports records written by the optional `collector/vps-metrics.py` on a VPS (see `collector/`). |

## What you see

The look follows a macOS system-stats popover: titled panels, tinted tiles, bar rows with a trend under each (dashed ceiling + value chip), pressure pills, link rows.

- **Давление** — PSI tiles for CPU, memory and IO (share of time tasks stalled, avg10) with Норма / Повышенное / Высокое, plus load per core.
- **Использование** — CPU, disk and swap rows. CPU expands into user / system / iowait / steal and per-core columns.
- **Память** — pressure pill, used / total, composition bar: apps (AnonPages), shared/tmpfs, file cache; swap and swap in/out.
- **Сеть и диск** — rates on the default-route interface, disk IO, TCP connections (+ time-wait), open files.
- **Сам BB** (local source) — the BB process tree split into server, host daemon, plugin workers, agents & terminals, launcher, with RSS, CPU and a memory trend.
- **Процессы** — top 10 by CPU or memory, as processes or grouped by application; kernel threads hidden.
- **Система** — uptime, CPU model, OS and kernel, process count, OOM kills since boot, failed systemd units.
- **Sidebar footer widget** (Activity icon) — the same style in miniature. **Navigation badge** only when something needs attention (RAM, disk, CPU, memory pressure, failed units, stale data, errors).

Icons ship with the plugin (`icons.tsx`, registered as `vw-*`), so they do not depend on the host icon set.

## Storage

Samples live in the plugin's SQLite database (`samples` table), one row per measurement, kept for 8 days (~11.5k rows at 1-minute sampling). Charts are bucket-averaged to at most 240 points. Upgrading from 0.1 switches the source to `local` and drops the old kv samples, because they belonged to another host.

## CLI

- `bb vps-watch status` — human-readable current metrics and top processes, from cache.
- `bb vps-watch status --json` — the same as JSON.
- `bb vps-watch history [--hours 1|6|24|72|168]` — bucketed chart data as JSON.

## Tests

`node --experimental-strip-types --test core.test.mjs server.test.mjs` (after `bb plugin build .`) and `python3 -m unittest discover -s collector -p 'test_*.py'`.
