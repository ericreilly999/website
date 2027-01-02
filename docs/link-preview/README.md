# Link preview picture

The picture shown when someone shares an ericreilly.com link. The live file is `public/link-preview.jpg`; every page's `og:image` tag names it.

- `photo.jpg`: headline and photo (in use)
- `plain.jpg`: headline only

**Swap to the other one:** `cp docs/link-preview/plain.jpg public/link-preview.jpg`. No page needs to change before the first release.

**After a release,** chat apps and LinkedIn may keep showing the old picture, because they store it by address. Give the new file a new name, and change that name in the pages, `package.json` and the tests.

**Change the design:** edit `source.html`, run `node docs/link-preview/render.js` (needs Playwright's Chromium), then copy the one you want as above. The headline matches the home page title: change them together.
