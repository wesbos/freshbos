/**
 * WCAG 2.2 AA colour contrast for the theme tokens in styles.css :root, in the light and the dark
 * theme. Text needs 4.5:1 against the surfaces it sits on (1.4.3); borders and icons that carry
 * meaning need 3:1 (1.4.11). Fix a failure by changing the token, not by overriding one element.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const css = readFileSync(path.join(__dirname, "styles.css"), "utf-8");
const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));

const tokens = new Map<string, string>();
for (const m of rootBlock.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens.set(m[1], m[2].trim());

type Rgba = [number, number, number, number];

type Theme = "light" | "dark";

/**
 * A colour, a bare token name (--accent) or var(--accent), resolved to its value. :root points the
 * plain names at the -light tokens; the dark theme swaps each for its -dark twin.
 */
function resolve(value: string, theme: Theme): string {
  const v = value.match(/^(?:var\()?(--[\w-]+)\)?$/);
  if (!v) return value;
  let name = v[1];
  if (theme === "dark" && name.endsWith("-light") && tokens.has(name.replace(/-light$/, "-dark"))) {
    name = name.replace(/-light$/, "-dark");
  }
  const next = tokens.get(name);
  if (!next) throw new Error(`Unknown token ${name}`);
  return resolve(next, theme);
}

function parse(value: string, theme: Theme): Rgba {
  const v = resolve(value, theme);
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = v.match(/^rgba?\(([^)]+)\)$/);
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1].split(",").map((x) => Number(x.trim()));
    return [r, g, b, a];
  }
  throw new Error(`Can't parse colour ${value}`);
}

/** Composite a (possibly translucent) colour over an opaque background. */
function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(fg: string, bg: string, theme: Theme = "light"): number {
  const back = parse(bg, theme);
  const front = over(parse(fg, theme), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** [foreground, background] pairs used for normal-size text. */
const TEXT_PAIRS: Array<[string, string]> = [
  ...["--surface", "--app-bg", "--accent-soft"].flatMap((bg): Array<[string, string]> =>
    [
      "--text",
      "--text-muted",
      "--text-faint",
      "--accent",
      "--accent-hover",
      "--red",
      "--amber",
      "--success",
    ].map((fg): [string, string] => [fg, bg]),
  ),
  // Buttons and the sidebar: text on a coloured fill.
  ["--on-accent-solid", "--accent-solid"],
  ["--on-accent-solid", "--accent-solid-hover"],
  ["--on-primary", "--primary"],
  ["--on-primary", "--primary-hover"],
  ["#ffffff", "--ui-green"],
  ["#ffffff", "--ui-green-hover"],
  ["#ffffff", "--ui-green-active"],
  ["--sidebar-text", "--sidebar-bg"],
  ["--sidebar-text-dim", "--sidebar-bg"],
  ["--sidebar-text-dim", "--sidebar-bg-2"],
  ["--sidebar-text", "--sidebar-active"],
  ["#ffffff", "--toast-bg"],
  ["#ffffff", "--floating-pill-bg"],
  // Status badges: dark text on a soft fill.
  ["--text", "--green-soft"],
  ["--text", "--red-soft"],
  ["--text", "--amber-soft"],
  ["--text", "--blue-soft"],
  ["--text", "--gray-soft"],
  ["--purple", "--purple-soft"],
];

/** Non-text UI: focus rings, status colours used as icons or borders. */
const UI_PAIRS: Array<[string, string]> = [
  ["--accent", "--surface"],
  ["--accent", "--app-bg"],
  ["--green", "--surface"],
  ["--red", "--surface"],
  ["--amber", "--surface"],
  // The sidebar's focus ring and the bar beside the current page.
  ["--sidebar-accent", "--sidebar-bg"],
  ["--sidebar-accent", "--sidebar-active"],
];

const THEMES: Theme[] = ["light", "dark"];
const cases = <T extends [string, string]>(pairs: T[]) =>
  THEMES.flatMap((theme) => pairs.map(([fg, bg]) => [theme, fg, bg] as const));

describe("theme token contrast (WCAG 2.2 AA)", () => {
  // Light theme only: the dark theme's --red is a light red for text on navy, never a fill.
  it("white text on --red is at least 4.5:1 in the light theme", () => {
    expect(contrast("#ffffff", "--red", "light")).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases(TEXT_PAIRS))("%s theme: text %s on %s is at least 4.5:1", (theme, fg, bg) => {
    expect(contrast(fg, bg, theme)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases(UI_PAIRS))("%s theme: UI colour %s on %s is at least 3:1", (theme, fg, bg) => {
    expect(contrast(fg, bg, theme)).toBeGreaterThanOrEqual(3);
  });

  it("knows the formula", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });
});
