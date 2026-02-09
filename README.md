# ChatGPT Mermaid Renderer (Brave/Chromium Extension)

Render Mermaid diagrams directly inside ChatGPT responses.

This extension watches assistant messages, detects Mermaid code, and replaces it with an interactive rendered diagram.

## Features

- Auto-detects Mermaid diagrams in ChatGPT messages
- Renders diagrams inline (no manual click to render)
- Toolbar controls:
  - Zoom in/out
  - Fit to viewport
  - Reset view
  - Download as `SVG`
  - Download as `PNG`
  - Hide/Show diagram
- Supports dark/light theme styling
- Optimized rendering flow to reduce UI blocking
- Export fallback handling for diagram types with browser rasterization quirks

## Supported Sites

- `https://chatgpt.com/*`
- `https://chat.openai.com/*`
- `https://*.openai.com/*`

## Tech Stack

- `mermaid`
- `canvg`
- `vite` (bundling to `dist/content.js`)

## Project Structure

```text
.
├── manifest.json
├── src/
│   └── content.js
├── dist/
│   └── content.js
└── vite.config.js
```

## Local Development

### 1. Install dependencies

```bash
npm install
```

### 2. Build once

```bash
npm run build
```

### 3. Watch mode during development

```bash
npm run dev
```

This rebuilds `dist/content.js` when `src/content.js` changes.

## Load in Brave

1. Open `brave://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this project folder (the folder containing `manifest.json`)

Important: build first so `dist/content.js` exists.

## Usage

1. Open ChatGPT
2. Ask for a Mermaid diagram (or open a chat that contains Mermaid code)
3. The extension renders it automatically
4. Use the toolbar for fit/zoom/export/hide

## Troubleshooting

- `Could not load file 'dist/content.js' ... not UTF-8 encoded`
  - Run `npm run build` again and reload the extension.
- Diagram not rendering
  - Refresh the ChatGPT tab.
  - Ensure the extension is enabled on the target host.
  - Check that the Mermaid source is valid syntax.
- PNG export issues
  - Try SVG export first to confirm source rendering.
  - Use the latest build and reload extension after changes.

## Publish Checklist (Brave/Chrome Web Store)

Brave uses Chromium extensions, so distribution flow is the same as Chrome-extension packaging.

1. Update version in `manifest.json`
2. Build production bundle:
   ```bash
   npm run build
   ```
3. Create a zip containing at least:
   - `manifest.json`
   - `dist/content.js`
4. Upload the zip in your extension dashboard
5. Fill listing metadata/screenshots and submit

## Notes

- Main runtime content script is `src/content.js`.
- Built output used by the browser is `dist/content.js`.
