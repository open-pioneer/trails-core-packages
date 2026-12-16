---
"@open-pioneer/react-utils": patch
---

Fix the roving menu (`useRovingMenuItem`) losing its tab stop when an item is disabled or unmounted while a sibling is enabled in the same render.
The menu now searches for the next focusable item after React has finished updating the DOM.
