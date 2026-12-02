import {
  composeCard,
  DEFAULT_SHARE_CARD_OPTIONS,
  type ShareCardOptions,
  type ShareTurn,
  type Block,
  type Run,
  type ShareLabels,
  type TextKind,
} from "./shareCardContent";

export { DEFAULT_SHARE_CARD_OPTIONS, type ShareCardOptions, type ShareTurn, type ShareLabels };

const DOWNLOAD_URL = "https://xgoose.org/";
// QR Model 2, version 2, error correction M, encoding DOWNLOAD_URL.
// The renderer supplies the four-module quiet zone in white.
const DOWNLOAD_QR = [
  "1111111000111110001111111", "1000001010001110001000001", "1011101011010010001011101",
  "1011101011111110001011101", "1011101001010100101011101", "1000001001101110101000001",
  "1111111010101010101111111", "0000000011110011100000000", "1000001010011000011001110",
  "1001110000101111000111110", "0011001010001111011001011", "0111010101101101110011001",
  "1100001100101100101000001", "1001110011000001000100010", "1000001011011001110111011",
  "1001100101010000010101101", "1011111100010001111110100", "0000000011001110100010000",
  "1111111000110000101010001", "1000001000001101100010010", "1011101000001011111110101",
  "1011101000100011011000011", "1011101001111001000001101", "1000001001110011110110001",
  "1111111011000110100001001",
];

const WIDTH = 1080;
const MIN_HEIGHT = 1120;
const MARGIN = 82;
const MEASURE = WIDTH - 2 * MARGIN;
const BODY_TOP = 212;
const MAX_HEIGHT = 16_384;
const MAX_PIXELS = 16_000_000;
const MIN_BODY_FONT = 20;
const QR_MODULE = 6;
const QR_QUIET_ZONE = 4;
const QR_SIZE = (DOWNLOAD_QR.length + QR_QUIET_ZONE * 2) * QR_MODULE;
const FOOTER_PADDING = 34;
const FOOTER_HEIGHT = QR_SIZE + FOOTER_PADDING * 2;
const QUESTION_LINES = 6;
const INK = "#142633";
const COBALT = "#2455D6";
const FONT = 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

const FONT_SCALES = { small: .86, medium: 1, large: 1.19 };
const PALETTES = {
  blue: {
    paper: "#F6F9FD", ink: INK, accent: COBALT, quote: "#3D5170", muted: "#5D6E87", rule: "#C6D7EB",
    tint: "#E7EFFA", bubble: "#DCE8FB", footer: COBALT, footerInk: "#FFFFFF", footerLink: "#E9F1FF",
  },
  white: {
    paper: "#FFFFFF", ink: INK, accent: COBALT, quote: "#3D5170", muted: "#5D6E87", rule: "#CDD7E5",
    tint: "#F0F4FA", bubble: "#E6EEFB", footer: "#EDF3FA", footerInk: INK, footerLink: "#274683",
  },
  dark: {
    paper: "#111D2B", ink: "#F4F8FF", accent: "#BECFFF", quote: "#C0CDDE", muted: "#9FB0C8", rule: "#495D7D",
    tint: "#1C2C40", bubble: "#263B5C", footer: "#253A7B", footerInk: "#FFFFFF", footerLink: "#DEE8FF",
  },
  green: {
    paper: "#F2F8F4", ink: "#13302A", accent: "#0B6B55", quote: "#3F5A52", muted: "#5C7269", rule: "#C5DCCF",
    tint: "#E3F0E8", bubble: "#D6EBDF", footer: "#0F5E4B", footerInk: "#FFFFFF", footerLink: "#DDF3EA",
  },
  pink: {
    paper: "#FFF4F7", ink: "#3A1626", accent: "#B3245A", quote: "#6B3A4C", muted: "#856373", rule: "#F0CAD6",
    tint: "#FBE4EB", bubble: "#F8D9E3", footer: "#B3245A", footerInk: "#FFFFFF", footerLink: "#FFE3EC",
  },
};
type Palette = typeof PALETTES[ShareCardOptions["theme"]];
type Kind = Block["kind"];

const TEXT: Record<TextKind, { size: number; lineHeight: number; weight: number; color: keyof Palette }> = {
  title: { size: 62, lineHeight: 78, weight: 760, color: "ink" },
  lede: { size: 35, lineHeight: 54, weight: 500, color: "ink" },
  heading: { size: 37, lineHeight: 52, weight: 720, color: "accent" },
  subheading: { size: 32, lineHeight: 46, weight: 700, color: "ink" },
  paragraph: { size: 31, lineHeight: 47, weight: 400, color: "ink" },
  item: { size: 31, lineHeight: 47, weight: 400, color: "ink" },
  quote: { size: 30, lineHeight: 46, weight: 400, color: "quote" },
  code: { size: 25, lineHeight: 38, weight: 400, color: "ink" },
  question: { size: 30, lineHeight: 45, weight: 500, color: "ink" },
};
// Space above and below each kind of block. Neighbours share the larger one.
const SPACING: Record<Kind, [before: number, after: number]> = {
  title: [0, 24], lede: [0, 30], heading: [36, 12], subheading: [28, 10], paragraph: [20, 20], item: [8, 8],
  quote: [24, 24], code: [24, 24], question: [0, 26], work: [0, 18], table: [26, 26], rule: [34, 34], sources: [44, 0],
};

type TextStyle = { size: number; lineHeight: number; weight: number; color: string; mono?: boolean };
type Segment = { text: string; x: number; width: number; font: string; color: string; size: number; rise: number; code: boolean };
type Line = { segments: Segment[]; width: number };
type Paint = (ctx: CanvasRenderingContext2D) => void;
/** Blocks are measured top to bottom first and painted once the canvas has its final size. */
type Flow = { y: number; limit: number; paints: Paint[]; truncated: boolean };

const fontOf = (size: number, weight: number, mono = false, italic = false) =>
  `${italic ? "italic " : ""}${weight} ${size}px ${mono ? MONO : FONT}`;
const baselineIn = (top: number, lineHeight: number, size: number) => top + lineHeight / 2 + size * .36;

function textStyle(kind: TextKind, scale: number, palette: Palette): TextStyle {
  const style = TEXT[kind];
  return {
    size: Math.round(style.size * scale),
    lineHeight: Math.round(style.lineHeight * scale),
    weight: style.weight,
    color: palette[style.color],
    mono: kind === "code",
  };
}

// In browsers with Intl.Segmenter, wrap CJK text at words and keep combining
// marks and multi-codepoint emoji together when a long token has to break.
const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const graphemeSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
const words = (text: string) => wordSegmenter?.segment(text) ?? text.split(/(\s+)/).map(segment => ({ segment }));
const graphemes = (text: string) => graphemeSegmenter?.segment(text) ?? Array.from(text, segment => ({ segment }));
// Closing punctuation stays with the text before it and may hang into the margin.
const CLOSING = /^[，。！？；：、）》」』】〉…,.!?;:)\]}%”’]+\s*$/;

function fitText(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  const glyphs = Array.from(graphemes(text), ({ segment }) => segment);
  while (glyphs.length > 1 && ctx.measureText(`${glyphs.join("")}…`).width > width) glyphs.pop();
  return `${glyphs.join("").trimEnd()}…`;
}

/** Wrap styled runs into lines. `preserve` keeps the indentation of code. */
function layoutRuns(
  ctx: CanvasRenderingContext2D,
  runs: Run[],
  base: TextStyle,
  maxWidth: number,
  palette: Palette,
  preserve = false,
): Line[] {
  const lines: Line[] = [];
  let segments: Segment[] = [];
  let x = 0;
  let wrapped = false;
  const endLine = () => {
    const last = segments.at(-1);
    const text = last?.text.trimEnd();
    if (last && !preserve && text !== last.text) {
      const font = ctx.font;
      ctx.font = last.font;
      last.text = text!;
      last.width = ctx.measureText(last.text).width;
      ctx.font = font;
      if (!last.text) segments.pop();
    }
    const end = segments.at(-1);
    lines.push({ segments, width: end ? end.x + end.width : 0 });
    segments = [];
    x = 0;
  };
  for (const run of runs) {
    const code = Boolean(run.code) && !base.mono;
    const size = run.sup ? Math.round(base.size * .58) : code ? Math.round(base.size * .9) : base.size;
    const font = run.sup
      ? fontOf(size, 650)
      : fontOf(size, run.bold ? Math.max(base.weight, 700) : base.weight, base.mono || code, run.italic);
    const color = run.sup || run.link ? palette.accent : base.color;
    const rise = run.sup ? Math.round(base.size * .4) : 0;
    ctx.font = font;
    const put = (text: string, width: number) => {
      const last = segments.at(-1);
      if (last && last.font === font && last.color === color && last.code === code) {
        last.text += text;
        last.width += width;
      } else {
        if (rise) x += 3;
        segments.push({ text, x, width, font, color, size, rise, code });
      }
      x += width;
    };
    run.text.split("\n").forEach((part, index) => {
      if (index) {
        endLine();
        wrapped = false;
      }
      for (const { segment } of words(part)) {
        const blank = !segment.trim();
        if (blank && !x && (wrapped || !preserve)) continue;
        const width = ctx.measureText(segment).width;
        if (x + width <= maxWidth || (x > 0 && (rise || CLOSING.test(segment)))) {
          put(segment, width);
          continue;
        }
        if (x > 0) {
          endLine();
          wrapped = true;
        }
        if (blank) continue;
        if (width <= maxWidth) {
          put(segment, width);
          continue;
        }
        for (const { segment: glyph } of graphemes(segment)) {
          const glyphWidth = ctx.measureText(glyph).width;
          if (x > 0 && x + glyphWidth > maxWidth) {
            endLine();
            wrapped = true;
          }
          put(glyph, glyphWidth);
        }
      }
    });
  }
  endLine();
  return lines;
}

function paintLine(ctx: CanvasRenderingContext2D, line: Line, left: number, baseline: number, palette: Palette): void {
  for (const segment of line.segments) {
    if (segment.code) {
      ctx.fillStyle = palette.tint;
      ctx.beginPath();
      ctx.roundRect(left + segment.x - 4, baseline - segment.size, segment.width + 8, segment.size * 1.32, 7);
      ctx.fill();
    }
    ctx.font = segment.font;
    ctx.fillStyle = segment.color;
    ctx.fillText(segment.text, left + segment.x, baseline - segment.rise);
  }
}

function placeText(
  ctx: CanvasRenderingContext2D,
  flow: Flow,
  block: Extract<Block, { runs: Run[] }>,
  scale: number,
  palette: Palette,
): void {
  const style = textStyle(block.kind, scale, palette);
  const font = fontOf(style.size, style.weight, style.mono);
  ctx.font = font;
  const inset = block.kind === "code" ? 24 : 0;
  const indent = block.kind === "quote" ? 30
    // Digits differ in width. Measuring zeros keeps the text of a numbered list on one edge.
    : block.marker ? Math.max(ctx.measureText(block.marker.replace(/\d/g, "0")).width + 18, Math.round(style.size * 1.25)) : 0;
  const lines = layoutRuns(ctx, block.runs, style, MEASURE - indent - inset * 2, palette, block.kind === "code");
  const top = flow.y;
  const first = flow.paints.length;
  flow.y += inset;
  for (const line of lines) {
    if (flow.y + style.lineHeight + inset > flow.limit) {
      flow.truncated = true;
      break;
    }
    const baseline = baselineIn(flow.y, style.lineHeight, style.size);
    flow.paints.push(c => paintLine(c, line, MARGIN + inset + indent, baseline, palette));
    flow.y += style.lineHeight;
  }
  if (flow.paints.length === first) {
    flow.y = top;
    return;
  }
  flow.y += inset;
  const height = flow.y - top;
  if (block.kind === "code") {
    flow.paints.splice(first, 0, c => {
      c.fillStyle = palette.tint;
      c.beginPath();
      c.roundRect(MARGIN, top, MEASURE, height, 16);
      c.fill();
    });
  } else if (block.kind === "quote") {
    flow.paints.push(c => {
      c.fillStyle = palette.rule;
      c.beginPath();
      c.roundRect(MARGIN, top + 7, 6, height - 14, 3);
      c.fill();
    });
  } else if (block.marker) {
    const marker = block.marker;
    flow.paints.push(c => {
      c.font = font;
      c.fillStyle = palette.accent;
      c.fillText(marker, MARGIN, baselineIn(top, style.lineHeight, style.size));
    });
  }
}

/** The user's question, set as their side of the chat. */
function placeQuestion(
  ctx: CanvasRenderingContext2D,
  flow: Flow,
  runs: Run[],
  scale: number,
  palette: Palette,
): void {
  const style = textStyle("question", scale, palette);
  const padX = 32, padY = 20;
  const lines = layoutRuns(ctx, runs, style, Math.round(MEASURE * .84) - padX * 2, palette).slice(0, QUESTION_LINES + 1);
  if (lines.length > QUESTION_LINES) {
    lines.pop();
    const line = lines.at(-1)!;
    const last = line.segments.at(-1)!;
    ctx.font = last.font;
    const more = ctx.measureText("…").width;
    last.text += "…";
    last.width += more;
    line.width += more;
  }
  const width = Math.max(...lines.map(line => line.width)) + padX * 2;
  const height = lines.length * style.lineHeight + padY * 2;
  const left = WIDTH - MARGIN - width;
  const top = flow.y;
  flow.paints.push(c => {
    c.fillStyle = palette.bubble;
    c.beginPath();
    c.roundRect(left, top, width, height, [30, 30, 8, 30]);
    c.fill();
    lines.forEach((line, index) => {
      const lineTop = top + padY + index * style.lineHeight;
      paintLine(c, line, left + padX, baselineIn(lineTop, style.lineHeight, style.size), palette);
    });
  });
  flow.y += height;
}

/** Where the agent worked and how many steps it took. */
function placeWork(ctx: CanvasRenderingContext2D, flow: Flow, text: string, scale: number, palette: Palette): void {
  const size = Math.round(27 * scale);
  const height = Math.round(44 * scale);
  const font = fontOf(size, 500);
  const top = flow.y;
  flow.paints.push(c => {
    c.font = font;
    c.fillStyle = palette.muted;
    c.fillText(fitText(c, text, MEASURE), MARGIN, baselineIn(top, height, size));
  });
  flow.y += height;
}

function columnWidths(natural: number[], narrowest: number): number[] {
  const total = natural.reduce((sum, width) => sum + width, 0);
  if (total <= MEASURE) return natural.map(width => width * MEASURE / total);
  const minimum = Math.min(narrowest, MEASURE / natural.length);
  const remaining = MEASURE - minimum * natural.length;
  const extra = natural.map(width => Math.max(0, width - minimum));
  const extraTotal = extra.reduce((sum, width) => sum + width, 0);
  return extra.map(width => minimum + width * remaining / extraTotal);
}

function placeTable(
  ctx: CanvasRenderingContext2D,
  flow: Flow,
  rows: Run[][][],
  scale: number,
  palette: Palette,
): void {
  const size = Math.round(26 * scale);
  const lineHeight = Math.round(38 * scale);
  const padX = 16, padY = 12;
  const style = (row: number): TextStyle => ({ size, lineHeight, weight: row ? 400 : 700, color: palette.ink });
  const natural = Array<number>(Math.max(...rows.map(row => row.length))).fill(0);
  rows.forEach((row, index) => row.forEach((cell, column) => {
    const width = Math.max(0, ...layoutRuns(ctx, cell, style(index), Infinity, palette).map(line => line.width));
    natural[column] = Math.max(natural[column]!, width + padX * 2);
  }));
  const widths = columnWidths(natural, padX * 2 + size * 3);
  const top = flow.y;
  for (const [index, row] of rows.entries()) {
    const cells = row.map((cell, column) => layoutRuns(ctx, cell, style(index), widths[column]! - padX * 2, palette));
    const height = Math.max(1, ...cells.map(lines => lines.length)) * lineHeight + padY * 2;
    if (flow.y + height > flow.limit) {
      flow.truncated = true;
      break;
    }
    const rowTop = flow.y;
    flow.paints.push(c => {
      if (!index) {
        c.fillStyle = palette.tint;
        c.beginPath();
        c.roundRect(MARGIN, rowTop, MEASURE, height, 10);
        c.fill();
      } else if (index > 1) {
        c.fillStyle = palette.rule;
        c.fillRect(MARGIN, rowTop, MEASURE, 2);
      }
      let left = MARGIN;
      cells.forEach((lines, column) => {
        lines.forEach((line, lineIndex) => {
          paintLine(c, line, left + padX, baselineIn(rowTop + padY + lineIndex * lineHeight, lineHeight, size), palette);
        });
        left += widths[column]!;
      });
    });
    flow.y += height;
  }
  if (flow.y > top) {
    const bottom = flow.y;
    flow.paints.push(c => {
      c.fillStyle = palette.rule;
      c.fillRect(MARGIN, bottom, MEASURE, 2);
    });
    flow.y += 2;
  }
}

const sourceRow = (scale: number) => Math.round(42 * scale);
const sourcesHeight = (block: Extract<Block, { kind: "sources" }>, scale: number) =>
  36 + Math.round(50 * scale) + (block.items.length + Number(block.more > 0)) * sourceRow(scale);

function placeSources(
  ctx: CanvasRenderingContext2D,
  flow: Flow,
  block: Extract<Block, { kind: "sources" }>,
  scale: number,
  palette: Palette,
): void {
  const size = Math.round(25 * scale);
  const row = sourceRow(scale);
  const top = flow.y;
  const titleHeight = Math.round(50 * scale);
  const number = fontOf(size, 650), label = fontOf(size, 400);
  ctx.font = number;
  const gutter = ctx.measureText(String(block.items.length)).width + 20;
  flow.paints.push(c => {
    c.fillStyle = palette.rule;
    c.fillRect(MARGIN, top, MEASURE, 2);
    c.font = fontOf(Math.round(28 * scale), 720);
    c.fillStyle = palette.ink;
    c.fillText(block.title, MARGIN, baselineIn(top + 36, titleHeight, Math.round(28 * scale)));
    block.items.forEach((source, index) => {
      const baseline = baselineIn(top + 36 + titleHeight + index * row, row, size);
      c.font = number;
      c.fillStyle = palette.accent;
      c.fillText(String(index + 1), MARGIN, baseline);
      c.font = label;
      // A link without a name is listed by its address, which already shows the site.
      const host = source.label.startsWith(source.host) ? "" : source.host;
      const hostWidth = host ? c.measureText(host).width + 32 : 0;
      c.fillStyle = palette.muted;
      c.textAlign = "right";
      c.fillText(host, WIDTH - MARGIN, baseline);
      c.textAlign = "left";
      c.fillStyle = palette.ink;
      c.fillText(fitText(c, source.label, MEASURE - gutter - hostWidth), MARGIN + gutter, baseline);
    });
    if (block.more) {
      c.fillStyle = palette.muted;
      c.fillText(`+${block.more}`, MARGIN + gutter, baselineIn(top + 36 + titleHeight + block.items.length * row, row, size));
    }
  });
  flow.y += sourcesHeight(block, scale);
}

function placeBlock(ctx: CanvasRenderingContext2D, flow: Flow, block: Block, scale: number, palette: Palette): void {
  if (block.kind === "rule") {
    const top = flow.y;
    flow.paints.push(c => {
      c.fillStyle = palette.rule;
      c.fillRect(MARGIN, top, MEASURE, 2);
    });
    flow.y += 2;
  } else if (block.kind === "table") placeTable(ctx, flow, block.rows, scale, palette);
  else if (block.kind === "work") placeWork(ctx, flow, block.text, scale, palette);
  else if (block.kind === "sources") placeSources(ctx, flow, block, scale, palette);
  else if (block.kind === "question") placeQuestion(ctx, flow, block.runs, scale, palette);
  else placeText(ctx, flow, block, scale, palette);
}

function paintBrand(ctx: CanvasRenderingContext2D, date: string, palette: Palette): void {
  ctx.fillStyle = COBALT;
  ctx.beginPath();
  ctx.roundRect(MARGIN, 66, 70, 70, 22);
  ctx.fill();
  // The same goose as the extension launcher, drawn without loading an image.
  ctx.save();
  ctx.translate(MARGIN + 3, 69);
  ctx.scale(.5, .5);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill(new Path2D("M29 106c1-15 9-25 21-33V49c0-16 11-27 26-27 15 0 25 11 25 26 0 15-10 26-25 27v17c-10 3-19 11-23 20H29v-6Z"));
  ctx.fillStyle = "#FFAE57";
  ctx.fill(new Path2D("m99 44 20 8-20 10V44Z"));
  ctx.fillStyle = "#24203B";
  ctx.beginPath();
  ctx.roundRect(65, 38, 37, 17, 8.5);
  ctx.fill();
  ctx.strokeStyle = "#C9BFFF";
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  ctx.stroke(new Path2D("M72 43h11"));
  ctx.restore();
  ctx.fillStyle = palette.ink;
  ctx.font = fontOf(43, 760);
  ctx.fillText("xgoose", MARGIN + 91, 116);
  ctx.font = fontOf(27, 500);
  ctx.fillStyle = palette.muted;
  ctx.textAlign = "right";
  ctx.fillText(date, WIDTH - MARGIN, 113);
  ctx.textAlign = "left";
  ctx.fillStyle = palette.rule;
  ctx.fillRect(MARGIN, 169, MEASURE, 2);
}

function paintDownload(ctx: CanvasRenderingContext2D, top: number, labels: ShareLabels, scale: number, palette: Palette): void {
  const textWidth = MEASURE - QR_SIZE - 56;
  ctx.fillStyle = palette.footer;
  ctx.fillRect(0, top, WIDTH, FOOTER_HEIGHT);
  ctx.fillStyle = palette.footerInk;
  ctx.font = fontOf(42, 720);
  ctx.fillText(fitText(ctx, labels.scan, textWidth), MARGIN, top + 108);
  ctx.font = fontOf(28, 400);
  ctx.fillStyle = palette.footerLink;
  ctx.fillText(fitText(ctx, labels.about, textWidth), MARGIN, top + 158);
  ctx.font = fontOf(28, 650);
  ctx.fillText(new URL(DOWNLOAD_URL).hostname, MARGIN, top + 204);

  // Use whole physical pixels even when the card needs scaling. Keep the quiet
  // zone white and every QR cell square and crisp in every theme.
  const moduleSize = Math.max(3, Math.round(QR_MODULE * scale));
  const qrSize = (DOWNLOAD_QR.length + QR_QUIET_ZONE * 2) * moduleSize;
  const qrX = Math.round((WIDTH - MARGIN) * scale) - qrSize;
  const qrY = Math.floor((ctx.canvas.height + top * scale - qrSize) / 2);
  ctx.save();
  ctx.resetTransform();
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(qrX, qrY, qrSize, qrSize);
  ctx.fillStyle = INK;
  DOWNLOAD_QR.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === "1") {
        ctx.fillRect(qrX + (x + QR_QUIET_ZONE) * moduleSize, qrY + (y + QR_QUIET_ZONE) * moduleSize, moduleSize, moduleSize);
      }
    }
  });
  ctx.restore();
}

export function renderShareCard(
  turns: ShareTurn[],
  labels: ShareLabels,
  options: Partial<ShareCardOptions> = {},
): Blob {
  const settings = { ...DEFAULT_SHARE_CARD_OPTIONS, ...options };
  const palette = PALETTES[settings.theme];
  const textScale = FONT_SCALES[settings.fontSize];
  const surface = document.createElement("canvas");
  const ctx = surface.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Could not create the share image");
  const card = composeCard(turns, labels, settings);
  const sources = card.blocks.at(-1)?.kind === "sources" ? card.blocks.pop() as Extract<Block, { kind: "sources" }> : null;
  const sourcesSpace = sources ? SPACING.sources[0] * textScale + sourcesHeight(sources, textScale) : 0;

  // Grow at full width first, then scale uniformly to respect both dimension
  // and area limits. Only excerpt when further scaling would hurt legibility.
  // The sources always fit: their space is set aside before the answer is placed.
  const minScale = MIN_BODY_FONT / (TEXT.paragraph.size * textScale);
  const logicalLimit = Math.min(MAX_HEIGHT / minScale, MAX_PIXELS / (WIDTH * minScale ** 2));
  const flow: Flow = { y: BODY_TOP, limit: logicalLimit - FOOTER_HEIGHT - 130 - sourcesSpace, paints: [], truncated: false };
  let previous: Kind | null = null;
  for (const block of card.blocks) {
    const top = flow.y;
    if (previous) flow.y += Math.round(Math.max(SPACING[previous][1], SPACING[block.kind][0]) * textScale);
    const start = flow.y;
    placeBlock(ctx, flow, block, textScale, palette);
    if (flow.y === start) flow.y = top;
    else previous = block.kind;
    if (flow.truncated) break;
  }
  if (flow.truncated || card.truncated) {
    const top = flow.y + 30;
    flow.paints.push(c => {
      c.font = fontOf(25, 600);
      c.fillStyle = palette.accent;
      c.fillText(fitText(c, labels.excerpt, MEASURE), MARGIN, baselineIn(top, 40, 25));
    });
    flow.y = top + 40;
  }
  if (sources) {
    flow.y += Math.round(SPACING.sources[0] * textScale);
    placeSources(ctx, flow, sources, textScale, palette);
  }

  const footerTop = Math.max(MIN_HEIGHT - FOOTER_HEIGHT, flow.y + 60);
  const height = footerTop + FOOTER_HEIGHT;
  const fit = Math.min(1, MAX_HEIGHT / height, Math.sqrt(MAX_PIXELS / (WIDTH * height)));
  surface.width = Math.floor(WIDTH * fit);
  const scale = surface.width / WIDTH;
  surface.height = Math.floor(height * scale);
  ctx.scale(scale, scale);
  ctx.textAlign = "left";
  ctx.direction = "ltr";
  ctx.fillStyle = palette.paper;
  ctx.fillRect(0, 0, WIDTH, height);
  paintBrand(ctx, card.date, palette);
  for (const paint of flow.paints) paint(ctx);
  paintDownload(ctx, footerTop, labels, scale, palette);
  // Keep PNG encoding synchronous so the caller can hand the image to the
  // clipboard or the native share sheet while the click is still active.
  const png = surface.toDataURL("image/png");
  surface.width = 0;
  const prefix = "data:image/png;base64,";
  if (!png.startsWith(prefix)) throw new Error("Could not encode the share image");
  const binary = atob(png.slice(prefix.length));
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return new Blob([data], { type: "image/png" });
}
