# Scratch: agent guide

The owner's fork of DumbWareio/DumbPad, live as **Scratch**. Branch from `main` and open the pull request here
(`lsannicolas/DumbPad`), never upstream. This file wins over `.github/copilot-instructions.md` and `.cursorrules`, which
came from upstream.

## Going live

A merge here deploys nothing. `home-microservices` builds the image from one commit of this `main`: raise the SHA in both
lines (`build:` and `image:`) of the `dumbpad` service in its root `docker-compose.yml`. Settings live there too. The
site has two addresses, so the second one must be in `ALLOWED_ORIGINS`.

## Checks

- `npm test`: the server on a copy of the app, and the page's script on a stand-in page.
- `npm run test:browser`: focus, keys, sizes and what a screen reader gets, in Chromium and WebKit
  (once: `npx playwright install --only-shell chromium webkit`).
- Test on your own copy with made-up pads. The live addresses hold the owner's notes.
- The app answers 404 for its files when it runs below a folder whose name starts with a dot, such as `.agents/`.
  `tests/start-server.js` copies it elsewhere first.

## Promises to keep

- Words are never lost: every write replaces a file whole and takes its turn (`oneAtATime`, `writeWhole` in `server.js`).
  Something that takes two writes needs a note to end it after a stop, as a rename has (`.renaming.json`).
- A save carries the version it was typed on. The page keeps unsent words and joins two devices' changes
  (`public/managers/pad-saver.js`, `merge.js`).
- The page must open for the container's health check (`http://127.0.0.1:3000/`) and from links on other sites, so only
  requests that change something, and `/ws`, are checked for their origin (`scripts/cors.js`).
- A window goes through `showModal` and `hideModal` in `public/app.js`, which keep Tab inside, give the focus back and
  leave the messages audible.
- `public/service-worker.js` lists every file outside `public/` that the page loads, or it is missing offline.
- `public/Assets/base.css` is a copy from `lsannicolas/ui-kit` with Scratch's colours alone: change it there, tag it, then run
  that repository's `sync.sh <this checkout> <tag>`. `kit.lock` holds the tag and the checksum, and the pull request check
  compares them. Scratch's own look is `kit.css`.
