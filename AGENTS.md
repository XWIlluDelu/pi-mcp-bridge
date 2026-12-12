# Development principles

This is an early-stage project. Support the current per-request MCP protocol
(`2026-07-28`) alongside standard initialize-based MCP (`2025-11-25` through
`2024-11-05`) so both modern stateless agents and existing local MCP clients
work out of the box, and support the current Bridge control protocol across
Linux and macOS. Judge live owner compatibility by the wire contract and the
operation's required capability. Remove obsolete Bridge-internal protocol
versions and their code, fixtures and documentation.

Use `package.json` as the single Bridge product version source. Product releases
identify components. Owner reads use the explicit contract in `src/read/context-read.mjs`;
change it only for incompatible read semantics, never for a product release alone.
Keep control-interface checks independent. Main releases use a plain semantic
version and a matching Git tag.
During rapid development, auto-dev stays on the current `-dev.N` version series.
Increment N without reusing earlier values in that series, including after a main
sync. Keep the base version until the user starts a new release series; a bug fix
does not imply a patch-version bump. Remove the suffix when publishing main;
do not duplicate the product version in another release counter.

Keep optional adapters in `integrations/` outside the Bridge package and
deployments. Adapter-only changes do not bump or redeploy Bridge.

Ownership evidence is separate from control-interface compatibility. Scope
checks to the target path or exact process, preserve live writers and explicit
local pauses, and allow native replacement or confirmed process exit to end
ephemeral claims. A fresh registration is not a translation of an old endpoint.

Project quality, clear semantics and a simple correct design take precedence
over implementation effort, minimal diffs and uninterrupted operation. Refactor
when needed; do not replace obsolete mechanisms with generic compatibility,
migration or recovery frameworks.

Preserve user data, current native Pi capabilities, authorization, identity,
concurrency and actual in-flight-work protections. Native history projection and
the raw snapshot used for fork are current functionality, not Bridge-version
compatibility. Production changes, interruptions and deployment require the
authorization given for that operation; source cleanup does not authorize them.
