# Distributed Worker Lease + Virtual Clock Expiry

Demonstrates `sim.clock.sleep()` racing a slow worker (`2s` vs `10s`) against a `5s` lease expiration TTL — completing in **<15ms of real wall time** without mutating global `setTimeout`.

## Commands

```bash
# 1. Buggy worker writes after its lease expired (exit 1)
reachgate run examples/lease-expiry/checks.mjs

# 2. Fixed worker checks its fencing token atomically before committing (exit 0)
reachgate run examples/lease-expiry/checks.mjs#fixed
```
