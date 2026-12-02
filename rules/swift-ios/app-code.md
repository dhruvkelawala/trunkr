This is Swift or Objective-C app code. Review the behaviour the change introduces, tracing each changed function to the screens, links, background work and network calls that reach it.

Security
- Secrets and personal data: keys, passwords, session tokens and personal data must stay in the Keychain with the intended access class. Flag any path that logs them, stores them in `UserDefaults`, files, the pasteboard, analytics, crash reports or backups, or passes them to a web view or extension.
- Entry points from outside the app: universal links, custom URL schemes, push notification payloads, QR codes, the pasteboard, share and app extensions. Trace attacker-controlled fields to navigation, network, file or web view sinks. A link that skips a lock, biometric check or confirmation is a finding.
- Web views: script message handlers, origin checks and navigation allow-lists.
- Authentication gates: biometric or passcode checks that can be bypassed through backgrounding, state restoration, a race with lock state, or a second route to the same action.
- Network: trust evaluation or pinning changes, and server responses trusted to decide security-relevant behaviour.

Performance
- Main actor: disk, database, large decoding or synchronous network on the main thread.
- SwiftUI: state that invalidates a large view tree on every change, unstable identity in lists, heavy work in `body`, and observed objects recreated on each render.
- Concurrency: tasks that outlive their view and are never cancelled, unbounded task groups, repeated network or database work caused by re-subscription, and timers or polling that drain battery.
- Memory: retain cycles in closures and tasks, unbounded caches and large images held in memory.

Correctness and concurrency
- Data races: mutable state shared across actors or queues, non-`Sendable` values crossing isolation, `@unchecked Sendable`, and actor re-entrancy across an `await` that invalidates a check made before it.
- Double submission from repeated taps; state after backgrounding, termination and offline; stale data shown as current.
- Money and other exact quantities use `Decimal` or integer types; no `Double`, no unit confusion.
- Force unwraps, `try!` and unchecked indexing on data from the network, links or storage.
- Compatibility with stored data and server responses already in production; migrations of local storage.

Report a design concern only with the concrete failure it leads to. Do not report naming, formatting or comment preferences.
