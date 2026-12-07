import path from "node:path";
import { pathToFileURL } from "node:url";

const toolDir = process.env.SYSTOMIC_TOOL_DIR;
const pluginUrl = pathToFileURL(path.join(toolDir, "node_modules/systomic/lib/stylelint/index.js")).href;
const { default: plugins } = await import(pluginUrl);

// Scales from brand/tokens.css, in pixels.
const spacing = 4;
const radii = { badge: 6, control: 8, card: 12, sheet: 16, pill: 999 };
const fontSizes = { control: 15, body: 16, "card-title": 18, "section-title": 22, "page-title": 28 };
const severity = "warning";

export default {
  plugins,
  rules: {
    "systomic/hit-slop": [true, { minSize: 44, spacing, severity }],
    "systomic/concentric-radius": [true, { spacing, radii, severity }],
    "systomic/letter-spacing": [true, { baseFontSize: 16, fontSizes, severity }],
    "systomic/max-blur": [true, { limits: { filter: 20, backdrop: 20 }, severity }],
    "systomic/focus-visible": [true, { severity }],
    "systomic/input-font-size": [true, { severity }],
    "systomic/animation-duration": [true, { severity }],
    "systomic/dropdown-scroll-padding": [true, { severity }],
    "systomic/origin-aware-scale": [true, { severity }],
    "systomic/prefer-dvh": [true, { severity }],
    "systomic/prefer-transition": [true, { severity }],
    "systomic/interactive-cursor": [true, { cursor: "pointer", severity }],
    "systomic/interactive-select-none": [true, { severity }],
  },
};
