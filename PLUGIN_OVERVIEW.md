## What you get

A VPS Watch dashboard for the machine that runs your BB server: ring gauges for CPU, memory and root disk, live network and disk IO rates, interactive history charts from one hour to seven days, and the top processes by CPU or memory. A compact widget in the sidebar footer shows CPU, RAM and disk at a glance, and the navigation item gets a badge only when something needs attention.

## How it works

By default the plugin reads Linux counters (`/proc`, `df /`) on the BB server once a minute. No SSH, agent or network access. You can instead point it at another Linux VPS over SSH, or import history from the optional collector in `collector/`. Samples stay in the plugin's own SQLite database for eight days.

## Requirements

A Linux BB server (or Linux SSH target) with `/proc/meminfo` MemAvailable, `awk`, `cat` and `df`. Collection runs while BB runs. There are no push alerts, restarts or cleanup actions.
