# Python Configured Command Parity — Design

## Intent

Make Python consumer commands behave like their JavaScript counterparts so shared configurations and custom hooks work consistently.

## Goals

- Run schema `command` endpoints and custom output commands through a shell, supporting configured shell syntax such as pipes and redirections.
- Give custom hooks `SDL_BRIDGE_SOURCE`, `SDL_BRIDGE_SDL_PATH` (absolute snapshot path), and `SDL_BRIDGE_HASH` (fetched SDL SHA-256), preserving the caller's environment.
- Preserve current cwd, timeout, output tracking, and failure reporting behavior.
- Cover behavior with focused regression tests.

## Non-goals

- Shell-escape configured commands or treat configuration as untrusted input; commands are trusted project configuration, matching JS behavior.
- Change endpoint output semantics, custom outputs, or lockfile formats.

## Approach

Replace Python's `shlex.split` + direct argv invocation with shell execution in the two configured-command paths, through a shared runner that terminates the process group on POSIX timeouts. Pass the three documented environment variables to custom hooks, using the already resolved snapshot and payload hash. Keep current working directories and timeouts.

This is preferred over retaining argv-only execution because that would preserve a behavioral mismatch with JS and break commands that rely on shell syntax.
