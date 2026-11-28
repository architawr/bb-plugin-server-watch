# Server Watch

Resource monitor for the machine that runs the BB server — and, optionally, for any other Linux VPS over SSH.

## Sources

| Source | What it does |
| --- | --- |
| **This BB server** (`local`, default) | Runs a read-only shell script on the BB server every minute: `/proc/stat`, `/proc/meminfo`, `/proc/net/*`, `/proc/diskstats`, `/proc/*/stat`, `df /`. No SSH, no agent. |
| **SSH** (`ssh`) | The same script over one short SSH call per interval (5–60 min). Needs an alias with key auth and a trusted host key on the BB server. |
| **History** (`history`) | Imports records written by the optional `collector/vps-metrics.py` on a VPS (see `collector/`). |

## What you see

Modelled on the Vorssaint macOS stats popover and menu-bar readout, laid out from a Gemini 4 UX audit to be read in seconds and fit one screen (about 1120 px wide by 850 px tall).

- **Vitals strip**: CPU, Memory, Disk and Pressure (the worst PSI resource as a Normal / Elevated / High pill).
- **Hardware usage**: CPU, Disk, Swap and Pressure rows with bars and trends; `›` reveals the user / system / IO wait / steal split, per-core load, disk capacity and inodes, PSI 10 s / 60 s with a trend.
- **Memory**: pressure pill in the title, a composition bar (apps, shared/tmpfs, kernel & other, free-able cache), available, swap and a trend.
- **Network & disk I/O**: in/out rates on the default-route interface with a trend, disk read/write; `›` reveals the disk I/O trend, TCP connections, TIME_WAIT and open files.
- **BB processes** (local source): server, host daemon, plugin workers, agents & terminals and launcher, each with memory and CPU, plus BB memory over time.
- **Top processes**: top 5 (expand to 10) by CPU or RAM, grouped by application or per process; kernel threads hidden.
- **System strip**: uptime, CPU model, kernel, process count, OOM kills, systemd state. OOM kills and failed units are also raised in the alert bar.
- **Sidebar widget** (248 px): menu-bar style CPU / RAM / DISK readout, CPU and RAM bars with 1-hour trends, load per core, network and BB memory.
- **Navigation badge**: shown only when something needs attention.

Layout: three columns from 1000 px, two columns from 760 px, one below that. With little history, the time axis fits the data. Icons ship with the plugin (`icons.tsx`, registered as `vw-*`).

## Storage

Samples live in the plugin's SQLite database (`samples` table), one row per measurement, kept for 8 days (~11.5k rows at 1-minute sampling). Charts are bucket-averaged to at most 240 points. Upgrading from 0.1 switches the source to `local` and drops the old kv samples, because they belonged to another host.

## CLI

- `bb server-watch status` — human-readable current metrics and top processes, from cache.
- `bb server-watch status --json` — the same as JSON.
- `bb server-watch history [--hours 1|6|24|72|168]` — bucketed chart data as JSON.

## Tests

`node --experimental-strip-types --test core.test.mjs server.test.mjs` (after `bb plugin build .`) and `python3 -m unittest discover -s collector -p 'test_*.py'`.
