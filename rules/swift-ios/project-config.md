This file configures the iOS project: Info.plist, entitlements, build settings or package manifests. Review what it exposes and what it ships.

- URL schemes, associated domains and queried schemes that another app or web page can trigger.
- Entitlements: keychain access groups, app groups, iCloud, push and background modes, and whether the change needs each.
- App Transport Security exceptions and arbitrary loads.
- Usage descriptions for newly used protected resources; a missing one crashes at first use.
- Secrets, tokens or endpoints committed in build settings or plists; debug-only flags or tools reaching release configurations.
- Dependencies: new or upgraded packages that handle keys, networking, web content or analytics; branch or range pins instead of exact versions; new sources.
