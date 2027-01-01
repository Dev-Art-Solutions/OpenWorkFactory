# Security policy

## Supported versions

OpenWorkFactory is pre-1.0. Only the latest commit on `main` and the latest release receive security fixes.

| Version | Supported |
| --- | --- |
| `main` | yes |
| 0.1.x | yes, once released |
| anything older | no |

## Reporting a vulnerability

Please do not open a public issue for a vulnerability.

- **Preferred:** GitHub's private vulnerability reporting, under the repository's **Security** tab ("Report a vulnerability"). It reaches the maintainers only.
- **If that option is not shown:** open an issue titled "Security contact request", with no details. A maintainer will reply with a private channel.

Please include:

- the affected version or commit;
- what an attacker can do, and what they need first (local access, a crafted task, a malicious model answer, a malicious repository);
- the steps to reproduce.

A maintainer will acknowledge the report, and agree a disclosure date with you once the issue is confirmed.

## What is in scope

OpenWorkFactory runs work produced by models and by people it does not fully trust. A report is in scope when one of these boundaries fails:

- **Tenant and project scope.** One workspace or project reads or changes another's tasks, artifacts, knowledge or decisions.
- **Approvals.** Something is delivered, merged or deployed without the approval recorded for that exact artifact digest or commit, or with an approval that went stale.
- **Secrets.** A credential reaches a model prompt, a log, an artifact, the doctor output, or a build step that should not see it.
- **Sandboxes.** A build or QA step reaches the host's home, credentials or network when its policy denies it.
- **Path handling.** An artifact, workspace or delivery writes outside its folder.
- **Plugins and packs.** Unapproved code runs through the plugin or pack gates.
- **Supply chain.** A pinned upstream, lockfile or workflow action can be swapped without the checks noticing.

What is enforced today, how it is tested, and the open risks are listed in [Isolation and supply chain](docs/security/isolation-and-supply-chain.md). A risk listed there as open is known; a report that shows a practical attack on it is still welcome.

## Out of scope

- Vulnerabilities in the vendored upstream projects (Archon, the Archon Software Factory, Harness²) that OpenWorkFactory does not make reachable. Please report those upstream. If OpenWorkFactory's use makes one exploitable, that is in scope here.
- Attacks that need control of the machine or the OWF home already.
- A model producing wrong or harmful content that the gates catch and refuse as designed.

## For operators

- Keep the server on loopback (the default), or put a reverse proxy with authentication in front of it.
- Give inference profiles secret references (`env:NAME` or `secret://…`), never literal keys.
- Install only plugins you have reviewed, and list them in `OWF_APPROVED_PLUGINS`.
- Run `bash scripts/owf doctor` after every upgrade ([Upgrading](docs/operations/upgrade.md)).
