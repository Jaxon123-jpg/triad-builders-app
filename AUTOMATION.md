# Community data refresh

`npm run update:communities` checks the existing community pages, then scans each listed builder's website links and sitemap for additional Triad community pages. It updates prices when a price is clearly posted. If a page loads but no current price can be clearly read, the old displayed price is cleared so visitors see the contact-builder fallback instead of a potentially stale amount. A community is removed when its page explicitly says it is sold out/closed, returns HTTP 410, or returns HTTP 404/a not-found page on three consecutive daily checks. Removed entries are retained in `communities-archive.json` for recovery. Other page failures and blocked requests leave the previous listing in place.

New communities are added only when the page provides a North Carolina ZIP and city, looks like an active new-home community, and falls within the existing ZIP coverage footprint or within five miles of one of its current ZIP centroids. Existing outlier ZIP codes remain excluded. Newly accepted ZIPs are geocoded and added to `zip-coordinates.json` so the map can display them.

The GitHub Actions workflow runs at 12:05 a.m. America/New_York time (including the daylight-time shift), and can also be started from the repository's **Actions** tab with **Run workflow**. It commits refreshed data to `main`; the site host must deploy from that branch for visitors to receive updates. The workflow uses GitHub's built-in token, so repository Actions permissions and branch rules must allow workflow commits. GitHub scheduled workflows run from the default branch.

The page no longer prints a checked date beside each price. `community-sync.json` keeps the machine-readable run time and change counts.
