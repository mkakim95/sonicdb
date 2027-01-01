# Optional Homebrew distribution

The supported channels are listed on the [installation page](../install.md). Treat the custom tap as a candidate until a normal install, launch and uninstall have passed on a clean Mac. Never disable Gatekeeper or remove quarantine attributes to make a cask work.

Use the existing public release repository as an explicit Git tap. After verifying the published DMG, prepare a local Git repository with `Casks/sonicdb.rb` using the [release checklist](../superpowers/plans/2027-01-01-free-distribution.md#optional-homebrew-path-c-g). Pin both the versioned release URL and the exact SHA-256. Run Ruby syntax and Homebrew checks in an isolated test installation, then verify first launch, update discovery and removal. Keep user data intact. Only publish and advertise this route after acceptance. Revalidate each release.
