# The Application to control the XDeck (by synxrhyme & Schmotzgi)!

First release is beta, some features like white-mode will be implemented soon, pure functionality is rudely implemented.
Please don't judge my messy code, I'm working on improving the quality.

## Releasing a new version (Windows)

Installed apps check GitHub Releases of `synxrhyme/XDeck-App` (via update.electronjs.org) and update themselves.

1. Raise `version` in `package.json` (e.g. `1.0.1`); updates only go to higher versions.
2. Set a GitHub token with `repo` rights: `$env:GITHUB_TOKEN = "<token>"`
3. `npm run publish` builds the Squirrel installer and uploads it as a **draft** release `v<version>`.
4. Publish the draft on GitHub. From then on every installed app downloads it within ~10 minutes and offers a restart.

New users install via `XDeck-Setup.exe` from the latest release. User settings live in `%APPDATA%\XDeck` and survive updates.
