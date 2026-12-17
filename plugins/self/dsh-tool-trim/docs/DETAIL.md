# Tool trim

Removes selected tools from the tool schema that DSH sends with each model
request.

## Why

Each registered tool contributes its name, description and complete JSON
Schema to every request. In this profile the tool block is about 16,500 tokens
across 58 tools — larger than the system prompt itself, and paid again on every
turn. A tool that is never called still costs its full schema.

Hiding a tool at the registry level is the only saving that applies to every
future request. Compressing history saves once; trimming the schema saves on
each turn.

## What it does

For every Agent it creates, the plugin calls `tools.restrict({ deny })` on that
Agent's scope. Restrictions intersect down the scope chain and mask only
*inherited global* registrations, so a preset's own scoped tools are never
touched.

Names in the deny list that are not registered yet stay pending and are retried
on a bounded schedule and whenever the global tool set changes. A name that
never registers is simply skipped — a bad list never fails a session.

## Configuration

```yaml
- insert:
    - id: tool-trim
      name: 'dsh-tool-trim'
      config:
        deny:
          - acp_status
          - acp_cache
```

- `deny` — global tool names to hide. Omitted or empty falls back to the
  defaults: `acp_status`, `acp_cache`, `acp_read_original_image`,
  `unlag_refresh`.

## Limitations

- Unknown names are skipped silently; there is no diagnostic surface yet.
- Hiding a tool removes it for every Agent in the profile. A hidden tool cannot
  be restored per session.
- Tools registered into an Agent's own scope (rather than globally) are not
  affected.
