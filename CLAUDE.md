# Notes for agents

## Keep everything in step

A change people can see is not finished until every place that describes it says the same thing. When you change a
command, flag, environment variable, service, default, or the way Lookalyke is deployed, update each place below that
mentions it, in the same piece of work. If a place is out of reach (another repository, a publish only the owner can
do), say what is left and where.

| Place | What to update |
| --- | --- |
| Docs in this repository | `README.md`, `docs/*.md`, and a `CHANGELOG.md` entry for anything a user would notice. |
| npm (`lookalyke`) | Built from `packages/server`. Its page is `packages/server/README.md`, which only changes on npm when a new version is published. Releasing is in `docs/releasing.md` (bump the version there too). Publishing needs the owner's npm two-factor sign-in, so leave that step to them. |
| GitHub (`jviars/lookalyke`) | The README is the front page. Keep the repository description and topics current (`gh repo edit`); the description counts the services ("and 24 more APIs"), as does the README header. Each release gets a `vX.Y.Z` tag and a GitHub Release from the changelog. |
| Website (lookalyke.dev) | A separate repository, `jviars/lookalyke-website` (checked out as `Lookalyke_Website` next to this repository). Cloudflare Pages deploys its `main` branch. Docs are in `src/content/docs/docs/`; commands and links in `src/data/quickstart.ts`; the services in `src/data/lookalyke.ts` mirror `packages/dashboard/src/data/catalog.ts`, with `env` and `curl` exactly as the Connect tab shows them. The sample health response in `src/components/HowItWorksSection.tsx` shows the current version. Run `pnpm build` there before pushing. |
| Railway template | `https://railway.com/deploy/lookalyke` builds this repository with `railway.json` and the `Dockerfile`. If the port, volume, health check or required variables change, the template's settings in Railway need the same change. |

Not every change touches every place: an internal refactor needs none of this, and a bug fix may need only a changelog
entry. Check each row and skip only the ones that really don't apply.
