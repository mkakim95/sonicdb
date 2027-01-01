# SonicDB 0.1.7 — Free distribution for macOS

## Release brief

A developer arriving at GitHub can see what SonicDB does, check how it is licensed, install a universal Mac build, run a first query and find help. The maintainer can ship each release with **USD 0 in additional service, hosting, signing and distribution fees**, using the existing Mac and internet connection. The budget applies to development, testing, publication, downloads and subsequent updates. End users need no SonicDB account, payment or subscription.

The baseline is public v0.1.6, source `02e2da8`. The [older SQL Productivity plan](../plans/2026-12-13-sql-productivity.md) used 0.1.7 as a working title. See [0.1.6 release notes](../../../CHANGELOG.md) for features already shipped. This document defines the distribution work for the actual next patch.

## Acceptance scenarios

| ID | Scenario | Required evidence |
| --- | --- | --- |
| A | A developer checks permission to use the app at work | Explicit owner-approved terms for code and binaries, with preserved third-party notices. MIT is proposed. It permits commercial use and resale. A noncommercial restriction needs a different decision. |
| B | A newcomer opens either GitHub repository | Consistent source, release, Quick Start, support and license links, three genuine screenshots using fictional data, and a short macOS compatibility statement. |
| C | A newcomer downloads the app | DMG and ZIP have verifiable checksums. The user sees the lack of Apple notarization before downloading. Local source build instructions remain available. No advice to disable OS protection. |
| D | A developer follows Quick Start with a local test server | A two-row result appears after an explicit Run. SQL is never executed on profile save. The guide explains TLS, selected target, local persistence and private tabs. |
| E | A user requests help | Public issue forms accept sanitized English reports. Settings exposes the version and a copyable support link without sending diagnostics or contacting GitHub for feedback. |
| F | An existing user updates | The same trusted updater key, application identifier and signed universal package serve both architectures. No changes to workspace or credential formats. |
| G | A maintainer audits cost | Both repositories stay public. No new services, credentials, paid enrollment, recurring jobs, hosted demo or usage-based dependency. Homebrew is optional and must pass a real install check before being advertised. |

## Boundaries

Use GitHub Releases, Issues and repository documentation. No site, domain, analytics, hosted CI, paid certificates, app stores or AI service is required. Use the current local test tools, disposable data and local packaging. A future service that requires billing makes that route ineligible. Keep a local build path available.

Leave JDBC parsing, imports from other clients, embedded demo data, automatic console selection, new engines, Windows and Linux for separate releases. No change to database drivers, transaction policy, permissions, connection storage or query history.

## Reference points

- [MIT terms](https://choosealicense.com/licenses/mit/) and [GitHub licensing guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)
- [GitHub Free](https://docs.github.com/en/get-started/learning-about-github/githubs-plans) and [release asset limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas)
- [Apple membership](https://developer.apple.com/programs/whats-included/), [Tauri macOS signing](https://v2.tauri.app/distribute/sign/macos/) and [Tauri updater signatures](https://v2.tauri.app/plugin/updater/)
- [Third-party Homebrew taps](https://docs.brew.sh/Taps) and [official cask requirements](https://docs.brew.sh/Acceptable-Casks)
