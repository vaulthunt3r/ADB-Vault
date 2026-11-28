# Verification scope

ADB Vault is a public preview for Windows x64. Passing automated
checks does not establish compatibility with every phone, Android version,
driver, network or security product.

## Existing runtime validation

- Production TypeScript/renderer/Electron builds and Android helper integrity checks.
- Backend and UI regression suites for device binding, applications, files, screen controls, touch mappings, text input, optional tour and English-only UI.
- Isolated packaged launches and Portable relocation with settings retained.
- Native Windows taskbar/icon inspection, including accessible ICO and AppUserModelID metadata.
- 41 native installer assertions covering current-user installation, a fresh default folder, portable extraction, updates, shortcuts, running-app refusal and data retention/removal.
- Release payload privacy checks, EXE/ZIP integrity and SHA-256 verification.

Physical checks during development used a small number of Android devices.
They included package reads/exports, provider access, screen sessions and mixed
Unicode input on an Android 16 device. Test records and real device identifiers
are intentionally not part of the public source repository.

Inventory fixes were also checked on Android 8.1 and 7.1 phones. The Android 7.1
check covered application/icon reads, PackageManager list comparison, Details,
MIUI XSpace profile separation and two hidden packaged launches with preloading.
This does not establish full feature compatibility on those Android versions.
An Android 7.1 Google split-APK backup was also copied and verified on hardware
using the checksum fallback for firmware without `sha256sum`.

## Release-preparation checks

The publication preparation validates a clean exported source tree, lockfile
installation, build, selected backend/UI checks, documentation links, generated
third-party notices and final source/binary hashes. Screenshots are rendered from
synthetic fixtures, not a personal phone/profile. The local preparation report
records the exact checks completed for the candidate.

## Version 0.1.5 checks — 2026-11-28

- Production build, helper/tool integrity and all 603 backend tests passed.
- 31 release UI scenarios passed for confirmations, language, the optional tour and screen controls. The 54 Apps/device/operations-row scenarios checked immediately before the version update were retained as evidence; application code did not change during packaging.
- The packaged application reported version 0.1.5 and saved the device-preload setting through the real desktop bridge. Both initial Portable launch and launch after moving the extracted folder passed with the setting retained and no renderer errors.
- Installer payload and Portable ZIP integrity passed. Source and packaged payload checks found no personal profiles, local identity matches or known device identifiers. The bundled application files matched the current build.
- The native installer wizard and all-users elevation were not repeated for this version. These checks do not replace hardware coverage across Android devices.

## Remaining coverage

- The final visible installer flow and all-users elevation under a separate Windows account have not received a full interactive retest after the destination fix.
- Broad OEM/Android-version coverage is not established. API 25 is the application inventory helper's target minimum; storage statistics and phone-provider actions require API 26. These limits are not a certification matrix.
- Root, managed/secondary profiles, device cameras, provider restrictions and native gamepad support need device-specific validation.
- Builds are unsigned. No SmartScreen reputation or third-party antivirus certification is claimed.
- No external security audit or network penetration test has been performed.

See [development instructions](docs/DEVELOPMENT.md) for repeatable commands and
[release notes](docs/releases/v0.1.5.md) for the user-facing limitations.
