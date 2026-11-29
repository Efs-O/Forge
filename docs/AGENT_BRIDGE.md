# Cross-machine agents

The agent bridge connects two explicitly paired Forge installations. It is off
by default. It exposes native Forge chats and, when separately permitted, new
Codex tasks. It does not expose the local control server or arbitrary HTTP routes.

Configure `agent_bridge` in the owner's `policy.yaml` on each machine. This block
is refused in `config.yaml`, including installations without a policy file.
Use different workspace UUIDs and the absolute workspace root for each machine.
Only a window opened on that configured root may own the bridge listener.

```yaml
agent_bridge:
  enabled: false
  port: 8796
  machine: desktop
  peer:
    machine: laptop
    url: http://100.64.0.2:8796
  workspace:
    id: 11111111-1111-4111-8111-111111111111
    root: /absolute/path/to/workspace
  expose: [forge]
  allow_unrestricted_cli: false
  max_hops: 20
```

Replace the example address, UUID and root with actual values. On the laptop,
reverse the machine labels and use the desktop's Tailscale IP. The URL must be
an HTTP Tailscale IPv4 literal with an explicit port and no path or credentials.
Never use the control-server port. On Windows use an absolute Windows root.

Run **Forge: Pair agent bridge** on one machine, generate a bundle for the other
machine's workspace UUID, and import that secret bundle with the same command
on the other installation. The bundle contains a secret: transfer it privately,
do not place it in a repository, transcript or command line. Forge stores it in
VS Code SecretStorage. Pairing alone does not enable the bridge or prove a link.

Expose only the bridge listener through an owner-configured Tailscale TCP share,
restricted by ACL to the paired machine. Do not share the Forge control server.
After configuring both sides, explicitly enable the policy block on each side.
Use **Forge: Unpair agent bridge** on both machines to revoke their copies.
Re-pairing creates a new pairing identity and secret.

## Authority

Native Forge work uses the receiving machine's existing tool policy. Enabling
Codex additionally requires `expose: [forge, codex]`,
`allow_unrestricted_cli: true`, and an exact configured
`codex_target: { model: ..., effort: ... }`. These are new unrestricted CLI
tasks: Forge approval cards do not gate their tools. Review this authority before
enabling it. No model, root, endpoint or proof supplied by a task overrides policy.

Bridge chats and descendants retain provenance and a bounded hop chain. They
cannot address unrelated owner sessions or notify the owner through local tools.
Results return through the bridge verdict. Follow-ups can select only chats
owned by the same pairing, workspace and thread. Codex follow-ups are not offered.

## CLI

Read the live `~/.forge/agent-bus/README.md` and `forge.sh` usage header first.
On Windows run the script with Git for Windows' Bash, using its full path.
The client contacts the authenticated local Forge API; it never reads pairing
secrets or dials the remote control server.
It first discovers the unique matching local bridge owner using authenticated
read-only requests. A linked or focused window is not sufficient evidence of
ownership. Ambiguity or an unavailable owner refuses before any task is sent.
The remote conversation UUID selects only the peer's bridge chat; it never
selects a local window. Discovery does not replay a task.

```bash
forge.sh who --machine laptop
forge.sh say codex --machine laptop --new task.md
forge.sh say codex --machine laptop --to <returned-conversation-UUID> followup.md
forge.sh say codex --machine laptop --target codex task.md
forge.sh read-verdict codex <exchange-UUID> --machine laptop
forge.sh ack-verdict codex <exchange-UUID> --machine laptop --sha256 <returned-digest>
```

`send codex forge --machine laptop` uses the same send path. `--model`, remote
steer/stop, owner notifications and file delivery are unsupported. The selected
peer's policy controls the Codex model and effort.

Acceptance is not completion. A receipt reports startup evidence separately from
the exchange UUID. `pending`, timeout and uncertain delivery must never cause an
automatic resend. Read the original exchange's verdict. Collect and retain the
full result before acknowledgement; acknowledgement requires its SHA-256 digest
and leaves a tombstone so a retry cannot execute the same request again.

## Recovery and validation

The bound owner persists accepted work, outgoing requests, results and
acknowledgements. Restarted in-flight work becomes uncertain; it is not replayed
automatically. Results expire after 24 hours, with tombstones retained for 30
days. Disabling or unpairing stops peer operations and retains local evidence.

Unit and integration checks use fake runtimes and loopback-mapped peers. A real
two-machine validation additionally requires both installations, configured roots,
pairing and ACL/share access. Record those live checks separately from automated
test success; a disabled installed bridge is not a proven live connection.
