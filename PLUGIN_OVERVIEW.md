## What you get

A **Server Watch** panel in the sidebar answers one question in a few seconds: is the machine that runs BB keeping up? It fits on one screen.

- **Vitals strip**: CPU, memory, root disk and pressure, coloured amber and red as they approach their limits.
- **Hardware usage**: CPU and disk bars with trends. Expand CPU to see user, system, IO wait and steal time, plus load on each core.
- **Memory**: how much goes to applications, shared memory, the kernel and reclaimable file cache, with a pressure level from Linux PSI.
- **Network and disk I/O**: transfer rates on the main interface, disk read and write rates, TCP connections and open files.
- **BB processes**: memory and CPU used by the BB server, host daemon, plugin workers and agents or terminals, with BB memory over time.
- **Top processes**: the busiest applications or individual processes by CPU or memory.
- **System line**: uptime, CPU model, kernel, process count, OOM kills and failed systemd units. OOM kills and failed units also appear in the alert bar.

Charts cover the last hour, 6 hours, 24 hours, 3 days or 7 days. Hover a chart to read exact values.

A widget in the sidebar footer shows CPU, RAM and disk, a one-hour trend, load, network and BB memory. The navigation item gets a badge only when something needs attention: memory or disk running out, memory pressure, sustained CPU, failed services, stale data or a collection error.

## How it works

Once a minute the plugin runs a read-only shell script on the BB server. The script reads `/proc` and runs `df` on the root filesystem. It installs nothing, needs no agent and makes no network calls. Samples stay in the plugin's own database for eight days. Views show the last known numbers at once and refresh in the background.

You can watch another Linux machine instead. Either sample it over SSH with an alias and key that already exist on the BB server, or import history from the optional collector in the plugin repository. The BB processes card is available only for the BB server itself.

Agents can read the same numbers with `bb server-watch status` and `bb server-watch history`. Both read the cache and never take a new sample.

## Requirements

- A Linux BB server, or a Linux target reached over SSH. Kernels without PSI show no pressure values.
- Sampling runs only while BB is running.
- There are no push notifications, restarts or cleanup actions.
