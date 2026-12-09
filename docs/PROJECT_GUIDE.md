# Innovx Crew browser assistant
The Chromium extension runs the [content script](../content.js) on matching pages and renders an injected sidebar. The current manifest registers the content script. A separate `background.js` file contains experimental code.
## Run and discuss
Review the [manifest permissions](../manifest.json) and [page injection](../content.js). Follow the unpacked-extension procedure in [the README](../README.md) using a separate browser profile. Use a synthetic page for demonstrations.
## Next steps
Document the data sent beyond the browser, narrow access to needed permissions and record behavior when the provider fails. Team attribution should be confirmed before publishing this case study.
