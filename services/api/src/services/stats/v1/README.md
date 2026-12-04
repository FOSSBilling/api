# Stats v1

Base path `/stats/v1`.

- `GET /` serves charts for release sizes, PHP requirements, patches per
  version line, and releases per year.
- `GET /data` returns the aggregated chart data as JSON.

Both public endpoints use a 24-hour response cache. The JSON route also caches
its aggregates in KV for 24 hours. A miss in that aggregate cache uses the shared
[Versions release loader](../../versions/v1/README.md), which can fetch GitHub
releases. It can serve previous release data after a failed refresh. With an
upstream failure and no usable release data, `/data` returns `503`.
