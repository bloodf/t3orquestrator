# Start recovery

`orq start inspect <reservation>` prints JSON for a pending start owned by the current project. It does not modify leases. Unknown outcomes keep their slot, regardless of age or missing host history.

`orq start reconcile <reservation>` retires the pending intent when exactly one persisted successor names that reservation and matches its project, unit, instance, model and resource claim. The successor remains leased and counted. The command returns 4 for UNKNOWN, without changing the intent. Both operations hold the machine lock. Reconciliation also holds the project lock. Other projects' reservations are rejected.

There is no force or operator assertion of non-entry. Historical error text alone is insufficient. One narrow native desktop migration also checks positive invocation provenance:

- The controller is stopped, the first launch and attempt match the reservation and failed route, its run began within 30 seconds of reservation, and no successor or conflicting unit lease exists.
- The exact synchronous CLI rejection names the reserved model and provider, has an intact advertised-model list and is recorded as `start-failed` without a thread identity.
- Project configuration names native T3 `v0.1.13-nightly.20261125.5258`. Its generated desktop wrapper, Electron executable and `app.asar` must be unchanged since before the reservation. Paths must be regular and canonical; custom wrappers refuse.
- The entire archive matches reviewed SHA-256 `dd2b6994e25d91b29af1087277160d3abdb409b735d98c36a3f8299e729b634f`. That native implementation returns this model-selection rejection before thread creation. Reading and hashing the existing artifact does not launch or modify T3.

Only this conjunction establishes `native-refusal-verified`. Reconciliation first preserves the original reservation and bound proof in `.orq/start-recovery/<reservation>.json`, syncs the record directory, then cancels the proven non-start through the existing lease API. Inspection performs no cancellation. The artifact hash has a 300 MiB read bound and a cooperative five-second deadline. Changed versions, artifacts, metadata, truncated identifiers, timeouts and generic failures remain UNKNOWN. No historical provenance is inferred from missing thread history or a dead PID. Filesystem history and native installation metadata are trusted under the cooperating-command contract, not against a privileged actor or clock rollback.

New worker, review and decision reservations reject models explicitly marked unavailable in the local registry before acquiring a resource claim or invoking T3. Refresh capabilities through the existing sync command. This check cannot detect an external capability change after sync; external failures still retain pending intent.
