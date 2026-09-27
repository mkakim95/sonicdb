# Security policy

SonicDB holds database credentials and connects to production servers, so security reports are taken seriously.

## Reporting a vulnerability

**Do not open a public issue.** Report the vulnerability privately through GitHub:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem, the affected version or commit, and the steps that reproduce it. A proof of concept helps.

You should get a reply within 7 days. Once the report is confirmed, a fix and an advisory are prepared together with you, and you are credited in the advisory unless you prefer otherwise.

## Supported versions

Only the latest release and the `main` branch receive security fixes.

## Scope

In scope:

- saved passwords, SSH keys, or query data exposed to other local users, files, logs or the network;
- TLS or SSH host verification that can be bypassed;
- SQL running without the user's intent: past the read-only mode, the destructive-statement confirmation, or a session the user did not choose;
- code execution through data a database server returns.

Out of scope:

- attacks that need an already compromised macOS account or root access;
- what a user can do with database privileges they already hold;
- findings that only affect unvalidated platforms (anything other than macOS).
