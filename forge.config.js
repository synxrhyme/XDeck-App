const { FusesPlugin } = require('@electron-forge/plugin-fuses')
const { FuseV1Options, FuseVersion } = require('@electron/fuses')
const path = require("path")

module.exports = {
  packagerConfig: {
    asar: { unpack: '**/esptool.exe' },
    icon: path.join(__dirname, 'icon'),
    // dev-only files: native build leftovers, helper scripts, user settings of the dev machine
    ignore: [
      /^\/(build|bin|src|firmware-server|\.vscode|\.claude)(\/|$)/,
      /^\/binding\.gyp$/,
      /^\/resources\/assets\/(config\.json|temp|install_python\.ps1|conversion_tables\.js)$/
    ]
  },
  rebuildConfig: {},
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