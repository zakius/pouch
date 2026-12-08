# Pouch

A Firefox and Chromium extension that saves pages to read-it-later services. The README covers building, checks and the layout.

- Every push to `main` is a public release: `.github/workflows/release.yml` bumps the version, signs on AMO and publishes a GitHub release. Work on a branch with a PR, and say that merging releases before you merge.
- The Karakeep, Linkwarden and LinkAce backends have never run against live servers; the owner treats them as experimental. Say so when a change depends on how their real API behaves.
