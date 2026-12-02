# Start recovery

`orq start inspect <reservation>` prints JSON for a pending start owned by the current project. It does not modify leases. Unknown outcomes keep their slot, regardless of age or missing host history.

`orq start reconcile <reservation>` retires only the pending intent when exactly one persisted successor names that reservation and matches its project, unit, instance, model and resource claim. The successor remains leased and counted. The command returns 4 for UNKNOWN, without changing the intent. Both operations hold the machine lock. Other projects' reservations are rejected.

There is no force or operator assertion of non-entry. A historical CLI error such as “Model gemini-4-neon is not advertised by provider antigravity-2” is insufficient by itself to cancel a reservation: it lacks evidence binding that invocation to a verified pre-dispatch refusal. This command does not resolve such legacy uncertainty.

New worker, review and decision reservations reject models explicitly marked unavailable in the local registry before acquiring a resource claim or invoking T3. Refresh capabilities through the existing sync command. This check cannot detect an external capability change after sync; external failures still retain pending intent.
