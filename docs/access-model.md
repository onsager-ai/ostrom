# Simplified access model

The internal capability registry keeps its existing permission labels for compatibility. New API
and service code can use the derived descriptor in `src/platform/access-model.ts`.

Each operation has a compact access descriptor:

- **Tier** — `public`, `scoped` or `privileged`
- **Binding** — `none`, `lane`, `owner`, `service` or `local`
- **Operation** — `read` or `write`
- **Proof** — the credential or caller evidence the existing route still requires
- **Enforcement** — always `route-specific`, because one capability can have different CLI,
  MCP and HTTP controls

Examples:

| Existing permission | Descriptor |
| --- | --- |
| `public_status` | `public / none / read` |
| `authenticated_reader` | `scoped / none / read` |
| `lane_owner`, `lane_writer` | `scoped / lane / read-or-write` |
| `verified_owner` | `privileged / owner / read-or-write` |
| `hayek_service_token` | `privileged / service / read-or-write` |
| `operator_socket` | `privileged / local / read-or-write` |

The descriptor is derived from the capability registry. It is a compatibility-facing description,
not an authorization decision. Route-specific checks, caller-thread checks and socket-only rules
remain authoritative. A dedicated service must enforce those checks explicitly.
