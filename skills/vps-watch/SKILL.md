---
name: vps-watch
description: Read CPU, memory, pressure (PSI), disk, network, BB process tree and top processes of the BB server (or a configured VPS) from VPS Watch.
---

- `bb vps-watch status` prints the latest cached sample in plain text: CPU breakdown, memory composition, PSI, disk, network, TCP, OOM kills, failed systemd units, the BB process tree and top processes. Add `--json` for structured output.
- `bb vps-watch history --hours 24` returns bucketed history (1, 6, 24, 72 or 168 hours) as JSON.
- Commands read the plugin's cache; they never take a new sample or connect anywhere.
- By default the source is the BB server itself, sampled every minute. Check the sample time and `error`/`stale` before claiming current health.
- Configuration lives in Settings → VPS Watch. No restart, cleanup or kill operations are provided.
