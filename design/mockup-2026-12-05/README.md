# Design mockup, 5 Dec 2026

The visual target the owner approved for the app's next look ("yep that looks cool", 5 Dec 2026). It is a design
reference, not app code: static pages to open in a browser, nothing in `src/` loads them.

- `home.html`, `client.html`, `kanban.html` and `style.css`: three linked pages using the app's own sample records.
  They follow `prefers-color-scheme` for light and dark, and collapse the sidebar at phone width. They make no outside
  requests.
- `screenshots/`: each page at 1366 px light, 1366 px dark and 390 px light.
- `NOTES.md`: the design idea and the main changes per page, written by the designer (Astra).

## Calls made for the owner (change any by commenting on the goal that uses this mockup)

- **Colours:** navy sidebar with an indigo accent, as in the mockup (replacing today's green).
- **Font:** the system font stack; Inter is used only when the computer already has it. No font files are added.
- **Home focus:** the overdue task takes the highlighted first tile.
- **Logo:** the "DevMesh" mark in the mockup is a placeholder.

## How it is used

A goal that builds toward this look matches these pages screen by screen: layout, components, hierarchy and the
treatment of actions, links and status. It does not need to match them pixel for pixel. Where the mockup and an existing
behaviour of the app disagree, the app's behaviour (routes, forms, data, accessibility) stays and only the presentation
follows the mockup.
