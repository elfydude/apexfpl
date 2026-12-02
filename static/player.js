/* Apex FPL — Player Profile page */
(() => {
  "use strict";

  // ------------------------------------------------------------------ state
  const state = {
    id: null,
    profile: null,
    timeline: "current",       // current | last | past3 | all | last6 | season:<slug>
    metric: "total_points",
    fmStat: "FotMob rating",
    sort: "gw",
    expanded: new Set(),       // "<slug>:<fixture>"
    matchCache: {},
    logLimit: 20,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const fmt1 = (v) => (Math.round(num(v) * 10) / 10).toFixed(1);
  const fmt2 = (v) => num(v).toFixed(2);
  const fmtInt = (v) => Math.round(num(v)).toLocaleString();
  const fmtPrice = (v) => (v == null ? "–" : `£${fmt1(v)}m`);
  const fmtSigned = (v, f = fmt1) => (num(v) > 0 ? "+" : num(v) < 0 ? "−" : "±") + f(Math.abs(num(v)));
  const ordinal = (n) => { const s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };

  // ------------------------------------------------------------------ simple FPL metrics
  const sum = (key) => (rows) => rows.reduce((a, r) => a + num(r[key]), 0);
  const METRICS = [
    { key: "total_points", label: "Points", agg: sum("total_points"), fmt: fmtInt },
    { key: "minutes", label: "Minutes", agg: sum("minutes"), fmt: fmtInt },
    { key: "goals_scored", label: "Goals", agg: sum("goals_scored"), fmt: fmtInt },
    { key: "assists", label: "Assists", agg: sum("assists"), fmt: fmtInt },
    { key: "clean_sheets", label: "Clean sheets", agg: sum("clean_sheets"), fmt: fmtInt },
    { key: "saves", label: "Saves", agg: sum("saves"), fmt: fmtInt, gkOnly: true },
    { key: "bonus", label: "Bonus", agg: sum("bonus"), fmt: fmtInt },
  ];
  const metricByKey = Object.fromEntries(METRICS.map((m) => [m.key, m]));

  /** Formats a FotMob stat value by its label. */
  function fmtFm(label, v) {
    if (v == null) return "–";
    if (/ %$/.test(label)) return `${Math.round(v)}%`;
    if (/rating/i.test(label)) return num(v).toFixed(1);
    if (!Number.isInteger(v)) return Math.abs(v) >= 10 ? fmt1(v) : fmt2(v);
    return fmtInt(v);
  }

  // ------------------------------------------------------------------ boot
  function playerIdFromUrl() {
    const m = location.pathname.match(/\/player\/(\d+)/);
    if (m) return parseInt(m[1], 10);
    const q = new URLSearchParams(location.search).get("id");
    return q ? parseInt(q, 10) : null;
  }

  async function loadGameweek() {
    try {
      const res = await fetch("/api/gameweek");
      const d = await res.json();
      if (d && d.target_gameweek) $("navGwText").textContent = `Gameweek ${d.target_gameweek}`;
    } catch (e) { /* header pill stays generic */ }
  }

  async function load(id) {
    state.id = id;
    state.expanded.clear();
    state.logLimit = 20;
    $("ppLoading").classList.remove("hidden");
    $("ppContent").classList.add("hidden");
    $("ppError").classList.add("hidden");
    try {
      const res = await fetch(`/api/player/${id}/profile`);
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Player not found");
      state.profile = data;
      const hasCurrent = data.seasons.some((s) => s.is_current && s.gameweeks.length);
      state.timeline = hasCurrent ? "current" : "last";
      const isGk = data.player.position === "GKP";
      if (!metricByKey[state.metric] || (metricByKey[state.metric].gkOnly && !isGk)) state.metric = "total_points";
      const cat = data.fotmob_catalog || [];
      if (!cat.some((c) => c.label === state.fmStat)) state.fmStat = cat.length ? cat[0].label : null;
      renderAll();
      $("ppLoading").classList.add("hidden");
      $("ppContent").classList.remove("hidden");
      // charts measure their container, so draw once visible
      renderCharts();
    } catch (e) {
      $("ppLoading").classList.add("hidden");
      const err = $("ppError");
      err.innerHTML = `<h2>Couldn't load this player</h2><p>${esc(e.message)}</p><p><a href="/">Back to the dashboard</a> or search for another player above.</p>`;
      err.classList.remove("hidden");
    }
  }

  function renderAll() {
    document.title = `${state.profile.player.web_name} — Player Profile | Apex FPL`;
    renderHero();
    renderPercentiles();
    renderTimelineBar();
    renderPeriod();
    renderSeasonTable();
  }

  // ------------------------------------------------------------------ hero
  function renderHero() {
    const p = state.profile.player;
    const cur = state.profile.seasons.find((s) => s.is_current) || state.profile.seasons[0];
    const img = $("ppPhoto");
    img.onerror = () => {
      if (p.photo_url_fallback && img.src !== p.photo_url_fallback) img.src = p.photo_url_fallback;
      else img.parentElement.classList.add("pp-photo-empty");
    };
    img.parentElement.classList.remove("pp-photo-empty");
    img.src = p.photo_url || "";
    img.alt = p.web_name;
    $("ppName").innerHTML = `${esc(p.full_name || p.web_name)}${p.full_name && p.full_name !== p.web_name ? ` <span class="pp-webname">${esc(p.web_name)}</span>` : ""}`;

    const tags = [
      `<span class="tag">${esc(p.position || "")}</span>`,
      `<span class="tag tag-team">${esc(p.team_name || p.team_short || "")}</span>`,
    ];
    if (p.status && p.status !== "a") tags.push(`<span class="tag pp-tag-warn">${p.status === "d" ? "Doubtful" : p.status === "i" ? "Injured" : p.status === "s" ? "Suspended" : "Unavailable"}</span>`);
    $("ppTags").innerHTML = tags.join("");
    const news = $("ppNews");
    if (p.news) { news.textContent = p.news; news.classList.remove("hidden"); } else news.classList.add("hidden");

    const t = cur.totals || {};
    const kpis = [
      { label: "Price", value: fmtPrice(p.cost), delta: p.cost_change_start, deltaFmt: (v) => `${fmtSigned(v)} this season` },
      { label: `${cur.label} points`, value: fmtInt(t.total_points ?? p.total_points) },
    ];
    $("ppHeroKpis").innerHTML = kpis.map((k) => `
      <div class="pp-kpi">
        <span class="pp-kpi-label">${esc(k.label)}</span>
        <span class="pp-kpi-value">${k.value}</span>
        ${k.delta != null ? `<span class="pp-kpi-delta ${k.delta > 0 ? "up" : k.delta < 0 ? "down" : ""}">${k.delta > 0 ? "▲" : k.delta < 0 ? "▼" : "•"} ${esc(k.deltaFmt(k.delta))}</span>` : ""}
      </div>`).join("");
  }

  // ------------------------------------------------------------------ percentiles
  function renderPercentiles() {
    const pc = state.profile.percentiles || {};
    const metrics = pc.metrics || [];
    const posName = { GKP: "goalkeepers", DEF: "defenders", MID: "midfielders", FWD: "forwards" }[pc.position] || "players";
    $("ppPctSub").textContent = metrics.length
      ? `Against ${pc.pool_size} ${posName} this season with ${pc.min_minutes}+ minutes`
      : "Not enough data yet this season.";
    $("ppPctGrid").innerHTML = metrics.map((m) => {
      const val = m.key === "selected_by_percent" ? `${fmt1(m.value)}%` : m.decimals === 0 ? fmtInt(m.value) : num(m.value).toFixed(m.decimals);
      const tier = m.percentile >= 90 ? "elite" : m.percentile >= 70 ? "high" : m.percentile >= 40 ? "mid" : "low";
      return `<div class="pp-pct-card">
        <span class="pp-kpi-label">${esc(m.label)}</span>
        <div class="pp-pct-top"><span class="pp-pct-value">${val}</span><span class="pp-pct-rank pp-tier-${tier}">${ordinal(m.percentile)}</span></div>
        <div class="pp-pct-meter" role="img" aria-label="${ordinal(m.percentile)} percentile"><span class="pp-tier-${tier}" style="width:${Math.max(2, m.percentile)}%"></span></div>
        <span class="pp-pct-sub">#${m.rank} of ${m.of}${m.percentile >= 50 ? ` · top ${Math.max(1, 100 - m.percentile)}%` : ""}</span>
      </div>`;
    }).join("");
  }

  // ------------------------------------------------------------------ timeline
  function timelineOptions() {
    const seasons = state.profile.seasons;
    const cur = seasons.find((s) => s.is_current);
    const past = seasons.filter((s) => !s.is_current);
    const opts = [];
    if (cur && cur.gameweeks.length) {
      opts.push({ key: "last6", label: "Last 6 GWs" });
      opts.push({ key: "current", label: "This season" });
    }
    if (past.length) opts.push({ key: "last", label: "Last season" });
    if (past.length > 1) opts.push({ key: "past3", label: `Past ${past.length} seasons` });
    if (cur && cur.gameweeks.length && past.length) opts.push({ key: "all", label: "All" });
    past.forEach((s) => opts.push({ key: `season:${s.slug}`, label: s.label, small: true }));
    return opts;
  }

  function selectedSeasons() {
    const seasons = state.profile.seasons;
    const cur = seasons.filter((s) => s.is_current);
    const past = seasons.filter((s) => !s.is_current);
    let list;
    switch (state.timeline) {
      case "current": case "last6": list = cur; break;
      case "last": list = past.slice(0, 1); break;
      case "past3": list = past.slice(0, 3); break;
      case "all": list = [...cur, ...past]; break;
      default: list = seasons.filter((s) => `season:${s.slug}` === state.timeline);
    }
    return [...list].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /** Per-gameweek buckets (double gameweeks merged), chronological across selected seasons. */
  function buildBuckets() {
    const buckets = [];
    for (const s of selectedSeasons()) {
      const byRound = new Map();
      for (const r of s.gameweeks) {
        if (!byRound.has(r.round)) byRound.set(r.round, []);
        byRound.get(r.round).push(r);
      }
      [...byRound.keys()].sort((a, b) => a - b).forEach((round) => buckets.push({ season: s, round, rows: byRound.get(round) }));
    }
    return state.timeline === "last6" ? buckets.slice(-6) : buckets;
  }

  function renderTimelineBar() {
    $("ppTimeline").innerHTML = timelineOptions().map((o) =>
      `<button role="tab" data-tl="${o.key}" class="${o.key === state.timeline ? "active" : ""} ${o.small ? "pp-seg-season" : ""}" aria-selected="${o.key === state.timeline}">${esc(o.label)}</button>`
    ).join("");
    $("ppTimeline").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      state.timeline = b.dataset.tl;
      state.expanded.clear();
      state.logLimit = 20;
      renderTimelineBar();
      renderPeriod();
      renderCharts();
    }));
    const seasons = selectedSeasons();
    $("ppTimelineMeta").textContent = seasons.map((s) => `${s.label}${s.team_short ? " · " + s.team_short : ""}`).join("  →  ");
  }

  // ------------------------------------------------------------------ period summary
  function periodTotals(buckets) {
    const rows = buckets.flatMap((b) => b.rows);
    const t = {};
    ["total_points", "minutes", "goals_scored", "assists", "clean_sheets", "bonus", "saves"].forEach((k) => (t[k] = sum(k)(rows)));
    t.apps = rows.filter((r) => num(r.minutes) > 0).length;
    t.per90 = t.minutes ? (t.total_points / t.minutes) * 90 : 0;
    const prices = buckets.map((b) => b.rows[0].price).filter((v) => v);
    t.priceStart = prices[0]; t.priceEnd = prices[prices.length - 1];
    t.priceMin = prices.length ? Math.min(...prices) : null; t.priceMax = prices.length ? Math.max(...prices) : null;
    const ratings = rows.map((r) => r.fm_rating).filter((v) => typeof v === "number");
    t.avgRating = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;
    return t;
  }

  function renderPeriod() {
    const buckets = buildBuckets();
    const t = periodTotals(buckets);
    const isGk = state.profile.player.position === "GKP";
    const tiles = [
      ["Points", fmtInt(t.total_points), `${buckets.length} gameweeks`],
      ["Appearances", fmtInt(t.apps), `${fmtInt(t.minutes)} mins`],
      isGk ? ["Saves", fmtInt(t.saves), ""] : ["Goals", fmtInt(t.goals_scored), ""],
      isGk ? ["Clean sheets", fmtInt(t.clean_sheets), ""] : ["Assists", fmtInt(t.assists), ""],
      ["Points per 90", fmt2(t.per90), ""],
      ["Avg FotMob rating", t.avgRating != null ? t.avgRating.toFixed(2) : "–", ""],
      ["Bonus", fmtInt(t.bonus), ""],
      ["Price change", t.priceStart != null ? fmtSigned(t.priceEnd - t.priceStart) : "–", t.priceStart != null ? `${fmtPrice(t.priceStart)} → ${fmtPrice(t.priceEnd)}` : ""],
    ];
    $("ppSummary").innerHTML = tiles.map(([l, v, s]) => `
      <div class="pp-stat-tile"><span class="pp-stat-label">${esc(l)}</span><span class="pp-stat-value">${v}</span>${s ? `<span class="pp-stat-sub">${esc(s)}</span>` : ""}</div>`).join("");
    renderMetricChips();
    renderLog(buckets);
  }

  function renderCharts() {
    if (!state.profile || $("ppContent").classList.contains("hidden")) return;
    const buckets = buildBuckets();
    renderMetricChart(buckets);
    renderPriceChart(buckets, periodTotals(buckets));
    renderFotmob(buckets);
  }

  // ------------------------------------------------------------------ generic line chart
  function niceScale(lo, hi, ticks = 4) {
    if (hi === lo) { hi = lo + 1; }
    const raw = (hi - lo) / ticks;
    const exp = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / exp;
    const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
    return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
  }

  /**
   * opts: { n, series:[{values, cls, dots, name}], seasonOf(i)->{slug,label}, xLabel(i), fmt,
   *         height, zeroBase, hollow(i), tooltip(i), onClick(i), ariaLabel }
   */
  function lineChart(el, opts) {
    const width = Math.max(320, el.clientWidth || 900);
    const height = opts.height || 260;
    const m = { top: 18, right: 18, bottom: 32, left: 50 };
    const pw = width - m.left - m.right, ph = height - m.top - m.bottom;
    const n = opts.n;
    const all = opts.series.flatMap((s) => s.values).filter((v) => v != null);
    if (!n || !all.length) { el.innerHTML = `<div class="pp-empty">No data in this period.</div>`; return; }
    let lo = Math.min(...all), hi = Math.max(...all);
    if (opts.zeroBase !== false) lo = Math.min(0, lo);
    if (opts.minSpan && hi - lo < opts.minSpan) hi = lo + opts.minSpan;
    const sc = niceScale(lo, hi);
    const y = (v) => m.top + ph - ((v - sc.lo) / (sc.hi - sc.lo)) * ph;
    const step = n > 1 ? pw / (n - 1) : 0;
    const x = (i) => (n > 1 ? m.left + step * i : m.left + pw / 2);

    let svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(opts.ariaLabel || "")}">`;
    for (let v = sc.lo; v <= sc.hi + sc.step / 1000; v += sc.step) {
      svg += `<line x1="${m.left}" x2="${width - m.right}" y1="${y(v)}" y2="${y(v)}" class="pp-grid"/>`;
      svg += `<text x="${m.left - 8}" y="${y(v) + 4}" class="pp-axis-label" text-anchor="end">${opts.fmt(v)}</text>`;
    }
    // season dividers + labels
    const multi = new Set([...Array(n).keys()].map((i) => opts.seasonOf(i).slug)).size > 1;
    for (let i = 0; i < n; i++) {
      const s = opts.seasonOf(i);
      const newSeason = i === 0 || opts.seasonOf(i - 1).slug !== s.slug;
      if (newSeason && i > 0) {
        const xx = (x(i - 1) + x(i)) / 2;
        svg += `<line x1="${xx}" x2="${xx}" y1="${m.top}" y2="${m.top + ph}" class="pp-divider"/>`;
      }
      if (newSeason && multi) svg += `<text x="${(i === 0 ? x(0) : (x(i - 1) + x(i)) / 2) + 6}" y="${m.top + 11}" class="pp-season-label">${esc(s.label)}</text>`;
    }
    // x labels
    const every = n <= 12 ? 1 : n <= 40 ? 2 : n <= 80 ? 5 : 10;
    for (let i = 0; i < n; i++) {
      if (i % every === 0) svg += `<text x="${x(i)}" y="${m.top + ph + 18}" class="pp-axis-label" text-anchor="middle">${esc(opts.xLabel(i))}</text>`;
    }
    // series (break at nulls and season boundaries)
    opts.series.forEach((s) => {
      let d = "";
      s.values.forEach((v, i) => {
        if (v == null) return;
        const brk = i === 0 || s.values[i - 1] == null || opts.seasonOf(i - 1).slug !== opts.seasonOf(i).slug;
        d += `${brk ? " M" : " L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      });
      if (s.area) {
        // shaded area per continuous run
        const runs = d.trim().split(" M").map((seg) => seg.replace(/^M/, ""));
        runs.forEach((seg) => {
          const pts = seg.trim().split(" L");
          if (pts.length < 2) return;
          const first = pts[0].split(",")[0], last = pts[pts.length - 1].split(",")[0];
          svg += `<path class="${s.area}" d="M${first},${y(sc.lo)} L${pts.join(" L")} L${last},${y(sc.lo)} Z"/>`;
        });
      }
      svg += `<path class="${s.cls}" d="${d}"/>`;
      if (s.dots) s.values.forEach((v, i) => {
        if (v == null) return;
        const hollow = opts.hollow && opts.hollow(i);
        svg += `<circle class="pp-pt ${hollow ? "hollow" : ""}" data-i="${i}" cx="${x(i)}" cy="${y(v)}" r="${n > 60 ? 2.5 : 4}"/>`;
      });
    });
    if (sc.lo < 0) svg += `<line x1="${m.left}" x2="${width - m.right}" y1="${y(0)}" y2="${y(0)}" class="pp-axis"/>`;
    svg += `<line class="pp-hover-line hidden" y1="${m.top}" y2="${m.top + ph}"/>`;
    svg += `<circle class="pp-hover-dot hidden" r="5"/>`;
    svg += `<rect class="pp-hit" x="${m.left - Math.max(6, step / 2)}" y="${m.top}" width="${pw + Math.max(12, step)}" height="${ph}"/>`;
    svg += `</svg>`;
    el.innerHTML = svg;

    const main = opts.series[0].values;
    bindHover(el, n, (px) => Math.max(0, Math.min(n - 1, Math.round(n > 1 ? (px - m.left) / step : 0))), x, (i) => (main[i] == null ? null : y(main[i])), opts.tooltip, opts.onClick);
  }

  function bindHover(el, n, idxFromPx, x, yOf, html, onClick) {
    const svg = el.querySelector("svg");
    const hit = svg.querySelector(".pp-hit");
    const line = svg.querySelector(".pp-hover-line");
    const dot = svg.querySelector(".pp-hover-dot");
    const tt = $("ppTooltip");
    const idxAt = (ev) => {
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / svg.viewBox.baseVal.width || 1;
      return idxFromPx((ev.clientX - rect.left) / scale);
    };
    const move = (ev) => {
      const i = idxAt(ev);
      line.setAttribute("x1", x(i)); line.setAttribute("x2", x(i)); line.classList.remove("hidden");
      const yy = yOf(i);
      if (yy != null) { dot.setAttribute("cx", x(i)); dot.setAttribute("cy", yy); dot.classList.remove("hidden"); } else dot.classList.add("hidden");
      tt.innerHTML = html(i) + (onClick ? `<div class="pp-tt-hint">Click for match details</div>` : "");
      tt.classList.remove("hidden");
      const tw = tt.offsetWidth, th = tt.offsetHeight;
      let left = ev.clientX + 14, top = ev.clientY - th - 12;
      if (left + tw > window.innerWidth - 8) left = ev.clientX - tw - 14;
      if (top < 8) top = ev.clientY + 16;
      tt.style.left = `${left}px`; tt.style.top = `${top}px`;
    };
    const leave = () => { tt.classList.add("hidden"); line.classList.add("hidden"); dot.classList.add("hidden"); };
    hit.addEventListener("mousemove", move);
    hit.addEventListener("mouseleave", leave);
    if (onClick) { hit.style.cursor = "pointer"; hit.addEventListener("click", (ev) => { leave(); onClick(idxAt(ev)); }); }
  }

  function legend(items) {
    return items.map((it) => `<span class="pp-legend-item"><span class="pp-swatch ${it.cls}"></span>${esc(it.label)}</span>`).join("");
  }

  function openMatch(slug, fixture) {
    const key = `${slug}:${fixture}`;
    state.expanded.add(key);
    state.logLimit = Infinity;
    renderLog(buildBuckets());
    const row = document.querySelector(`tr[data-key="${key}"]`);
    if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const oppText = (rows) => rows.map((r) => `${esc(r.opponent_short || "?")} (${r.was_home ? "H" : "A"})${r.score ? " " + esc(r.score) : ""}`).join(", ");

  // ------------------------------------------------------------------ FPL metric chart
  function renderMetricChips() {
    const isGk = state.profile.player.position === "GKP";
    $("ppMetricChips").innerHTML = METRICS.filter((m) => !m.gkOnly || isGk).map((m) =>
      `<button class="pp-chip ${m.key === state.metric ? "active" : ""}" data-metric="${m.key}" aria-pressed="${m.key === state.metric}">${esc(m.label)}</button>`).join("");
    $("ppMetricChips").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      state.metric = b.dataset.metric;
      renderMetricChips();
      renderMetricChart(buildBuckets());
    }));
  }

  function rollingAvg(values, w = 4) {
    return values.map((_, i) => {
      if (i < w - 1) return null;
      const win = values.slice(i - w + 1, i + 1);
      return win.reduce((a, b) => a + b, 0) / w;
    });
  }

  function renderMetricChart(buckets) {
    const metric = metricByKey[state.metric];
    $("ppMetricTitle").textContent = `${metric.label} by gameweek`;
    const values = buckets.map((b) => metric.agg(b.rows));
    const total = values.reduce((a, b) => a + b, 0);
    $("ppMetricSub").textContent = buckets.length ? `Total ${metric.fmt(total)} · ${fmt2(total / buckets.length)} per gameweek` : "";
    const avg = rollingAvg(values);
    const showAvg = values.length >= 6;
    $("ppMetricLegend").innerHTML = legend([{ cls: "sw-main", label: metric.label }, ...(showAvg ? [{ cls: "sw-avg", label: "4-GW average" }] : [])]);
    lineChart($("ppMetricChart"), {
      n: buckets.length,
      series: [{ values, cls: "pp-line-main", dots: true, area: "pp-area-main" }, ...(showAvg ? [{ values: avg, cls: "pp-line-avg" }] : [])],
      seasonOf: (i) => buckets[i].season,
      xLabel: (i) => buckets[i].round,
      fmt: metric.fmt,
      minSpan: metric.key === "total_points" ? 10 : metric.key === "minutes" ? 90 : 1,
      hollow: (i) => !buckets[i].rows.some((r) => num(r.minutes) > 0),
      ariaLabel: `${metric.label} per gameweek`,
      tooltip: (i) => {
        const b = buckets[i];
        const played = b.rows.some((r) => num(r.minutes) > 0);
        return `<div class="pp-tt-head">${esc(b.season.label)} · GW${b.round}</div>
          <div class="pp-tt-sub">vs ${oppText(b.rows)}</div>
          <div class="pp-tt-row"><span>${esc(metric.label)}</span><b>${metric.fmt(values[i])}</b></div>
          ${metric.key !== "total_points" ? `<div class="pp-tt-row"><span>Points</span><b>${fmtInt(sum("total_points")(b.rows))}</b></div>` : ""}
          ${showAvg && avg[i] != null ? `<div class="pp-tt-row"><span>4-GW average</span><b>${fmt1(avg[i])}</b></div>` : ""}
          ${played ? "" : `<div class="pp-tt-sub">Did not play</div>`}`;
      },
      onClick: (i) => openMatch(buckets[i].season.slug, buckets[i].rows[0].fixture),
    });
  }

  // ------------------------------------------------------------------ price chart
  function renderPriceChart(buckets, t) {
    const values = buckets.map((b) => b.rows[0].price || null);
    if (!buckets.length || values.every((v) => !v)) {
      $("ppPriceChart").innerHTML = `<div class="pp-empty">No price data for this period.</div>`;
      $("ppPriceStats").innerHTML = ""; $("ppPriceSub").textContent = ""; return;
    }
    const change = t.priceEnd - t.priceStart;
    $("ppPriceSub").textContent = `${fmtPrice(t.priceStart)} → ${fmtPrice(t.priceEnd)} over ${buckets.length} gameweeks`;
    $("ppPriceStats").innerHTML = `
      <span><em>Start</em>${fmtPrice(t.priceStart)}</span>
      <span><em>Latest</em>${fmtPrice(t.priceEnd)}</span>
      <span><em>High</em>${fmtPrice(t.priceMax)}</span>
      <span><em>Low</em>${fmtPrice(t.priceMin)}</span>
      <span class="${change > 0 ? "up" : change < 0 ? "down" : ""}"><em>Change</em>${fmtSigned(change)}</span>`;
    lineChart($("ppPriceChart"), {
      n: buckets.length,
      series: [{ values, cls: "pp-line-price", dots: buckets.length <= 40, area: "pp-area-price" }],
      seasonOf: (i) => buckets[i].season,
      xLabel: (i) => buckets[i].round,
      fmt: (v) => `£${num(v).toFixed(1)}`,
      zeroBase: false,
      minSpan: 1,
      height: 220,
      ariaLabel: "Price per gameweek",
      tooltip: (i) => {
        const b = buckets[i];
        const prev = i > 0 && buckets[i - 1].season.slug === b.season.slug ? values[i - 1] : null;
        const delta = prev && values[i] ? values[i] - prev : 0;
        return `<div class="pp-tt-head">${esc(b.season.label)} · GW${b.round}</div>
          <div class="pp-tt-row"><span>Price</span><b>${fmtPrice(values[i])}</b></div>
          ${delta ? `<div class="pp-tt-row"><span>Change</span><b class="${delta > 0 ? "up" : "down"}">${fmtSigned(delta)}</b></div>` : ""}`;
      },
    });
  }

  // ------------------------------------------------------------------ FotMob match-by-match
  function fmMatches(buckets) {
    return buckets.flatMap((b) => b.rows.filter((r) => r.fm && num(r.minutes) > 0).map((r) => ({ r, s: b.season })));
  }

  function renderFotmob(buckets) {
    const catalog = state.profile.fotmob_catalog || [];
    const matches = fmMatches(buckets);
    const chart = $("ppFmChart"), grid = $("ppFmGrid");
    if (!catalog.length || !matches.length) {
      $("ppFmTitle").textContent = "FotMob match stats";
      $("ppFmSub").textContent = "Premier League, match by match";
      $("ppFmLegend").innerHTML = "";
      chart.innerHTML = `<div class="pp-empty">${catalog.length ? "No FotMob match data for this period." : "FotMob match stats haven't been collected for this player yet."}</div>`;
      grid.innerHTML = "";
      return;
    }
    if (!catalog.some((c) => c.label === state.fmStat)) state.fmStat = catalog[0].label;
    const label = state.fmStat;
    const values = matches.map(({ r }) => (typeof r.fm[label] === "number" ? r.fm[label] : null));
    const present = values.filter((v) => v != null);
    const avg = present.length ? present.reduce((a, b) => a + b, 0) / present.length : 0;
    $("ppFmTitle").textContent = label;
    $("ppFmSub").textContent = `FotMob · Premier League, match by match · ${present.length} matches · average ${fmtFm(label, avg)}`;
    const roll = rollingAvg(values.map((v) => v ?? avg));
    const showAvg = values.length >= 6;
    $("ppFmLegend").innerHTML = legend([{ cls: "sw-fm", label }, ...(showAvg ? [{ cls: "sw-avg", label: "4-match average" }] : [])]);
    lineChart(chart, {
      n: matches.length,
      series: [{ values, cls: "pp-line-fm", dots: true, area: "pp-area-fm" }, ...(showAvg ? [{ values: roll, cls: "pp-line-avg" }] : [])],
      seasonOf: (i) => matches[i].s,
      xLabel: (i) => matches[i].r.round,
      fmt: (v) => fmtFm(label, v),
      zeroBase: !/rating/i.test(label),
      minSpan: / %$/.test(label) ? 20 : /rating/i.test(label) ? 2 : 1,
      ariaLabel: `${label} per match`,
      tooltip: (i) => {
        const { r, s } = matches[i];
        return `<div class="pp-tt-head">${esc(s.label)} · GW${r.round}</div>
          <div class="pp-tt-sub">vs ${oppText([r])}</div>
          <div class="pp-tt-row"><span>${esc(label)}</span><b>${fmtFm(label, values[i])}</b></div>
          <div class="pp-tt-row"><span>Minutes</span><b>${fmtInt(r.minutes)}</b></div>
          <div class="pp-tt-row"><span>FPL points</span><b>${fmtInt(r.total_points)}</b></div>`;
      },
      onClick: (i) => openMatch(matches[i].s.slug, matches[i].r.fixture),
    });

    // small multiples for every FotMob stat
    const groups = [];
    catalog.forEach((c) => {
      let g = groups.find((x) => x.name === c.group);
      if (!g) { g = { name: c.group, items: [] }; groups.push(g); }
      g.items.push(c.label);
    });
    grid.innerHTML = groups.map((g) => `
      <div class="pp-mult-group">
        <h3 class="pp-mult-title">${esc(g.name)}</h3>
        <div class="pp-mult-grid">${g.items.map((lab) => sparkCard(lab, matches)).join("")}</div>
      </div>`).join("");
    grid.querySelectorAll(".pp-spark").forEach((card) => card.addEventListener("click", () => {
      state.fmStat = card.dataset.label;
      renderFotmob(buildBuckets());
      $("ppFmCard").scrollIntoView({ behavior: "smooth", block: "start" });
    }));
  }

  function sparkCard(label, matches) {
    const vals = matches.map(({ r }) => (typeof r.fm[label] === "number" ? r.fm[label] : null));
    const present = vals.filter((v) => v != null);
    if (!present.length) return "";
    const avg = present.reduce((a, b) => a + b, 0) / present.length;
    const last = [...vals].reverse().find((v) => v != null);
    const W = 240, H = 56, pad = 4;
    let lo = Math.min(...present), hi = Math.max(...present);
    if (!/rating/i.test(label)) lo = Math.min(0, lo);
    if (hi === lo) hi = lo + 1;
    const n = vals.length;
    const x = (i) => (n > 1 ? pad + (i / (n - 1)) * (W - 2 * pad) : W / 2);
    const y = (v) => pad + (1 - (v - lo) / (hi - lo)) * (H - 2 * pad);
    let d = "";
    vals.forEach((v, i) => {
      if (v == null) return;
      const brk = i === 0 || vals[i - 1] == null || matches[i - 1].s.slug !== matches[i].s.slug;
      d += `${brk ? " M" : " L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    const li = vals.lastIndexOf(last);
    const active = label === state.fmStat;
    return `<button class="pp-spark ${active ? "active" : ""}" data-label="${esc(label)}" aria-pressed="${active}">
      <div class="pp-spark-head"><span class="pp-spark-label">${esc(label)}</span><span class="pp-spark-val">${fmtFm(label, avg)}<em>avg</em></span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
        <line x1="${pad}" x2="${W - pad}" y1="${y(avg)}" y2="${y(avg)}" class="pp-spark-avg"/>
        <path d="${d}" class="pp-spark-line" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="pp-spark-foot"><span>Last ${fmtFm(label, last)}</span><span>High ${fmtFm(label, Math.max(...present))}</span></div>
    </button>`;
  }

  // ------------------------------------------------------------------ match log
  function ptsClass(p) {
    if (p >= 10) return "pp-pts pp-pts-haul";
    if (p >= 5) return "pp-pts pp-pts-good";
    if (p >= 3) return "pp-pts pp-pts-ok";
    return "pp-pts pp-pts-low";
  }
  function ratingClass(r) {
    return r == null ? "" : r >= 8 ? "r-high" : r >= 7 ? "r-good" : r >= 6 ? "r-mid" : "r-low";
  }

  function renderLog(buckets) {
    const isGk = state.profile.player.position === "GKP";
    const cols = [["minutes", "Min"], ["goals_scored", "G"], ["assists", "A"], ["clean_sheets", "CS"], ...(isGk ? [["saves", "Saves"]] : []), ["bonus", "Bonus"]];
    const multi = new Set(buckets.map((b) => b.season.slug)).size > 1;
    $("ppLogTable").querySelector("thead").innerHTML =
      `<tr><th></th>${multi ? "<th>Season</th>" : ""}<th>GW</th><th class="pp-l">Opponent</th><th>Result</th><th>Pts</th>${cols.map((c) => `<th>${c[1]}</th>`).join("")}<th>Rating</th></tr>`;

    let rows = buckets.flatMap((b) => b.rows.map((r) => ({ r, s: b.season })));
    if (state.sort === "points") rows.sort((a, b) => num(b.r.total_points) - num(a.r.total_points) || num(b.r.minutes) - num(a.r.minutes));
    else rows.reverse();

    const colspan = 6 + (multi ? 1 : 0) + cols.length;
    const visible = rows.filter((x, i) => i < state.logLimit || state.expanded.has(`${x.s.slug}:${x.r.fixture}`));
    let html = visible.map(({ r, s }) => {
      const key = `${s.slug}:${r.fixture}`;
      const open = state.expanded.has(key);
      const dnp = num(r.minutes) === 0;
      const resCls = r.result === "W" ? "pp-res-w" : r.result === "L" ? "pp-res-l" : "pp-res-d";
      let tr = `<tr class="pp-row ${open ? "open" : ""} ${dnp ? "pp-row-dnp" : ""}" data-key="${key}" tabindex="0">
        <td class="pp-caret">${open ? "▾" : "▸"}</td>
        ${multi ? `<td class="pp-muted">${esc(s.label)}</td>` : ""}
        <td>${r.round}</td>
        <td class="pp-l"><span class="pp-opp">${esc(r.opponent_short || "?")}</span> <span class="pp-ha">${r.was_home ? "H" : "A"}</span> <span class="pp-muted pp-date">${r.kickoff_time ? new Date(r.kickoff_time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: multi ? "2-digit" : undefined }) : ""}</span></td>
        <td>${r.result ? `<span class="pp-res ${resCls}">${r.result}</span> ${esc(r.score || "")}` : "–"}</td>
        <td><span class="${ptsClass(num(r.total_points))}">${num(r.total_points)}</span></td>
        ${cols.map((c) => `<td class="${num(r[c[0]]) === 0 ? "pp-zero" : ""}">${fmtInt(r[c[0]])}</td>`).join("")}
        <td>${typeof r.fm_rating === "number" ? `<span class="pp-rating ${ratingClass(r.fm_rating)}">${r.fm_rating.toFixed(1)}</span>` : `<span class="pp-zero">–</span>`}</td>
      </tr>`;
      if (open) tr += `<tr class="pp-detail-row"><td colspan="${colspan}">${detailHtml(r, s)}</td></tr>`;
      return tr;
    }).join("");
    if (rows.length > visible.length) html += `<tr class="pp-more-row"><td colspan="${colspan}"><button class="pp-chip" id="ppShowAll">Show all ${rows.length} matches</button></td></tr>`;
    $("ppLogTable").querySelector("tbody").innerHTML = html || `<tr><td colspan="${colspan}" class="pp-empty">No matches in this period.</td></tr>`;

    const showAll = $("ppShowAll");
    if (showAll) showAll.addEventListener("click", () => { state.logLimit = Infinity; renderLog(buckets); });
    $("ppLogTable").querySelectorAll("tr.pp-row").forEach((tr) => {
      const toggle = () => {
        const k = tr.dataset.key;
        if (state.expanded.has(k)) state.expanded.delete(k); else state.expanded.add(k);
        renderLog(buckets);
      };
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    });
    // fetch FotMob stats on demand for open rows that weren't pre-collected
    state.expanded.forEach((k) => {
      const [slug, fixture] = k.split(":");
      const season = state.profile.seasons.find((s) => s.slug === slug);
      const r = season && season.gameweeks.find((g) => String(g.fixture) === fixture);
      if (r && !r.fm && num(r.minutes) > 0 && !(k in state.matchCache)) loadMatch(slug, parseInt(fixture, 10));
    });
    document.querySelectorAll("#ppSortSeg button").forEach((b) => b.classList.toggle("active", b.dataset.sort === state.sort));
  }

  function detailHtml(r, s) {
    const key = `${s.slug}:${r.fixture}`;
    const home = r.was_home ? r.team_name : r.opponent_name, away = r.was_home ? r.opponent_name : r.team_name;
    let fmLink = r.fm_match_id ? `https://www.fotmob.com/match/${r.fm_match_id}` : null;
    let body;
    if (num(r.minutes) === 0) {
      body = `<div class="pp-fm-note">Did not play in this match.</div>`;
    } else if (r.fm) {
      body = fmGroupsHtml(r.fm);
    } else {
      const m = state.matchCache[key];
      if (m === undefined || m === null) body = `<div class="pp-fm-loading"><div class="pp-spinner sm"></div> Fetching FotMob match stats…</div>`;
      else if (m.error || !m.stats) body = `<div class="pp-fm-note">${esc(m.error || m.note || "No FotMob stats for this match.")}</div>`;
      else {
        body = fmGroupsHtml(null, m.stats.groups);
      }
      if (m && m.fotmob_url) fmLink = m.fotmob_url;
    }
    return `<div class="pp-detail">
      <div class="pp-detail-head">
        <div><b>${esc(home)} ${r.score ? esc(r.score) : "v"} ${esc(away)}</b>
          <span class="pp-muted"> · ${esc(s.label)} GW${r.round}${r.kickoff_time ? " · " + new Date(r.kickoff_time).toLocaleDateString(undefined, { dateStyle: "medium" }) : ""}</span>
          <span class="${ptsClass(num(r.total_points))} pp-detail-pts">${num(r.total_points)} pts</span></div>
        ${fmLink ? `<a class="pp-fm-link" href="${esc(fmLink)}" target="_blank" rel="noopener">Open on FotMob ↗</a>` : ""}
      </div>
      ${body}
    </div>`;
  }

  /** FotMob stats grouped as in the catalog; either from pre-collected values or an on-demand payload. */
  function fmGroupsHtml(fm, rawGroups) {
    let groups;
    if (fm) {
      const catalog = state.profile.fotmob_catalog || [];
      groups = [];
      catalog.forEach((c) => {
        if (fm[c.label] == null || / %$/.test(c.label)) return;
        let g = groups.find((x) => x.title === c.group);
        if (!g) { g = { title: c.group, stats: [] }; groups.push(g); }
        const pct = fm[`${c.label} %`];
        g.stats.push({ label: c.label, display: fmtFm(c.label, fm[c.label]) + (pct != null ? ` (${Math.round(pct)}%)` : "") });
      });
    } else groups = rawGroups || [];
    if (!groups.length) return `<div class="pp-fm-note">No FotMob stats for this match.</div>`;
    return `<div class="pp-fm-groups">${groups.map((g) => `
      <div class="pp-fm-group"><h5>${esc(g.title)}</h5>
        ${g.stats.map((it) => `<div class="pp-kv"><span>${esc(it.label)}</span><b>${esc(it.display)}</b></div>`).join("")}
      </div>`).join("")}</div>`;
  }

  async function loadMatch(slug, fixture) {
    const key = `${slug}:${fixture}`;
    state.matchCache[key] = null;
    try {
      const res = await fetch(`/api/player/${state.id}/match-stats?season=${encodeURIComponent(slug)}&fixture=${fixture}`);
      const data = await res.json();
      state.matchCache[key] = data.success ? data : { error: data.error || "FotMob stats unavailable." };
    } catch (e) {
      state.matchCache[key] = { error: "Couldn't reach FotMob right now." };
    }
    if (state.expanded.has(key)) {
      const row = document.querySelector(`tr[data-key="${key}"]`);
      const detail = row && row.nextElementSibling;
      const season = state.profile.seasons.find((s) => s.slug === slug);
      const r = season && season.gameweeks.find((g) => g.fixture === fixture);
      if (detail && detail.classList.contains("pp-detail-row") && r) detail.firstElementChild.innerHTML = detailHtml(r, season);
    }
  }

  // ------------------------------------------------------------------ season table
  function renderSeasonTable() {
    const seasons = state.profile.seasons.filter((s) => s.gameweeks.length);
    const head = `<thead><tr><th class="pp-l">Season</th><th>Team</th><th>Points</th><th>Apps</th><th>Mins</th><th>Goals</th><th>Assists</th><th>Clean sheets</th><th>Bonus</th><th>Start price</th><th>End price</th><th>Change</th></tr></thead>`;
    const body = seasons.map((s) => {
      const t = s.totals;
      const ch = t.price_change || 0;
      return `<tr class="pp-season-row" data-slug="${s.slug}" tabindex="0">
        <td class="pp-l"><b>${esc(s.label)}</b>${s.is_current ? ' <span class="pp-live">LIVE</span>' : ""}</td>
        <td>${esc(s.team_short || "")}</td>
        <td><b>${fmtInt(t.total_points)}</b></td>
        <td>${t.appearances}</td><td>${fmtInt(t.minutes)}</td><td>${t.goals_scored}</td><td>${t.assists}</td><td>${t.clean_sheets}</td><td>${t.bonus}</td>
        <td>${fmtPrice(t.start_price)}</td><td>${fmtPrice(t.end_price)}</td>
        <td class="${ch > 0 ? "up" : ch < 0 ? "down" : ""}">${fmtSigned(ch)}</td>
      </tr>`;
    }).join("");
    $("ppSeasonTable").innerHTML = head + `<tbody>${body}</tbody>`;
    $("ppSeasonTable").querySelectorAll(".pp-season-row").forEach((tr) => tr.addEventListener("click", () => {
      const s = state.profile.seasons.find((x) => x.slug === tr.dataset.slug);
      state.timeline = s.is_current ? "current" : `season:${s.slug}`;
      state.expanded.clear();
      state.logLimit = 20;
      renderTimelineBar(); renderPeriod(); renderCharts();
      window.scrollTo({ top: $("ppTimeline").getBoundingClientRect().top + window.scrollY - 90, behavior: "smooth" });
    }));
  }

  // ------------------------------------------------------------------ search
  let allPlayers = null;
  async function ensurePlayers() {
    if (allPlayers) return allPlayers;
    try {
      const res = await fetch("/api/players");
      const data = await res.json();
      allPlayers = (data.players || []).map((p) => ({ id: p.id, web_name: p.web_name, full_name: p.full_name, team_short: p.team_short, position: p.position, cost: p.cost, total_points: p.total_points }));
    } catch (e) { allPlayers = []; }
    return allPlayers;
  }
  const normalize = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

  function initSearch() {
    const input = $("ppSearch"), box = $("ppSearchResults");
    let active = -1, results = [];
    const show = async () => {
      const q = normalize(input.value.trim());
      if (q.length < 2) { box.classList.add("hidden"); return; }
      const list = await ensurePlayers();
      results = list.filter((p) => normalize(p.web_name).includes(q) || normalize(p.full_name).includes(q))
        .sort((a, b) => num(b.total_points) - num(a.total_points)).slice(0, 8);
      active = -1;
      box.innerHTML = results.length ? results.map((p, i) => `<a href="/player/${p.id}" data-i="${i}" role="option"><b>${esc(p.web_name)}</b><span>${esc(p.team_short)} · ${esc(p.position)} · ${fmtPrice(p.cost)}</span></a>`).join("")
        : `<div class="pp-sr-empty">No players found</div>`;
      box.classList.remove("hidden");
    };
    input.addEventListener("input", show);
    input.addEventListener("focus", show);
    input.addEventListener("keydown", (e) => {
      const links = box.querySelectorAll("a");
      if (e.key === "ArrowDown") { active = Math.min(links.length - 1, active + 1); e.preventDefault(); }
      else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); e.preventDefault(); }
      else if (e.key === "Enter" && links.length) { e.preventDefault(); navigateTo(results[Math.max(0, active)].id); return; }
      else if (e.key === "Escape") { box.classList.add("hidden"); return; }
      links.forEach((l, i) => l.classList.toggle("active", i === active));
    });
    box.addEventListener("click", (e) => {
      const a = e.target.closest("a"); if (!a) return;
      e.preventDefault(); navigateTo(results[parseInt(a.dataset.i, 10)].id);
    });
    document.addEventListener("click", (e) => { if (!e.target.closest(".pp-search")) box.classList.add("hidden"); });
  }

  function navigateTo(id) {
    $("ppSearchResults").classList.add("hidden");
    $("ppSearch").value = "";
    history.pushState({ id }, "", `/player/${id}`);
    state.matchCache = {};
    load(id);
    window.scrollTo({ top: 0 });
  }

  // ------------------------------------------------------------------ init
  document.addEventListener("DOMContentLoaded", () => {
    initSearch();
    loadGameweek();
    document.querySelectorAll("#ppSortSeg button").forEach((b) => b.addEventListener("click", () => { state.sort = b.dataset.sort; renderLog(buildBuckets()); }));
    let rt;
    window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(renderCharts, 150); });
    window.addEventListener("popstate", () => { const id = playerIdFromUrl(); if (id) load(id); });
    const id = playerIdFromUrl();
    if (!id) {
      $("ppLoading").classList.add("hidden");
      const err = $("ppError");
      err.innerHTML = `<h2>Pick a player</h2><p>Use the search box above to open any player's profile.</p>`;
      err.classList.remove("hidden");
      $("ppSearch").focus();
      return;
    }
    load(id);
  });
})();
