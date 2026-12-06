import type { ChartMark, ResultChart } from "../queries/resultChart";
import { formatCount } from "../formatCount";

export const pieColors = [
  "#5789ec",
  "#37a88a",
  "#d78947",
  "#af77d9",
  "#d55f77",
  "#629ac2",
  "#c3a551",
  "#73a969",
  "#a78473",
  "#c878ad",
  "#8e94cf",
  "#9099a1",
];

const numberFormat = new Intl.NumberFormat("en", {
  maximumSignificantDigits: 5,
});

export function chartNumber(value: number) {
  const magnitude = Math.abs(value);
  return magnitude >= 1e7 || (magnitude > 0 && magnitude < 0.001)
    ? value.toExponential(3)
    : numberFormat.format(value);
}

export function chartTickLabels(values: number[]) {
  const unique = [...new Set(values)];
  const compact = unique.map(chartNumber);
  const distinct = new Set(compact).size === unique.length;
  return unique.map((value, index) => ({
    value,
    label: distinct ? compact[index]! : String(value),
  }));
}

function domain(marks: ChartMark[], axis: "x" | "value", includeZero = false) {
  let min = includeZero ? 0 : Infinity;
  let max = includeZero ? 0 : -Infinity;
  for (const mark of marks) {
    min = Math.min(min, mark[axis]);
    max = Math.max(max, mark[axis]);
  }
  return { min, max };
}

function scale({ min, max }: ReturnType<typeof domain>, value: number) {
  if (min === max) return 0.5;
  return Number.isFinite(max - min)
    ? (value - min) / (max - min)
    : (value / 2 - min / 2) / (max / 2 - min / 2);
}

function ticks(min: number, max: number, count: number) {
  if (min === max) return [min];
  return Array.from({ length: count + 1 }, (_, i) => {
    const fraction = i / count;
    return min * (1 - fraction) + max * fraction;
  });
}

function shorten(ctx: CanvasRenderingContext2D, value: string, width: number) {
  let label = value.slice(0, 64);
  if (label === value && ctx.measureText(label).width <= width) return label;
  while (label && ctx.measureText(`${label}…`).width > width)
    label = label.slice(0, -1);
  return `${label}…`;
}

function drawPie(
  ctx: CanvasRenderingContext2D,
  marks: ChartMark[],
  width: number,
  height: number,
) {
  const { max } = domain(marks, "value");
  const total = marks.reduce((sum, mark) => sum + mark.value / max, 0);
  const radius = Math.max(1, Math.min(width, height) / 2 - 10);
  let start = -Math.PI / 2;
  for (const [index, mark] of marks.entries()) {
    const end = start + 2 * Math.PI * (mark.value / max / total);
    ctx.beginPath();
    ctx.moveTo(width / 2, height / 2);
    ctx.arc(width / 2, height / 2, radius, start, end);
    ctx.closePath();
    ctx.fillStyle = pieColors[index]!;
    ctx.fill();
    start = end;
  }
}

export function drawResultChart(
  canvas: HTMLCanvasElement,
  chart: ResultChart,
  xTitle: string,
  yTitle: string,
) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height || !chart.marks.length) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const pixelRatio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * pixelRatio);
  canvas.height = Math.round(height * pixelRatio);
  ctx.scale(pixelRatio, pixelRatio);

  const { type, marks } = chart;
  if (type === "pie") {
    drawPie(ctx, marks, width, height);
    return;
  }
  const style = getComputedStyle(canvas);
  const muted = style.getPropertyValue("--secondary").trim();
  const border = style.getPropertyValue("--border").trim();
  const accent = style.getPropertyValue("--accent").trim();
  const bars = type === "bar" || type === "histogram";
  const yDomain = domain(marks, "value", bars);
  if (bars && yDomain.min === yDomain.max) yDomain.max = 1;
  const xDomain = domain(marks, "x");
  const yTicks = ticks(yDomain.min, yDomain.max, 4);
  const yLabels = chartTickLabels(
    type === "histogram" ? yTicks.map(Math.round) : yTicks,
  );

  ctx.font = `11px ${style.fontFamily}`;
  const left = Math.max(
    38,
    ...yLabels.map(({ label }) => ctx.measureText(label).width + 32),
  );
  const top = 14;
  const right = width - 26;
  const bottom = height - 46;
  const plotWidth = right - left;
  if (plotWidth <= 0 || bottom <= top) return;
  const yAt = (value: number) =>
    bottom - scale(yDomain, value) * (bottom - top);
  const barWidth = plotWidth / marks.length;
  const xAt = (value: number) =>
    bars
      ? left + (value + 0.5) * barWidth
      : left + scale(xDomain, value) * plotWidth;

  ctx.strokeStyle = border;
  ctx.fillStyle = muted;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  for (const { value, label } of yLabels) {
    const y = yAt(value);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(label, left - 7, y);
  }

  ctx.textAlign = "center";
  const xTickCount = Math.max(2, Math.min(7, Math.floor(plotWidth / 100)));
  const labelWidth = plotWidth / xTickCount;
  if (type === "scatter" || chart.histogramRange) {
    const [min, max] = chart.histogramRange ?? [xDomain.min, xDomain.max];
    const range = { min, max };
    for (const { value, label } of chartTickLabels(ticks(min, max, xTickCount)))
      ctx.fillText(
        label,
        left + scale(range, value) * plotWidth,
        bottom + 14,
        labelWidth,
      );
  } else {
    const step = Math.max(1, Math.ceil(marks.length / xTickCount));
    for (let i = 0; i < marks.length; i += step) {
      const mark = marks[i]!;
      ctx.fillText(
        shorten(
          ctx,
          (mark.label ?? formatCount(mark.x)) || "(empty)",
          labelWidth - 5,
        ),
        xAt(mark.x),
        bottom + 14,
      );
    }
  }
  ctx.fillText(xTitle, left + plotWidth / 2, height - 10, plotWidth);
  ctx.save();
  ctx.translate(10, (top + bottom) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(yTitle, 0, 0, bottom - top);
  ctx.restore();

  ctx.fillStyle = accent;
  ctx.strokeStyle = accent;
  if (bars) {
    const zero = yAt(0);
    const markWidth = Math.max(
      1,
      barWidth * (type === "histogram" ? 0.99 : 0.76),
    );
    for (const mark of marks)
      ctx.fillRect(
        xAt(mark.x) - markWidth / 2,
        Math.min(zero, yAt(mark.value)),
        markWidth,
        Math.max(1, Math.abs(yAt(mark.value) - zero)),
      );
  } else if (type === "line") {
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    let previous = -Infinity;
    for (const mark of marks) {
      const x = xAt(mark.x);
      const y = yAt(mark.value);
      if (mark.x === previous + 1) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      previous = mark.x;
    }
    ctx.stroke();
    const drawAllPoints = marks.length <= plotWidth / 6;
    for (const [index, mark] of marks.entries()) {
      const isolated =
        marks[index - 1]?.x !== mark.x - 1 &&
        marks[index + 1]?.x !== mark.x + 1;
      if (drawAllPoints || isolated)
        ctx.fillRect(xAt(mark.x) - 1.5, yAt(mark.value) - 1.5, 3, 3);
    }
  } else {
    ctx.globalAlpha = 0.65;
    for (const mark of marks)
      ctx.fillRect(xAt(mark.x) - 1.5, yAt(mark.value) - 1.5, 3, 3);
  }
}
