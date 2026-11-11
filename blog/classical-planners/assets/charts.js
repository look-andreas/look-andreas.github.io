// Small dependency-free SVG bar charts with hover tooltips and a table view.
(function () {
  const NS = "http://www.w3.org/2000/svg";
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };
  // bar with 4px rounded data end (right side), square at the baseline
  const barPath = (x0, y, w, h, r = 4) => {
    r = Math.min(r, w, h / 2);
    if (w <= 0) return "";
    return `M${x0},${y}H${x0 + w - r}Q${x0 + w},${y} ${x0 + w},${y + r}V${y + h - r}Q${x0 + w},${y + h} ${x0 + w - r},${y + h}H${x0}Z`;
  };

  function tooltip(fig) {
    let t = fig.querySelector(".tip");
    if (!t) { t = document.createElement("div"); t.className = "tip"; fig.appendChild(t); }
    return {
      show(html, evt) {
        t.innerHTML = html; t.style.opacity = 1;
        const r = fig.getBoundingClientRect();
        let x = evt.clientX - r.left + 12, y = evt.clientY - r.top - 36;
        x = Math.min(x, r.width - t.offsetWidth - 8);
        t.style.left = Math.max(8, x) + "px"; t.style.top = Math.max(4, y) + "px";
      },
      hide() { t.style.opacity = 0; },
    };
  }

  function tableView(fig, header, rows) {
    const d = document.createElement("details"); d.className = "data";
    d.innerHTML = `<summary>Show as table</summary><div class="table-scroll"><table><thead><tr>${header.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    fig.appendChild(d);
  }

  // Horizontal ranked bars. rows: [{name, value, kind: "ours"|"e2e"|"base"}]
  function hbar(svgHost, rows, o) {
    const fig = svgHost.closest("figure");
    const tip = tooltip(fig);
    const draw = () => {
      svgHost.innerHTML = "";
      const W = Math.max(300, svgHost.clientWidth), narrow = W < 480;
      const labelW = narrow ? 128 : 170, valW = 44, rowH = narrow ? 24 : 26, barH = rowH - 2 /* 2px gap */;
      const H = rows.length * rowH + 22;
      const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": o.aria }, svgHost);
      const x0 = labelW, plotW = W - labelW - valW;
      const max = o.max ?? Math.max(...rows.map((r) => r.value));
      const min = o.min ?? 0;
      const sx = (v) => ((v - min) / (max - min)) * plotW;
      const fs = narrow ? 12 : 13;
      // gridlines
      (o.ticks || []).forEach((t) => {
        const x = x0 + sx(t);
        el("line", { x1: x, x2: x, y1: 0, y2: H - 18, stroke: css("--grid"), "stroke-width": 1 }, svg);
        const tx = el("text", { x, y: H - 4, "text-anchor": "middle", "font-size": 11, fill: css("--text-muted") }, svg);
        tx.textContent = o.tickFmt ? o.tickFmt(t) : t;
      });
      el("line", { x1: x0, x2: x0, y1: 0, y2: H - 18, stroke: css("--axis"), "stroke-width": 1 }, svg);
      rows.forEach((r, i) => {
        const y = i * rowH;
        const color = r.kind === "ours" ? css("--series-1") : r.kind === "e2e" ? css("--series-2") : css("--ref-bar");
        const lab = el("text", { x: x0 - 8, y: y + barH / 2 + 4, "text-anchor": "end", "font-size": fs,
          fill: r.kind === "ours" ? css("--text-primary") : css("--text-secondary"), "font-weight": r.kind === "ours" ? 400 : 600 }, svg);
        lab.textContent = r.name;
        el("path", { d: barPath(x0, y, sx(r.value), barH), fill: color }, svg);
        const v = el("text", { x: x0 + sx(r.value) + 6, y: y + barH / 2 + 4, "font-size": 12, fill: css("--text-secondary") }, svg);
        v.textContent = o.fmt(r.value);
        const hit = el("rect", { x: 0, y, width: W, height: rowH, fill: "transparent" }, svg);
        hit.addEventListener("mousemove", (e) => tip.show(`<b>${r.name}</b><br>${o.valueLabel}: ${o.fmt(r.value)}${o.extra ? "<br>" + o.extra(r) : ""}`, e));
        hit.addEventListener("mouseleave", tip.hide);
      });
    };
    draw();
    new ResizeObserver(draw).observe(svgHost);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
    document.addEventListener("themechange", draw);
    tableView(fig, ["Planner", o.valueLabel], rows.map((r) => [r.name, o.fmt(r.value)]));
  }

  // Grouped horizontal bars: categories x 2 series. series: [{key, label, var}]
  function grouped(svgHost, cats, series, o) {
    const fig = svgHost.closest("figure");
    const tip = tooltip(fig);
    const draw = () => {
      svgHost.innerHTML = "";
      const W = Math.max(300, svgHost.clientWidth), narrow = W < 480;
      const labelW = narrow ? 120 : 210, valW = 48, barH = 16, gap = 2, groupGap = 16;
      const groupH = series.length * (barH + gap) - gap;
      const H = cats.length * (groupH + groupGap) + 6;
      const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": o.aria }, svgHost);
      const x0 = labelW, plotW = W - labelW - valW;
      const max = o.max ?? Math.max(...cats.flatMap((c) => series.map((s) => c[s.key])));
      const sx = (v) => (v / max) * plotW;
      el("line", { x1: x0, x2: x0, y1: 0, y2: H - 6, stroke: css("--axis"), "stroke-width": 1 }, svg);
      cats.forEach((c, i) => {
        const gy = i * (groupH + groupGap);
        const lab = el("text", { x: x0 - 8, y: gy + groupH / 2 + 4, "text-anchor": "end", "font-size": narrow ? 12 : 13, fill: css("--text-primary") }, svg);
        lab.textContent = narrow && c.short ? c.short : c[o.catKey];
        series.forEach((s, j) => {
          const y = gy + j * (barH + gap), v = c[s.key];
          el("path", { d: barPath(x0, y, sx(v), barH), fill: css(s.var) }, svg);
          const t = el("text", { x: x0 + sx(v) + 6, y: y + barH / 2 + 4, "font-size": 12, fill: css("--text-secondary") }, svg);
          t.textContent = o.fmt(v);
        });
        const hit = el("rect", { x: 0, y: gy - groupGap / 2, width: W, height: groupH + groupGap, fill: "transparent" }, svg);
        hit.addEventListener("mousemove", (e) => tip.show(`<b>${c[o.catKey]}</b><br>${series.map((s) => `${s.label}: ${o.fmt(c[s.key])}`).join("<br>")}`, e));
        hit.addEventListener("mouseleave", tip.hide);
      });
    };
    draw();
    new ResizeObserver(draw).observe(svgHost);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
    document.addEventListener("themechange", draw);
    tableView(fig, [o.catLabel, ...series.map((s) => s.label)], cats.map((c) => [c[o.catKey], ...series.map((s) => o.fmt(c[s.key]))]));
  }

  window.Charts = { hbar, grouped };
})();
