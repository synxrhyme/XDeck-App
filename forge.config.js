const { FusesPlugin } = require('@electron-forge/plugin-fuses')
const { FuseV1Options, FuseVersion } = require('@electron/fuses')
const path = require("path")
const { execSync } = require("child_process")

const service_dir = path.join(__dirname, "service")
const service_exe = path.join(service_dir, "target", "release", "xdeck-service.exe")

module.exports = {
  packagerConfig: {
    asar: { unpack: '**/esptool.exe' },
    // the Rust service ends up as resources\xdeck-service.exe (device.js starts it from there)
    extraResource: [service_exe],
    icon: path.join(__dirname, 'icon'),
    // dev-only files: native build leftovers, helper scripts, user settings of the dev machine
    ignore: [
      /^\/(build|bin|src|service|\.vscode|\.claude)(\/|$)/,
      /^\/binding\.gyp$/,
      /^\/resources\/assets\/(config\.json|temp|install_python\.ps1|conversion_tables\.js)$/
    ]
  },
  rebuildConfig: {},
  hooks: {
    // package/make/publish always ship a fresh service build (needs Rust: https://rustup.rs)
    generateAssets: async () => {
      execSync("cargo build --release", { cwd: service_dir, stdio: "inherit" })
    }
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        name: 'XDeck',
        setupExe: 'XDeck-Setup.exe',
        // shown in "Apps & Features"; Squirrel needs a URL here, not a path
        iconUrl: 'https://raw.githubusercontent.com/synxrhyme/XDeck-App/master/icon.ico',
        setupIcon: path.join(__dirname, 'icon.ico')
      }
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
      config: {
        icon: path.join(__dirname, 'icon')
      }
    }
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-auto-unpack-natives',
      config: {}
    },
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true
    })
  ],
  publishers: [
    {
      name: '@electron-forge/publisher-github',
      config: {
        repository: {
          owner: 'synxrhyme',
          name: 'XDeck-App'
        },
        prerelease: false,
        draft: true
      }
    }
  ]
}