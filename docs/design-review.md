# SDL Bridge v1 design review

Reviewed [DESIGN.md](../DESIGN.md), the rulings in [PLAN.md](../PLAN.md), and the [v1 protocol schema](../protocol/v1-schema.json) at `349b904`. The acceptance cases below are proposed checks for the main agent.

## High priority

### 1. A valid operation edit can leave generated types stale

Section 5.3 skips codegen when the SDL hash and previously recorded artifacts match. Adding a valid field to an operation changes neither value. The operation validates, the old generated file passes the tamper check, and ordinary `sync` can skip the work indefinitely. Adding a new `generates` target has the same problem because the old lock entry has no record of that path.

Define which documents and generation settings determine each output, including how inline codegen inherits `source.documents`. Use those inputs in the skip decision and specify what triggers regeneration in watch mode. Define how an existing v1 lock entry with no input record gets refreshed. **Acceptance:** change only an operation while the server returns `304`. Watch should regenerate its types once. Add a generated target and run ordinary `sync`. The new path should exist and appear in the lockfile. A second sync with identical inputs should preserve mtimes.

### 2. Concurrent writers can lose lock entries or overwrite another source’s output

The mutex in §5.3 belongs to one coordinator. A bundler watching source A and a CLI syncing source B can both read the same lockfile, add different entries, and replace it. Both processes can report success while only one entry survives. Even within one coordinator, two sources can claim the same SDL path and publish different hashes for the same file.

Define writer ownership across processes, including whether a competing writer waits or exits before touching files. Give each resolved output path one owning source. **Acceptance:** overlap two processes against one lockfile. Every successful update must survive with matching disk hashes. Configure two sources with the same SDL destination and require a diagnostic naming both before either writes there.

### 3. Strict CI can pass while the backend schema fails to load

After a successful extraction, §4.5 retains the last good SDL on error. Its ETag and bytes can still match the lockfile, satisfying both strict checks in §6.2 while `/v1/health` reports `error`. CI can therefore report success for a backend revision whose schema cannot be extracted.

For a live v1 endpoint, require a `ready` health response with the expected hash and define an exit code for extraction failure. A static `ciSource` can attest only to the published artifact. **Acceptance:** sync a healthy schema, introduce a Python syntax error, then run strict `check` against the live endpoint. It should report the extraction failure even while the cached SDL is available. Repair the error without changing the SDL and the check should pass.

## Medium priority

### 4. Artifact failure needs a recovery rule independent of backend edits

Section 5.3 writes the SDL before running generators and advances the lockfile last. If a generator fails, the disk can contain the new SDL alongside old generated types. The watcher deduplicates events by `lastProcessedHash`, but the design leaves open when a generation counts as processed and what triggers recovery on a quiet backend.

Define completion at successful lockfile publication. Keep failed work pending and specify a bounded retry or explicit recovery action for custom commands with side effects. **Acceptance:** fail generation once, restore the generator, and leave the backend untouched. The documented recovery path should bring the SDL, types, and lock entry to the same generation.

### 5. Git checkout can change the bytes used by offline tamper checks

Section 6.2 hashes working-tree bytes. A clean Windows checkout with `core.autocrlf=true` can expand LF text to CRLF in a committed snapshot or generated TypeScript file. The lock entry created on Linux then reports tampering before the developer has edited anything. Acceptance case 6 covers producer hash consistency and misses this checkout boundary.

Document the Git attributes and generator line endings needed for byte-stable committed artifacts, including custom tracked outputs. **Acceptance:** commit generated files on Linux, check them out with Windows line-ending conversion enabled and the documented attributes, and run offline `check` before any sync. It should pass and still detect a real content edit.

### 6. The hook examples miss two normal consumer paths

The backend hook manifest and Python project both live under `packages/python` (§§4.8 and 7). A standard remote `pre-commit` hook looks for its manifest at the repository root. Its isolated Python environment also needs the consumer application's import dependencies to extract the schema. On the frontend, the Lefthook filter in §6.5 omits `.mts` and `.mjs`, although §6.1 supports operations in both. A commit touching only one of those extensions can bypass validation.

Document a consumer-local hook that runs in the backend project environment, or supply a discoverable remote hook with a working dependency strategy. Align the frontend trigger with supported documents. **Acceptance:** a fresh consumer can invoke the documented backend hook on a Strawberry target that imports an application dependency. Staging an invalid operation only in `.mts` or `.mjs` triggers the frontend guard.

### 7. The canonical hash cannot distinguish changes to applied custom directives

Section 3.1 uses `graphql.print_schema`. With the project’s `graphql-core` printer, adding `@tag` to a field while keeping its directive definition produced identical sorted SDL. A downstream tool that consumes directive applications would receive neither the annotation nor a changed hash.

Decide whether directive applications belong to the v1 export contract. **Acceptance:** use two schemas differing only in the field annotation. If supported, their exports must preserve that difference and have distinct hashes. If excluded, document the limitation where users choose a source for directive-dependent tooling.

### 8. A single edited snapshot can satisfy several exit-code rules

If a tracked SDL file is edited to remove a queried field, operation validation calls for exit `1` and tamper detection calls for `3`. If that file is deleted, §§6.1–6.3 assign both `5` and `3`. The single `exitCode` in the JSON formatter needs a precedence rule, especially when multiple sources finish in different orders.

Specify precedence for `check` and retain the applicable diagnostics per source. **Acceptance:** cover a removed field in a tampered snapshot, a missing tracked snapshot, and simultaneous failures in two sources. Reversing source order must produce the same exit code.
