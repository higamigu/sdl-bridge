# Python Configured Command Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Match Python consumer command execution to JS shell behavior and custom-hook environment contract.

**Architecture:** Share a subprocess shell runner for schema command endpoints and custom output commands, terminating the process group on POSIX timeouts. Custom hooks receive `SDL_BRIDGE_SOURCE`, absolute `SDL_BRIDGE_SDL_PATH`, and the SDL's SHA-256 as `SDL_BRIDGE_HASH`; existing cwd, timeouts, output checks, and errors remain.

**Tech Stack:** Python 3.10+, `subprocess`, pytest.

**Spec:** `docs/superpowers/specs/2026-12-16-python-command-parity-design.md`

## Global Constraints

- Configured commands are trusted project configuration and execute through a shell, matching JS.
- Preserve the current 30-second source command timeout and 300-second custom hook timeout; terminate command process groups on POSIX when a timeout occurs.
- Preserve config-relative cwd behavior and existing output/error contracts.
- Pass through the ambient environment and set the three documented `SDL_BRIDGE_*` variables for custom hooks.

## Review Focus

- Shell pipelines/redirections must work and produce SDL from stdout for command sources.
- Custom hook values must use the selected source, resolved snapshot path, and fetched payload hash; pre-existing environment variables must remain available.
- Non-zero exit, missing command, and timeout must continue to become connector/codegen failures, isolated per source by sync.
- Paths containing spaces in cwd/snapshot should not be split or altered by shell execution; test cwd path with spaces.
- Timed-out shell commands must not leave child processes running on POSIX.
- Shell execution is intentionally not safe for untrusted config; configuration remains trusted as documented.

---

### Task 1: Shell execution and custom-hook environment

**Files:**
- Modify: `packages/python/src/sdl_bridge/consumer/sources.py`
- Modify: `packages/python/src/sdl_bridge/consumer/sync.py`
- Test: `packages/python/tests/test_consumer_sources.py`
- Test: `packages/python/tests/test_consumer_sync.py`

**Interfaces:**
- Source command endpoint remains `fetch_sdl(endpoint, config_dir, ...) -> SdlPayload`.
- Custom execution remains internal to `_run_custom`; its caller passes the fetched SDL hash and resolved snapshot path.

- [x] **Step 1: Add failing source-command test**
  Add a test using a command with a shell pipeline or redirection and assert the endpoint returns the expected SDL stdout bytes.
- [x] **Step 2: Run targeted test and verify it fails**
  Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sources.py -k command -q`
  Expected: the shell-operator command fails under current argv-only behavior.
- [x] **Step 3: Add failing custom-hook test**
  Configure a hook command with shell syntax that writes the three `SDL_BRIDGE_*` variables to its declared output; assert source name, absolute snapshot path, exact SDL hash, and an inherited environment value.
- [x] **Step 4: Run targeted test and verify it fails**
  Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sync.py -k custom -q`
  Expected: shell syntax fails or hook variables are absent.
- [x] **Step 5: Add failing timeout child-process test**
  Run a shell command that backgrounds a child and waits, time out with a short explicit timeout, and assert the child process is gone. Verify the test fails before process-group termination is added.
- [x] **Step 6: Implement shell invocation and timeout cleanup**
  Add a shared `commands.py` runner using `shell=True`, creating a new POSIX session and killing its process group on timeout. Wire it into `sources.py` and `sync.py`, preserving cwd, capture behavior, timeout, and nonzero handling. In `sync.py`, pass payload hash and snapshot path into `_run_custom` and provide a copy of `os.environ` augmented with `SDL_BRIDGE_SOURCE`, `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`. Update timeout-precedence tests to observe the shared runner.
- [x] **Step 7: Align documentation**
  Update `README.md`, `docs/DESIGN.md`, and the original consumer plan to document shell execution, trusted configuration, hook environment variables, and POSIX timeout cleanup.
- [x] **Step 8: Run focused test suites**
  Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sources.py tests/test_consumer_sync.py -q`
  Expected: all focused tests pass, including the new shell, environment, and timeout assertions.

### Task 2: Full verification

**Files:**
- No additional code changes unless tests expose regressions.

- [x] **Step 1: Run all Python tests**
  Run: `cd packages/python && .venv/bin/pytest -q`
  Expected: all tests pass.
- [x] **Step 2: Run JS tests/E2E for cross-language regression coverage**
  Run: `cd packages/js && pnpm test`
  Expected: all tests pass.
- [x] **Step 3: Inspect the final diff**
  Run: `git diff --check && git status --short`
  Expected: no whitespace errors; only the approved design, plan, implementation, and tests are modified.
