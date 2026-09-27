# Licensing

SonicDB is dual-licensed. You can use it under either of these licenses:

1. **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). The full text is in [LICENSE](LICENSE). This option is free.
2. **A commercial license** from the copyright holder, Merey Kakim. Its terms are agreed in writing.

Copyright © 2026 Merey Kakim.

## Using SonicDB under the AGPL

The AGPL lets you use, study, change and share SonicDB, including at work. If you distribute SonicDB, or a modified version of it, you must license your changes under the AGPL and provide the complete corresponding source code. The same applies when users interact with a modified version over a network. The license text is authoritative. This summary is not legal advice.

## When you need a commercial license

A commercial license is for organizations that cannot or will not accept the AGPL's conditions. For example, you might:

- ship SonicDB, or code taken from it, inside a proprietary product;
- distribute a modified build without publishing your changes;
- work under a company policy that forbids AGPL software;
- need warranty, indemnity, invoicing or support terms that the AGPL does not provide.

To ask about a commercial license, email **kakimerey@gmail.com**. Include your organization's name, the number of users, and how you plan to use SonicDB.

## Contributions

Every contribution needs a signed [Contributor License Agreement](CLA.md). The agreement lets the project offer contributed code under both licenses above. You keep the copyright in your work. See [CONTRIBUTING.md](CONTRIBUTING.md) for how signing works.

## Name and logo

The AGPL covers the code. It grants no right to use the SonicDB name or logo for a modified version, or in a way that suggests the project endorses it. If you distribute a fork, give it a different name.

## Third-party components

SonicDB depends on open-source libraries that keep their own licenses. CI allows only licenses compatible with both options above. The policy is defined in [`src-tauri/deny.toml`](src-tauri/deny.toml) for Rust crates and in [`scripts/check-licenses.mjs`](scripts/check-licenses.mjs) for npm packages.
