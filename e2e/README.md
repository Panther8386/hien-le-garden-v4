# Playwright e2e suite (imported, not yet maintained)

Imported on 2026-12-31 from the retired `Panther8386/hien-le-garden` repo
(`tests/`, last commit `5705cc1`, 2026-09-14), where it ran against an older v4
copy. `tests/e2e/` became `e2e/app/`; `tests/seo/` and `tests/fixtures/` keep
their names. Every `/api/*` call is mocked with `page.route()`, so the suite
only needs a static server over `dist/`.

```sh
npm run build
npx playwright install chromium-headless-shell   # once per machine
npx playwright test --project=v4
```

**Status on import (main `bfdd211`): 69 passed, 151 failed.** The public site,
SEO and navigation specs pass. Most admin specs time out waiting for selectors
that changed in the admin redesign after 2026-09-14 (for example
`#monAnTable tr … button[title="Sửa tên nhóm"]`). The suite is not part of
`npm test` or CI; fix or delete specs before wiring it in.

`clean-urls.spec.js` needs `_redirects` and runs only against the live site:
`npx playwright test --project=v4-live`.
