"""Tiny dependency-free SVG charts for the experiment report (static images).

Light surface, the validated default categorical order (blue, orange, aqua;
three slots at most per chart), 2px lines, hairline grid, one y-axis, legend
plus direct labels at line ends. Every chart is written next to its CSV, which
is the table view.
"""

from __future__ import annotations

from html import escape
from pathlib import Path

SERIES = ["#257de0", "#f47230", "#00b894"]  # slots 1-3: validated for every chart form
INK, INK2, GRID, AXIS, SURFACE = "#191919", "#666666", "#e7e7e7", "#c2c2c2", "#ffffff"
FONT = 'font-family="system-ui,-apple-system,Segoe UI,sans-serif"'

W, H = 720, 380
L, R, T, B = 72, 140, 56, 56


def _nice(maximum: float) -> float:
    if maximum <= 0:
        return 1.0
    step = 10 ** len(str(int(maximum))) / 10
    for factor in (1, 2, 2.5, 5, 10):
        if maximum <= step * factor * 5:
            return step * factor
    return step * 10


def _frame(title: str, subtitle: str, x_label: str, y_label: str, y_max: float,
           fmt=lambda v: f"{v:g}") -> tuple[list[str], float]:
    tick = _nice(y_max) if y_max > 0 else 1
    top = tick * max(1, int(y_max / tick + 0.999))
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
        f'{FONT} role="img" aria-label="{escape(title)}">',
        f'<rect width="{W}" height="{H}" fill="{SURFACE}"/>',
        f'<text x="{L}" y="24" font-size="15" font-weight="600" fill="{INK}">{escape(title)}</text>',
        f'<text x="{L}" y="42" font-size="12" fill="{INK2}">{escape(subtitle)}</text>',
    ]
    value = 0.0
    while value <= top + 1e-9:
        y = H - B - (value / top) * (H - T - B)
        parts.append(f'<line x1="{L}" x2="{W - R}" y1="{y:.1f}" y2="{y:.1f}" stroke="{GRID}"/>')
        parts.append(f'<text x="{L - 8}" y="{y + 4:.1f}" font-size="11" fill="{INK2}" '
                     f'text-anchor="end" style="font-variant-numeric:tabular-nums">{fmt(value)}</text>')
        value += tick
    parts.append(f'<line x1="{L}" x2="{W - R}" y1="{H - B}" y2="{H - B}" stroke="{AXIS}"/>')
    parts.append(f'<text x="{W - R}" y="{H - B + 36}" font-size="11" fill="{INK2}" '
                 f'text-anchor="end">{escape(x_label)}</text>')
    parts.append(f'<text x="{L}" y="{T - 8}" font-size="11" fill="{INK2}">{escape(y_label)}</text>')
    return parts, top


def _legend(parts: list[str], names: list[str], colors: list[str]) -> None:
    if len(names) < 2:
        return  # one series: the title names it
    x = L
    for index, name in enumerate(names):
        parts.append(f'<rect x="{x}" y="{H - B + 24}" width="10" height="10" rx="2" '
                     f'fill="{colors[index]}"/>')
        parts.append(f'<text x="{x + 14}" y="{H - B + 33}" font-size="11" fill="{INK2}">'
                     f'{escape(name)}</text>')
        x += 24 + 7 * len(name)


def line_chart(path: str | Path, title: str, subtitle: str, x_label: str, y_label: str,
               series: dict[str, list[tuple[float, float]]], step: bool = False,
               references: list[tuple[str, float]] | None = None,
               x_references: list[tuple[str, float]] | None = None,
               fmt=lambda v: f"{v:g}", x_fmt=lambda v: f"{v:g}",
               colors: list[str] | None = None) -> None:
    """``colors`` keeps one entity's color across charts (default: slots in order)."""
    names = list(series)[:3]
    colors = colors or SERIES
    xs = [x for name in names for x, _ in series[name]] + [v for _, v in x_references or []] or [0, 1]
    ys = [y for name in names for _, y in series[name]] + [v for _, v in references or []]
    x_min, x_max = min(xs), max(xs)
    x_span = (x_max - x_min) or 1
    parts, top = _frame(title, subtitle, x_label, y_label, max(ys or [1]), fmt)
    plot_w, plot_h = W - L - R, H - T - B

    def px(x: float) -> float:
        return L + (x - x_min) / x_span * plot_w

    def py(y: float) -> float:
        return H - B - y / top * plot_h

    data_xs = sorted({x for name in names for x, _ in series[name]})
    ticks = data_xs if len(data_xs) <= 8 else [x_min + x_span * k / 5 for k in range(6)]
    for value in ticks:
        parts.append(f'<text x="{px(value):.1f}" y="{H - B + 16}" font-size="11" fill="{INK2}" '
                     f'text-anchor="middle" style="font-variant-numeric:tabular-nums">'
                     f'{x_fmt(value)}</text>')
    for k, (label, value) in enumerate(sorted(x_references or [], key=lambda r: r[1])):
        parts.append(f'<line x1="{px(value):.1f}" x2="{px(value):.1f}" y1="{T}" y2="{H - B}" '
                     f'stroke="{INK2}" stroke-dasharray="4 4"/>')
        right = px(value) > L + plot_w * 0.7  # near the right edge: put the label on the left
        parts.append(f'<text x="{px(value) + (-4 if right else 4):.1f}" y="{T + 10 + 13 * k}" '
                     f'font-size="11" fill="{INK2}" text-anchor="{"end" if right else "start"}">'
                     f'{escape(label)}</text>')
    for label, value in references or []:
        parts.append(f'<line x1="{L}" x2="{W - R}" y1="{py(value):.1f}" y2="{py(value):.1f}" '
                     f'stroke="{INK2}" stroke-dasharray="4 4"/>')
        parts.append(f'<text x="{W - R + 6}" y="{py(value) + 4:.1f}" font-size="11" fill="{INK2}">'
                     f'{escape(label)}</text>')
    ends = []
    for index, name in enumerate(names):
        points = sorted(series[name])
        if not points:
            continue
        coords = []
        for k, (x, y) in enumerate(points):
            if step and k:
                coords.append(f"{px(x):.1f},{py(points[k - 1][1]):.1f}")
            coords.append(f"{px(x):.1f},{py(y):.1f}")
        parts.append(f'<polyline points="{" ".join(coords)}" fill="none" stroke="{colors[index]}" '
                     f'stroke-width="2" stroke-linejoin="round"/>')
        if not step:
            for x, y in points:
                parts.append(f'<circle cx="{px(x):.1f}" cy="{py(y):.1f}" r="4" '
                             f'fill="{colors[index]}" stroke="{SURFACE}" stroke-width="2"/>')
        last_x, last_y = points[-1]
        ends.append([py(last_y) + 4, px(last_x) + 8, name])
    ends.sort()
    for k in range(1, len(ends)):  # keep end labels at least 13px apart
        ends[k][0] = max(ends[k][0], ends[k - 1][0] + 13)
    for y, x, name in ends:
        parts.append(f'<text x="{min(x, W - R + 8):.1f}" y="{y:.1f}" font-size="11" fill="{INK}">'
                     f'{escape(name)}</text>')
    _legend(parts, names, colors)
    parts.append("</svg>")
    Path(path).write_text("\n".join(parts), encoding="utf-8")


def bar_chart(path: str | Path, title: str, subtitle: str, y_label: str,
              groups: list[str], series: dict[str, list[float]], fmt=lambda v: f"{v:g}",
              colors: list[str] | None = None) -> None:
    names = list(series)[:3]
    colors = colors or SERIES
    top_value = max((v for name in names for v in series[name]), default=1)
    parts, top = _frame(title, subtitle, "", y_label, top_value, fmt)
    plot_w, plot_h = W - L - R, H - T - B
    group_w = plot_w / max(len(groups), 1)
    bar_w = min(36, (group_w - 24) / max(len(names), 1) - 2)
    for g, group in enumerate(groups):
        start = L + g * group_w + (group_w - len(names) * (bar_w + 2)) / 2
        for index, name in enumerate(names):
            value = series[name][g]
            height = value / top * plot_h
            x = start + index * (bar_w + 2)
            y = H - B - height
            radius = min(4, height / 2)
            parts.append(
                f'<path d="M{x:.1f},{H - B} V{y + radius:.1f} Q{x:.1f},{y:.1f} {x + radius:.1f},{y:.1f} '
                f'H{x + bar_w - radius:.1f} Q{x + bar_w:.1f},{y:.1f} {x + bar_w:.1f},{y + radius:.1f} '
                f'V{H - B} Z" fill="{colors[index]}"><title>{escape(name)} {escape(group)}: '
                f'{fmt(value)}</title></path>'
            )
            parts.append(f'<text x="{x + bar_w / 2:.1f}" y="{y - 5:.1f}" font-size="10" '
                         f'fill="{INK}" text-anchor="middle">{fmt(value)}</text>')
        parts.append(f'<text x="{L + g * group_w + group_w / 2:.1f}" y="{H - B + 16}" font-size="11" '
                     f'fill="{INK2}" text-anchor="middle">{escape(group)}</text>')
    _legend(parts, names, colors)
    parts.append("</svg>")
    Path(path).write_text("\n".join(parts), encoding="utf-8")
