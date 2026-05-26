# Artifact Policy

`win2claude` needs raw captures and full-fidelity traces for protocol work, but those files must not be mixed with reviewable source changes.

## Runtime Artifacts

These directories are local runtime state and must stay out of Git:

- `.tmp/`
- `.win2claude/`

Use `.tmp/trace` for full-fidelity request traces. A full trace may contain raw headers, raw request bodies, Connect payloads, JWTs, account tokens, or other secrets. It is useful for debugging, but it is not a commit artifact.

Use `.tmp/request-captures` for local request capture output created by `WIN2CLAUDE_REQUEST_CAPTURE_DIR`.

Account stores are runtime artifacts. `.win2claude/accounts.json` and any custom `WIN2CLAUDE_ACCOUNT_STORE` path can contain session tokens, JWTs, proxy configuration, account capability snapshots, cooldowns, and quota data. Do not commit them.

Proxy configuration belongs in the private account store or local environment. Public dashboard/API responses redact proxy passwords, but raw store files and full-fidelity traces may still contain proxy auth material.

## Capture Artifacts

`docs/captures/` is local-only by default. It can contain two kinds of files:

- Commit-safe fixtures: explicitly allowlisted small test fixtures that contain no secrets.
- Local-only captures: raw `.mitm`, mitmweb logs, decode logs, and any capture containing raw upstream traffic.

Capture files are ignored by `.gitignore` unless they are explicitly allowlisted:

```text
docs/captures/**
!docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.bin
!docs/captures/windsurf-full-20260520-1243/decoded/0048.GetChatMessage.response.bin
!docs/captures/windsurf-full-20260520-1243/decoded/0163.GetChatMessage.response.bin
```

Do not delete local captures just to satisfy Git hygiene. Keep them on disk if they are still useful, but do not commit them.

## Redaction Check

Before committing decoded capture text, run:

```bash
npm run check:redaction
```

The redaction check scans commit-safe capture text when such files are allowlisted and fails if obvious raw tokens are present. Passing the check does not make raw traces safe to commit; it only protects fixture paths that are meant for review.

## PR Rule

A code PR should contain source, tests, and deliberate documentation updates. It should not contain incidental local runtime files, account stores, raw traces, raw mitm packages, proxy credentials, raw account capability dumps, or OS metadata.
