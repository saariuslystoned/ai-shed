# Third-party notices

The local Muse ACP bridge and its in-bridge muse-agent-acp adapter use
these pinned packages:

- `@agentclientprotocol/sdk@2.15.0` (Apache-2.0):
  <https://github.com/agentclientprotocol/typescript-sdk>
- `acpx@0.27.4` (MIT): <https://github.com/openclaw/acpx/releases/tag/v0.27.4> (source tag `47803d471b470f25460d1faa12a3d1bcb10dbb5c`)
- `@modelcontextprotocol/sdk@1.30.0` (MIT):
  <https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.30.0>
- `zod@4.6.5` (MIT): <https://github.com/colinhacks/zod/tree/v4.6.5>

The bridge reuses ACPX's runtime and does not copy its implementation into
this repository.
