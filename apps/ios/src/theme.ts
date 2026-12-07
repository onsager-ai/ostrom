const light = {
  canvas: "#F2F2F7", surface: "#FFFFFF", raised: "#E5E5EA", border: "#D1D1D6",
  line: "rgba(0, 0, 0, .08)", cardBorder: "rgba(0, 0, 0, .08)", ink: "#1C1C1E", muted: "#5A5A5F",
  contrast: "#000000", onContrast: "#FFFFFF", segmentTrack: "rgba(120, 120, 128, .14)",
  navSelection: "#E5E5EA", ok: "#15682D", amber: "#845012", risk: "#a02d2c",
  amberWash: "rgba(229, 160, 60, .14)", glassLine: "rgba(0, 0, 0, .08)",
  headerGlass: "rgba(242, 242, 247, .82)", navGlass: "rgba(255, 255, 255, .82)",
  shadowColor: "rgba(0, 0, 0, .14)", seriesBlue: "#0b6aa2",
};

export type Palette = typeof light;

const dark: Palette = {
  canvas: "#000000", surface: "#1C1C1E", raised: "#202022", border: "#38383A",
  line: "rgba(255, 255, 255, .07)", cardBorder: "transparent", ink: "#F2F2F7", muted: "#8E8E93",
  contrast: "#FFFFFF", onContrast: "#000000", segmentTrack: "#2C2C2E",
  navSelection: "#2C2C2E", ok: "#34C759", amber: "#f3bd73", risk: "#ffaaa2",
  amberWash: "rgba(229, 160, 60, .14)", glassLine: "rgba(255, 255, 255, .14)",
  headerGlass: "rgba(0, 0, 0, .78)", navGlass: "rgba(28, 28, 30, .78)",
  shadowColor: "rgba(0, 0, 0, .45)", seriesBlue: "#56b4e9",
};

export const palette = { light, dark };
export const minTarget = 44;
export const radius = { card: 14, row: 10, pill: 9999 };
