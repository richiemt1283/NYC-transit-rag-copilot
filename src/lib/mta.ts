// Official MTA bullet colors (NYCT Subway)
export const MTA_LINE_STYLE: Record<string, { bg: string; fg: string }> = {
  "1": { bg: "#EE352E", fg: "#FFFFFF" },
  "2": { bg: "#EE352E", fg: "#FFFFFF" },
  "3": { bg: "#EE352E", fg: "#FFFFFF" },
  "4": { bg: "#00933C", fg: "#FFFFFF" },
  "5": { bg: "#00933C", fg: "#FFFFFF" },
  "6": { bg: "#00933C", fg: "#FFFFFF" },
  "7": { bg: "#B933AD", fg: "#FFFFFF" },
  A: { bg: "#0039A6", fg: "#FFFFFF" },
  C: { bg: "#0039A6", fg: "#FFFFFF" },
  E: { bg: "#0039A6", fg: "#FFFFFF" },
  B: { bg: "#FF6319", fg: "#FFFFFF" },
  D: { bg: "#FF6319", fg: "#FFFFFF" },
  F: { bg: "#FF6319", fg: "#FFFFFF" },
  M: { bg: "#FF6319", fg: "#FFFFFF" },
  G: { bg: "#6CBE45", fg: "#FFFFFF" },
  J: { bg: "#996633", fg: "#FFFFFF" },
  Z: { bg: "#996633", fg: "#FFFFFF" },
  L: { bg: "#A7A9AC", fg: "#111827" },
  N: { bg: "#FCCC0A", fg: "#111827" },
  Q: { bg: "#FCCC0A", fg: "#111827" },
  R: { bg: "#FCCC0A", fg: "#111827" },
  W: { bg: "#FCCC0A", fg: "#111827" },
  S: { bg: "#808183", fg: "#FFFFFF" },
};

export function lineStyle(line: string) {
  return MTA_LINE_STYLE[line.replace(/X$/, "")] ?? { bg: "#808183", fg: "#FFFFFF" };
}
