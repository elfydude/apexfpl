/* Apex FPL — Player Portfolio page */
(() => {
  "use strict";

  // ------------------------------------------------------------------ state
  const state = {
    id: null,
    profile: null,
    timeline: "current",       // current | last | past3 | all | last6 | season:<slug>
    metric: "total_points",
    rolling: true,
    sort: "gw",
    columns: new Set(["core", "attack"]),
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
  const fmtCompact = (v) => {
    const a = Math.abs(num(v));
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 1 : 2) + "M";
    if (a >= 1e3) return (v / 1e3).toFixed(a >= 1e4 ? 0 : 1) + "k";
    return String(Math.round(v));
  };

  // ------------------------------------------------------------------ metric + column definitions
  const sum = (key) => (rows) => rows.reduce((a, r) => a + num(r[key]), 0);
  const METRICS = [
    { key: "total_points", label: "Points", agg: sum("total_points"), fmt: fmtInt },
    { key: "minutes", label: "Minutes", agg: sum("minutes"), fmt: fmtInt },
    { key: "goals_scored", label: "Goals", agg: sum("goals_scored"), fmt: fmtInt },
    { key: "assists", label: "Assists", agg: sum("assists"), fmt: fmtInt },
    { key: "ga", label: "G+A", agg: (r) => sum("goals_scored")(r) + sum("assists")(r), fmt: fmtInt },
    { key: "expected_goals", label: "xG", agg: sum("expected_goals"), fmt: fmt2 },
    { key: "expected_assists", label: "xA", agg: sum("expected_assists"), fmt: fmt2 },
    { key: "expected_goal_involvements", label: "xGI", agg: sum("expected_goal_involvements"), fmt: fmt2 },
    { key: "bps", label: "BPS", agg: sum("bps"), fmt: fmtInt },
    { key: "bonus", label: "Bonus", agg: sum("bonus"), fmt: fmtInt },
    { key: "ict_index", label: "ICT", agg: sum("ict_index"), fmt: fmt1 },
    { key: "clean_sheets", label: "Clean sheets", agg: sum("clean_sheets"), fmt: fmtInt },
    { key: "goals_conceded", label: "Conceded", agg: sum("goals_conceded"), fmt: fmtInt },
    { key: "saves", label: "Saves", agg: sum("saves"), fmt: fmtInt, gkOnly: true },
    { key: "defensive_contribution", label: "Def. contribution", agg: sum("defensive_contribution"), fmt: fmtInt },
    { key: "selected", label: "Ownership", agg: (r) => num(r[0]?.selected), fmt: fmtCompact, noRolling: true },
    { key: "transfers_balance", label: "Net transfers", agg: (r) => num(r[0]?.transfers_balance), fmt: (v) => (v > 0 ? "+" : "") + fmtCompact(v), noRolling: true },
  ];
  const metricByKey = Object.fromEntries(METRICS.map((m) => [m.key, m]));

  const COLUMN_GROUPS = [
    { key: "core", label: "Core", cols: [["minutes", "Min"], ["bonus", "Bonus"], ["bps", "BPS"]] },
    { key: "attack", label: "Attacking", cols: [["goals_scored", "G"], ["assists", "A"], ["penalties_missed", "Pen miss"]] },
    { key: "expected", label: "Expected", cols: [["expected_goals", "xG", fmt2], ["expected_assists", "xA", fmt2], ["expected_goal_involvements", "xGI", fmt2], ["expected_goals_conceded", "xGC", fmt2]] },
    { key: "defence", label: "Defensive", cols: [["clean_sheets", "CS"], ["goals_conceded", "GC"], ["defensive_contribution", "DefCon"], ["tackles", "Tkl"], ["clearances_blocks_interceptions", "CBI"], ["recoveries", "Rec"], ["saves", "Sv"], ["penalties_saved", "Pen sv"]] },
    { key: "discipline", label: "Discipline", cols: [["yellow_cards", "YC"], ["red_cards", "RC"], ["own_goals", "OG"]] },
    { key: "ict", label: "ICT", cols: [["influence", "Inf", fmt1], ["creativity", "Cre", fmt1], ["threat", "Thr", fmt1], ["ict_index", "ICT", fmt1]] },
    { key: "market", label: "Market", cols: [["price", "Price", fmtPrice], ["selected", "Owned", fmtCompact], ["transfers_balance", "Net tr.", (v) => (v > 0 ? "+" : "") + fmtCompact(v)]] },
  ];

  const FPL_BREAKDOWN = [
    ["minutes", "Minutes"], ["goals_scored", "Goals"], ["assists", "Assists"], ["clean_sheets", "Clean sheet"],
    ["goals_conceded", "Goals conceded"], ["saves", "Saves"], ["penalties_saved", "Penalties saved"], ["penalties_missed", "Penalties missed"],
    ["yellow_cards", "Yellow cards"], ["red_cards", "Red cards"], ["own_goals", "Own goals"], ["bonus", "Bonus"], ["bps", "BPS"],
    ["defensive_contribution", "Defensive contribution"], ["tackles", "Tackles"], ["clearances_blocks_interceptions", "CBI"], ["recoveries", "Recoveries"],
    ["expected_goals", "xG", fmt2], ["expected_assists", "xA", fmt2], ["expected_goals_conceded", "xGC", fmt2],
    ["influence", "Influence", fmt1], ["creativity", "Creativity", fmt1], ["threat", "Threat", fmt1], ["ict_index", "ICT index", fmt1],
    ["price", "Price", fmtPrice], ["selected", "Selected by", fmtCompact], ["transfers_balance", "Net transfers", (v) => (v > 0 ? "+" : "") + fmtCompact(v)],
  ];

  // ------------------------------------------------------------------ boot
  function playerIdFromUrl() {
    const m = location.pathname.match(/\/player\/(\d+)/);
    if (m) return parseInt(m[1], 10);
    const q = new URLSearchParams(location.search).get("id");
    return q ? parseInt(q, 10) : null;
  }

  async function load(id) {
    state.id = id;
    state.expanded.clear();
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
      state.columns = new Set(isGk ? ["core", "defence"] : ["core", "attack"]);
      if (!metricByKey[state.metric] || (metricByKey[state.metric].gkOnly && !isGk)) state.metric = "total_points";
      renderAll();
      $("ppLoading").classList.add("hidden");
      $("ppContent").classList.remove("hidden");
    } catch (e) {
      $("ppLoading").classList.add("hidden");
      const err = $("ppError");
      err.innerHTML = `<h2>Couldn't load this player</h2><p>${esc(e.message)}</p><p><a href="/">Back to the dashboard</a> or search for another player above.</p>`;
      err.classList.remove("hidden");
    }
  }

  function renderAll() {
    const p = state.profile.player;
    document.title = `${p.web_name} — Player Profile | Apex FPL`;
    renderHero();
    renderTimelineBar();
    renderPeriod();
    renderSeasonTable();
    const sources = state.profile.seasons.map((s) => s.source);
    $("ppFootnote").textContent =
      "Current-season data: official FPL API" + (sources[0] !== "fpl-live" ? " (cached copy)" : "") +
      ". Previous seasons: FPL gameweek archive (vaastav/Fantasy-Premier-League). Match stats: FotMob.";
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
    if (p.squad_number) tags.push(`<span class="tag">#${esc(p.squad_number)}</span>`);
    if (p.status && p.status !== "a") tags.push(`<span class="tag pp-tag-warn">${p.status === "d" ? "Doubtful" : p.status === "i" ? "Injured" : p.status === "s" ? "Suspended" : "Unavailable"}</span>`);
    $("ppTags").innerHTML = tags.join("");
    const news = $("ppNews");
    if (p.news) { news.textContent = p.news; news.classList.remove("hidden"); } else news.classList.add("hidden");

    const t = cur.totals || {};
    const kpis = [
      { label: "Price", value: fmtPrice(p.cost), delta: p.cost_change_start, deltaFmt: (v) => `${fmtSigned(v)} since GW1` },
      { label: `${cur.label} points`, value: fmtInt(t.total_points ?? p.total_points) },
      { label: "Form", value: fmt1(p.form) },
      { label: "Selected by", value: `${fmt1(p.selected_by_percent)}%` },
      { label: "Points per £m", value: t.points_per_million != null ? fmt1(t.points_per_million) : "–" },
    ];
    $("ppHeroKpis").innerHTML = kpis.map((k) => `
      <div class="pp-kpi">
        <span class="pp-kpi-label">${esc(k.label)}</span>
        <span class="pp-kpi-value">${k.value}</span>
        ${k.delta != null ? `<span class="pp-kpi-delta ${k.delta > 0 ? "up" : k.delta < 0 ? "down" : ""}">${k.delta > 0 ? "▲" : k.delta < 0 ? "▼" : "•"} ${esc(k.deltaFmt(k.delta))}</span>` : ""}
      </div>`).join("");
  }

  // ------------------------------------------------------------------ timeline
  function timelineOptions() {
    const seasons = state.profile.seasons;
    const cur = seasons.find((s) => s.is_current);
    const past = seasons.filter((s) => !s.is_current);
    const opts = [];
    if (cur && cur.gameweeks.length) {
      opts.push({ key: "last6", label: "Last 6 GWs" });
      opts.push({ key: "current", label: `This season` });
    }
    if (past.length) opts.push({ key: "last", label: "Last season" });
    if (past.length > 1) opts.push({ key: "past3", label: `Past ${past.length} seasons` });
    if (cur && cur.gameweeks.length && past.length) opts.push({ key: "all", label: "All" });
    past.forEach((s) => opts.push({ key: `season:${s.slug}`, label: s.label, small: true }));
    return opts;
  }

  function selectedSeasons() {
    const seasons = state.profile.seasons; // current first, then most-recent past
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
    return [...list].sort((a, b) => a.slug.localeCompare(b.slug)); // chronological
  }

  /** Per-gameweek buckets (DGWs merged), chronological across selected seasons. */
  function buildBuckets() {
    const buckets = [];
    for (const s of selectedSeasons()) {
      const byRound = new Map();
      for (const r of s.gameweeks) {
        if (!byRound.has(r.round)) byRound.set(r.round, []);
        byRound.get(r.round).push(r);
      }
      [...byRound.keys()].sort((a, b) => a - b).forEach((round) => {
        buckets.push({ season: s, round, rows: byRound.get(round) });
      });
    }
    if (state.timeline === "last6") return buckets.slice(-6);
    return buckets;
  }

  function renderTimelineBar() {
    const opts = timelineOptions();
    $("ppTimeline").innerHTML = opts.map((o) =>
      `<button role="tab" data-tl="${o.key}" class="${o.key === state.timeline ? "active" : ""} ${o.small ? "pp-seg-season" : ""}" aria-selected="${o.key === state.timeline}">${esc(o.label)}</button>`
    ).join("");
    $("ppTimeline").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      state.timeline = b.dataset.tl;
      state.expanded.clear();
      state.logLimit = 20;
      renderTimelineBar();
      renderPeriod();
    }));
    const seasons = selectedSeasons();
    $("ppTimelineMeta").textContent = seasons.length
      ? seasons.map((s) => `${s.label}${s.team_short ? " · " + s.team_short : ""}`).join("  →  ")
      : "";
  }

  // ------------------------------------------------------------------ period summary
  function periodTotals(buckets) {
    const rows = buckets.flatMap((b) => b.rows);
    const t = {};
    ["total_points", "minutes", "goals_scored", "assists", "clean_sheets", "bonus", "expected_goal_involvements", "saves", "defensive_contribution"].forEach((k) => (t[k] = sum(k)(rows)));
    t.apps = rows.filter((r) => num(r.minutes) > 0).length;
    const played = buckets.filter((b) => b.rows.some((r) => num(r.minutes) > 0));
    t.returns = played.filter((b) => sum("total_points")(b.rows) >= 5).length;
    t.returnRate = played.length ? Math.round((t.returns / played.length) * 100) : 0;
    t.blanks = played.filter((b) => sum("total_points")(b.rows) <= 2).length;
    t.per90 = t.minutes ? (t.total_points / t.minutes) * 90 : 0;
    let best = null;
    buckets.forEach((b) => { const pts = sum("total_points")(b.rows); if (!best || pts > best.pts) best = { pts, b }; });
    t.best = best;
    const prices = buckets.map((b) => b.rows[0].price).filter((v) => v);
    t.priceStart = prices[0]; t.priceEnd = prices[prices.length - 1];
    t.priceMin = prices.length ? Math.min(...prices) : null; t.priceMax = prices.length ? Math.max(...prices) : null;
    const avgPrice = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : 0;
    t.ppm = avgPrice ? t.total_points / avgPrice : 0;
    return t;
  }

  function renderPeriod() {
    const buckets = buildBuckets();
    const t = periodTotals(buckets);
    const isGk = state.profile.player.position === "GKP";
    const isDef = state.profile.player.position === "DEF";
    const tiles = [
      ["Points", fmtInt(t.total_points), `${buckets.length} GWs`],
      ["Appearances", fmtInt(t.apps), `${fmtInt(t.minutes)} mins`],
      isGk ? ["Saves", fmtInt(t.saves), `${fmtInt(t.clean_sheets)} clean sheets`] : ["Goals", fmtInt(t.goals_scored), `${fmtInt(t.assists)} assists`],
      isGk || isDef ? ["Clean sheets", fmtInt(t.clean_sheets), `${fmtInt(t.defensive_contribution)} def. contribution`] : ["xGI", fmt2(t.expected_goal_involvements), `${fmtInt(t.goals_scored + t.assists)} actual G+A`],
      ["Bonus", fmtInt(t.bonus), ""],
      ["Points / 90", fmt2(t.per90), ""],
      ["Return rate", `${t.returnRate}%`, `${t.returns} returns (5+ pts) · ${t.blanks} blanks`],
      ["Best gameweek", t.best ? `${t.best.pts} pts` : "–", t.best ? `${t.best.b.season.label} GW${t.best.b.round} vs ${t.best.b.rows.map((r) => r.opponent_short).join(", ")}` : ""],
      ["Price change", t.priceStart != null ? fmtSigned(t.priceEnd - t.priceStart) : "–", t.priceStart != null ? `${fmtPrice(t.priceStart)} → ${fmtPrice(t.priceEnd)}` : ""],
      ["Points per £m", fmt1(t.ppm), "on average price"],
    ];
    $("ppSummary").innerHTML = tiles.map(([l, v, s]) => `
      <div class="pp-stat-tile"><span class="pp-stat-label">${esc(l)}</span><span class="pp-stat-value">${v}</span><span class="pp-stat-sub">${esc(s)}</span></div>`).join("");

    renderMetricChips();
    renderMetricChart(buckets);
    renderPriceChart(buckets, t);
    renderColumnChips();
    renderLog(buckets);
  }

  // ------------------------------------------------------------------ metric chart
  function renderMetricChips() {
    const isGk = state.profile.player.position === "GKP";
    const chips = METRICS.filter((m) => !m.gkOnly || isGk);
    $("ppMetricChips").innerHTML = chips.map((m) =>
      `<button class="pp-chip ${m.key === state.metric ? "active" : ""}" data-metric="${m.key}" aria-pressed="${m.key === state.metric}">${esc(m.label)}</button>`).join("");
    $("ppMetricChips").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      state.metric = b.dataset.metric;
      renderMetricChips();
      renderMetricChart(buildBuckets());
    }));
  }

  function niceMax(v) {
    if (v <= 0) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / exp;
    const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
    return nf * exp;
  }

  function chartFrame(container, height) {
    const width = Math.max(320, container.clientWidth || 800);
    return { width, height, m: { top: 16, right: 16, bottom: 34, left: 48 } };
  }

  function seasonDividers(buckets, x, plotTop, plotBottom) {
    let out = "";
    buckets.forEach((b, i) => {
      if (i > 0 && buckets[i - 1].season.slug !== b.season.slug) {
        const xx = (x(i - 1) + x(i)) / 2;
        out += `<line x1="${xx}" x2="${xx}" y1="${plotTop}" y2="${plotBottom}" class="pp-divider"/>`;
      }
    });
    // season labels at start of each run
    const multi = new Set(buckets.map((b) => b.season.slug)).size > 1;
    if (multi) {
      buckets.forEach((b, i) => {
        if (i === 0 || buckets[i - 1].season.slug !== b.season.slug) {
          out += `<text x="${x(i) - 2}" y="${plotTop + 11}" class="pp-season-label">${esc(b.season.label)}</text>`;
        }
      });
    }
    return out;
  }

  function xTickLabels(buckets, x, y0) {
    const n = buckets.length;
    const every = n <= 12 ? 1 : n <= 40 ? 2 : n <= 80 ? 5 : 10;
    return buckets.map((b, i) => (i % every === 0 || b.round === 1)
      ? `<text x="${x(i)}" y="${y0 + 16}" class="pp-axis-label" text-anchor="middle">${b.round}</text>` : "").join("");
  }

  function renderMetricChart(buckets) {
    const el = $("ppMetricChart");
    const metric = metricByKey[state.metric];
    $("ppMetricTitle").textContent = `${metric.label} by gameweek`;
    const values = buckets.map((b) => metric.agg(b.rows));
    const total = values.reduce((a, b) => a + b, 0);
    $("ppMetricSub").textContent = buckets.length
      ? (metric.noRolling ? `Latest: ${metric.fmt(values[values.length - 1])}` : `Total ${metric.fmt(total)} · average ${metric.fmt(total / Math.max(1, buckets.length))} per GW`)
      : "";
    if (!buckets.length) { el.innerHTML = `<div class="pp-empty">No gameweeks in this period.</div>`; return; }

    const { width, height, m } = chartFrame(el, 280);
    const pw = width - m.left - m.right, ph = height - m.top - m.bottom;
    const minV = Math.min(0, ...values);
    const maxV = niceMax(Math.max(...values, metric.key === "total_points" ? 10 : 1));
    const lo = minV < 0 ? -niceMax(-minV) : 0;
    const y = (v) => m.top + ph - ((v - lo) / (maxV - lo)) * ph;
    const step = pw / buckets.length;
    const x = (i) => m.left + step * i + step / 2;
    const bw = Math.max(2, Math.min(28, step - 2));

    let svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(metric.label)} per gameweek">`;
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const v = lo + ((maxV - lo) * i) / ticks;
      svg += `<line x1="${m.left}" x2="${width - m.right}" y1="${y(v)}" y2="${y(v)}" class="pp-grid"/>`;
      svg += `<text x="${m.left - 8}" y="${y(v) + 4}" class="pp-axis-label" text-anchor="end">${metric.fmt(v)}</text>`;
    }
    svg += seasonDividers(buckets, x, m.top, m.top + ph);
    const y0 = y(0);
    values.forEach((v, i) => {
      const top = Math.min(y(v), y0), h = Math.max(v === 0 ? 0 : 1.5, Math.abs(y(v) - y0));
      const played = buckets[i].rows.some((r) => num(r.minutes) > 0);
      const cls = !played ? "pp-bar pp-bar-dnp" : v < 0 ? "pp-bar pp-bar-neg" : "pp-bar";
      const r = Math.min(4, bw / 2, h);
      // rounded data-end, square baseline
      if (v >= 0) svg += `<path class="${cls}" data-i="${i}" d="M${x(i) - bw / 2},${y0} V${top + r} Q${x(i) - bw / 2},${top} ${x(i) - bw / 2 + r},${top} H${x(i) + bw / 2 - r} Q${x(i) + bw / 2},${top} ${x(i) + bw / 2},${top + r} V${y0} Z"/>`;
      else svg += `<rect class="${cls}" data-i="${i}" x="${x(i) - bw / 2}" y="${top}" width="${bw}" height="${h}"/>`;
      if (!played && v === 0 && metric.key === "total_points") svg += `<circle cx="${x(i)}" cy="${y0 - 3}" r="1.5" class="pp-dnp-dot"/>`;
    });
    if (state.rolling && !metric.noRolling && values.length >= 4) {
      const pts = values.map((_, i) => {
        const win = values.slice(Math.max(0, i - 3), i + 1);
        return [x(i), y(win.reduce((a, b) => a + b, 0) / win.length)];
      }).slice(3);
      svg += `<path class="pp-rolling" d="M${pts.map((p) => p.join(",")).join(" L")}"/>`;
    }
    svg += `<line x1="${m.left}" x2="${width - m.right}" y1="${y0}" y2="${y0}" class="pp-axis"/>`;
    svg += xTickLabels(buckets, x, m.top + ph);
    svg += `<text x="${width - m.right}" y="${height - 2}" class="pp-axis-label" text-anchor="end">Gameweek</text>`;
    svg += `<line class="pp-hover-line hidden" y1="${m.top}" y2="${m.top + ph}"/>`;
    svg += `<rect class="pp-hit" x="${m.left}" y="${m.top}" width="${pw}" height="${ph}"/>`;
    svg += `</svg>`;
    el.innerHTML = svg;

    bindHover(el, buckets, x, step, m, (i) => {
      const b = buckets[i];
      const opp = b.rows.map((r) => `${esc(r.opponent_short || "?")} (${r.was_home ? "H" : "A"})${r.score ? " " + esc(r.score) : ""}`).join(", ");
      const extra = metric.key !== "total_points" ? `<div class="pp-tt-row"><span>Points</span><b>${fmtInt(sum("total_points")(b.rows))}</b></div>` : "";
      return `<div class="pp-tt-head">${esc(b.season.label)} · GW${b.round}</div>
        <div class="pp-tt-sub">vs ${opp}</div>
        <div class="pp-tt-row"><span>${esc(metric.label)}</span><b>${metric.fmt(values[i])}</b></div>${extra}
        <div class="pp-tt-row"><span>Minutes</span><b>${fmtInt(sum("minutes")(b.rows))}</b></div>
        <div class="pp-tt-hint">Click to open match</div>`;
    }, (i) => {
      const b = buckets[i];
      const key = `${b.season.slug}:${b.rows[0].fixture}`;
      state.expanded.add(key);
      renderLog(buckets);
      const row = document.querySelector(`tr[data-key="${key}"]`);
      if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  function bindHover(el, buckets, x, step, m, html, onClick) {
    const svg = el.querySelector("svg");
    const hit = svg.querySelector(".pp-hit");
    const line = svg.querySelector(".pp-hover-line");
    const tt = $("ppTooltip");
    const idxAt = (ev) => {
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / svg.viewBox.baseVal.width || 1;
      const px = (ev.clientX - rect.left) / scale;
      return Math.max(0, Math.min(buckets.length - 1, Math.floor((px - m.left) / step)));
    };
    const move = (ev) => {
      const i = idxAt(ev);
      line.setAttribute("x1", x(i)); line.setAttribute("x2", x(i));
      line.classList.remove("hidden");
      svg.querySelectorAll(".pp-bar.hover").forEach((n) => n.classList.remove("hover"));
      const bar = svg.querySelector(`.pp-bar[data-i="${i}"]`);
      if (bar) bar.classList.add("hover");
      svg.querySelectorAll(".pp-dot.hover").forEach((n) => n.classList.remove("hover"));
      const dot = svg.querySelector(`.pp-dot[data-i="${i}"]`);
      if (dot) dot.classList.add("hover");
      tt.innerHTML = html(i);
      tt.classList.remove("hidden");
      const tw = tt.offsetWidth, th = tt.offsetHeight;
      let left = ev.clientX + 14, top = ev.clientY - th - 12;
      if (left + tw > window.innerWidth - 8) left = ev.clientX - tw - 14;
      if (top < 8) top = ev.clientY + 16;
      tt.style.left = `${left}px`; tt.style.top = `${top}px`;
    };
    const leave = () => {
      tt.classList.add("hidden");
      line.classList.add("hidden");
      svg.querySelectorAll(".hover").forEach((n) => n.classList.remove("hover"));
    };
    hit.addEventListener("mousemove", move);
    hit.addEventListener("mouseleave", leave);
    if (onClick) hit.addEventListener("click", (ev) => { leave(); onClick(idxAt(ev)); });
  }

  // ------------------------------------------------------------------ price chart
  function renderPriceChart(buckets, t) {
    const el = $("ppPriceChart");
    const series = buckets.map((b) => b.rows[0].price || null);
    if (!buckets.length || series.every((v) => !v)) {
      el.innerHTML = `<div class="pp-empty">No price data for this period.</div>`;
      $("ppPriceStats").innerHTML = ""; $("ppPriceSub").textContent = ""; return;
    }
    const change = t.priceEnd - t.priceStart;
    $("ppPriceSub").textContent = `${fmtPrice(t.priceStart)} → ${fmtPrice(t.priceEnd)} over ${buckets.length} gameweeks`;
    $("ppPriceStats").innerHTML = `
      <span><em>Start</em>${fmtPrice(t.priceStart)}</span>
      <span><em>Now</em>${fmtPrice(t.priceEnd)}</span>
      <span><em>High</em>${fmtPrice(t.priceMax)}</span>
      <span><em>Low</em>${fmtPrice(t.priceMin)}</span>
      <span class="${change > 0 ? "up" : change < 0 ? "down" : ""}"><em>Change</em>${fmtSigned(change)}</span>`;

    const { width, height, m } = chartFrame(el, 220);
    const pw = width - m.left - m.right, ph = height - m.top - m.bottom;
    const valid = series.filter((v) => v);
    let lo = Math.floor((Math.min(...valid) - 0.2) * 2) / 2, hi = Math.ceil((Math.max(...valid) + 0.2) * 2) / 2;
    if (hi - lo < 1) { hi = lo + 1; }
    const y = (v) => m.top + ph - ((v - lo) / (hi - lo)) * ph;
    const step = pw / buckets.length;
    const x = (i) => m.left + step * i + step / 2;

    let svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price per gameweek">`;
    const tickStep = (hi - lo) <= 2 ? 0.5 : (hi - lo) <= 5 ? 1 : 2;
    for (let v = lo; v <= hi + 1e-9; v += tickStep) {
      svg += `<line x1="${m.left}" x2="${width - m.right}" y1="${y(v)}" y2="${y(v)}" class="pp-grid"/>`;
      svg += `<text x="${m.left - 8}" y="${y(v) + 4}" class="pp-axis-label" text-anchor="end">£${v.toFixed(1)}</text>`;
    }
    svg += seasonDividers(buckets, x, m.top, m.top + ph);
    // step line, broken at season boundaries
    let d = "", area = "";
    let segStart = null;
    series.forEach((v, i) => {
      if (!v) return;
      const newSeg = i === 0 || buckets[i - 1].season.slug !== buckets[i].season.slug || !series[i - 1];
      if (newSeg) {
        if (segStart != null) area += ` L${x(i - 1) + step / 2},${y(lo)} L${segStart},${y(lo)} Z`;
        d += ` M${x(i) - step / 2},${y(v)} H${x(i) + step / 2}`;
        area += ` M${x(i) - step / 2},${y(lo)} L${x(i) - step / 2},${y(v)} H${x(i) + step / 2}`;
        segStart = x(i) - step / 2;
      } else {
        d += ` V${y(v)} H${x(i) + step / 2}`;
        area += ` V${y(v)} H${x(i) + step / 2}`;
      }
    });
    const lastI = series.length - 1;
    if (segStart != null) area += ` L${x(lastI) + step / 2},${y(lo)} L${segStart},${y(lo)} Z`;
    svg += `<path class="pp-price-area" d="${area}"/>`;
    svg += `<path class="pp-price-line" d="${d}"/>`;
    // change markers
    series.forEach((v, i) => {
      if (!v || i === 0 || !series[i - 1] || buckets[i - 1].season.slug !== buckets[i].season.slug) return;
      if (v !== series[i - 1]) svg += `<circle class="pp-price-change ${v > series[i - 1] ? "up" : "down"}" cx="${x(i) - step / 2}" cy="${y(v)}" r="3"/>`;
    });
    series.forEach((v, i) => { if (v) svg += `<circle class="pp-dot" data-i="${i}" cx="${x(i)}" cy="${y(v)}" r="4"/>`; });
    // end label
    svg += `<text x="${Math.min(x(lastI), width - m.right - 4)}" y="${y(series[lastI] || t.priceEnd) - 10}" class="pp-end-label" text-anchor="end">${fmtPrice(series[lastI] || t.priceEnd)}</text>`;
    svg += xTickLabels(buckets, x, m.top + ph);
    svg += `<line class="pp-hover-line hidden" y1="${m.top}" y2="${m.top + ph}"/>`;
    svg += `<rect class="pp-hit" x="${m.left}" y="${m.top}" width="${pw}" height="${ph}"/>`;
    svg += `</svg>`;
    el.innerHTML = svg;

    bindHover(el, buckets, x, step, m, (i) => {
      const b = buckets[i];
      const prev = i > 0 && buckets[i - 1].season.slug === b.season.slug ? series[i - 1] : null;
      const delta = prev && series[i] ? series[i] - prev : 0;
      const r0 = b.rows[0];
      return `<div class="pp-tt-head">${esc(b.season.label)} · GW${b.round}</div>
        <div class="pp-tt-row"><span>Price</span><b>${fmtPrice(series[i])}</b></div>
        ${delta ? `<div class="pp-tt-row"><span>Change</span><b class="${delta > 0 ? "up" : "down"}">${fmtSigned(delta)}</b></div>` : ""}
        <div class="pp-tt-row"><span>Selected by</span><b>${fmtCompact(r0.selected)}</b></div>
        <div class="pp-tt-row"><span>Net transfers</span><b>${(r0.transfers_balance > 0 ? "+" : "") + fmtCompact(r0.transfers_balance)}</b></div>`;
    });
  }

  // ------------------------------------------------------------------ gameweek log
  function renderColumnChips() {
    $("ppColumnChips").innerHTML = `<span class="pp-chips-label">Columns</span>` + COLUMN_GROUPS.map((g) =>
      `<button class="pp-chip ${state.columns.has(g.key) ? "active" : ""}" data-col="${g.key}" aria-pressed="${state.columns.has(g.key)}">${esc(g.label)}</button>`).join("");
    $("ppColumnChips").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.col;
      if (state.columns.has(k)) state.columns.delete(k); else state.columns.add(k);
      renderColumnChips();
      renderLog(buildBuckets());
    }));
  }

  function ptsClass(p) {
    if (p >= 10) return "pp-pts pp-pts-haul";
    if (p >= 5) return "pp-pts pp-pts-good";
    if (p >= 3) return "pp-pts pp-pts-ok";
    return "pp-pts pp-pts-low";
  }

  function renderLog(buckets) {
    const cols = COLUMN_GROUPS.filter((g) => state.columns.has(g.key)).flatMap((g) => g.cols);
    const multi = new Set(buckets.map((b) => b.season.slug)).size > 1;
    const head = `<tr><th></th>${multi ? "<th>Season</th>" : ""}<th>GW</th><th class="pp-l">Opponent</th><th>Result</th><th>Pts</th>${cols.map((c) => `<th>${esc(c[1])}</th>`).join("")}</tr>`;
    $("ppLogTable").querySelector("thead").innerHTML = head;

    let rows = buckets.flatMap((b) => b.rows.map((r) => ({ r, s: b.season })));
    if (state.sort === "points") rows.sort((a, b) => num(b.r.total_points) - num(a.r.total_points) || num(b.r.bps) - num(a.r.bps));
    else rows.reverse(); // most recent first

    const colspan = 5 + (multi ? 1 : 0) + cols.length;
    const totalRows = rows.length;
    const visible = rows.filter((x, i) => i < state.logLimit || state.expanded.has(`${x.s.slug}:${x.r.fixture}`));
    const html = visible.map(({ r, s }) => {
      const key = `${s.slug}:${r.fixture}`;
      const open = state.expanded.has(key);
      const dnp = num(r.minutes) === 0;
      const resCls = r.result === "W" ? "pp-res-w" : r.result === "L" ? "pp-res-l" : "pp-res-d";
      let tr = `<tr class="pp-row ${open ? "open" : ""} ${dnp ? "pp-row-dnp" : ""}" data-key="${key}" data-slug="${s.slug}" data-fixture="${r.fixture}" tabindex="0">
        <td class="pp-caret">${open ? "▾" : "▸"}</td>
        ${multi ? `<td class="pp-muted">${esc(s.label)}</td>` : ""}
        <td>${r.round}</td>
        <td class="pp-l"><span class="pp-opp">${esc(r.opponent_short || "?")}</span> <span class="pp-ha">${r.was_home ? "H" : "A"}</span> <span class="pp-muted pp-date">${r.kickoff_time ? new Date(r.kickoff_time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: multi ? "2-digit" : undefined }) : ""}</span></td>
        <td>${r.result ? `<span class="pp-res ${resCls}">${r.result}</span> ${esc(r.score || "")}` : "–"}</td>
        <td><span class="${ptsClass(num(r.total_points))}">${num(r.total_points)}</span></td>
        ${cols.map((c) => { const v = r[c[0]]; const f = c[2] || fmtInt; return `<td class="${num(v) === 0 ? "pp-zero" : ""}">${f(v)}</td>`; }).join("")}
      </tr>`;
      if (open) tr += `<tr class="pp-detail-row"><td colspan="${colspan}">${detailHtml(r, s)}</td></tr>`;
      return tr;
    }).join("");
    const more = totalRows > visible.length
      ? `<tr class="pp-more-row"><td colspan="${colspan}"><button class="pp-chip" id="ppShowAll">Show all ${totalRows} matches</button></td></tr>` : "";
    $("ppLogTable").querySelector("tbody").innerHTML = (html + more) || `<tr><td colspan="${colspan}" class="pp-empty">No matches in this period.</td></tr>`;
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
    // lazy-load FotMob stats for open rows
    state.expanded.forEach((k) => {
      const [slug, fixture] = k.split(":");
      if (!state.matchCache[k]) loadMatch(slug, parseInt(fixture, 10), buckets);
    });

    document.querySelectorAll("#ppSortSeg button").forEach((b) => b.classList.toggle("active", b.dataset.sort === state.sort));
  }

  function detailHtml(r, s) {
    const key = `${s.slug}:${r.fixture}`;
    const fplItems = FPL_BREAKDOWN.filter(([k]) => num(r[k]) !== 0 || ["minutes", "price"].includes(k)).map(([k, label, f]) =>
      `<div class="pp-kv"><span>${esc(label)}</span><b>${(f || fmtInt)(r[k])}</b></div>`).join("");
    const m = state.matchCache[key];
    let fm;
    if (!m) fm = `<div class="pp-fm-loading"><div class="pp-spinner sm"></div> Fetching FotMob match stats…</div>`;
    else if (m.error) fm = `<div class="pp-fm-note">${esc(m.error)}</div>`;
    else fm = fotmobHtml(m);
    const home = r.was_home ? r.team_name : r.opponent_name, away = r.was_home ? r.opponent_name : r.team_name;
    return `<div class="pp-detail">
      <div class="pp-detail-head">
        <div><b>${esc(home)} ${r.score ? esc(r.score) : "v"} ${esc(away)}</b>
          <span class="pp-muted"> · ${esc(s.label)} GW${r.round}${r.kickoff_time ? " · " + new Date(r.kickoff_time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : ""}</span></div>
        ${m && m.fotmob_url ? `<a class="pp-fm-link" href="${esc(m.fotmob_url)}" target="_blank" rel="noopener">Open on FotMob ↗</a>` : ""}
      </div>
      <div class="pp-detail-grid">
        <div class="pp-detail-col">
          <h4>FPL breakdown <span class="${ptsClass(num(r.total_points))}">${num(r.total_points)} pts</span></h4>
          <div class="pp-kv-grid">${fplItems}</div>
        </div>
        <div class="pp-detail-col pp-detail-fm">${fm}</div>
      </div>
    </div>`;
  }

  function fotmobHtml(m) {
    if (!m.stats) return `<h4>FotMob match stats</h4><div class="pp-fm-note">${esc(m.note || "No FotMob stats for this match.")}</div>`;
    const st = m.stats;
    const rating = st.rating != null ? parseFloat(st.rating) : null;
    const rCls = rating == null ? "" : rating >= 8 ? "r-high" : rating >= 7 ? "r-good" : rating >= 6 ? "r-mid" : "r-low";
    const groups = (st.groups || []).map((g) => `
      <div class="pp-fm-group">
        <h5>${esc(g.title)}</h5>
        ${g.stats.map((it) => `<div class="pp-kv"><span>${esc(it.label)}</span><b>${esc(it.display)}</b></div>`).join("")}
      </div>`).join("");
    const shots = (st.shots || []).length
      ? `<div class="pp-fm-shots">${st.shots.map((s) => `<span class="pp-shot ${s.eventType === "Goal" ? "goal" : s.isOnTarget ? "ontarget" : ""}">${esc(s.min)}' ${esc(s.eventType === "Goal" ? "Goal" : s.isOnTarget ? "On target" : "Off target")} · xG ${s.xg != null ? fmt2(s.xg) : "–"}</span>`).join("")}</div>` : "";
    return `<h4>FotMob match stats ${rating != null ? `<span class="pp-rating ${rCls}">${rating.toFixed(1)}</span>` : ""}</h4>
      ${shots}
      <div class="pp-fm-groups">${groups}</div>`;
  }

  async function loadMatch(slug, fixture, buckets) {
    const key = `${slug}:${fixture}`;
    state.matchCache[key] = null;
    try {
      const res = await fetch(`/api/player/${state.id}/match-stats?season=${encodeURIComponent(slug)}&fixture=${fixture}`);
      const data = await res.json();
      state.matchCache[key] = data.success ? data : { error: data.error || "FotMob stats unavailable." };
    } catch (e) {
      state.matchCache[key] = { error: "Couldn't reach the server for FotMob stats." };
    }
    if (state.expanded.has(key)) {
      // re-render only the detail row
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
    const maxPts = Math.max(1, ...seasons.map((s) => s.totals.total_points || 0));
    const head = `<thead><tr><th class="pp-l">Season</th><th>Team</th><th class="pp-l">Points</th><th>Apps</th><th>Mins</th><th>G</th><th>A</th><th>CS</th><th>Bonus</th><th>xG</th><th>xA</th><th>Pts/90</th><th>Returns</th><th>Start £</th><th>End £</th><th>Δ £</th><th>Pts/£m</th></tr></thead>`;
    const body = seasons.map((s) => {
      const t = s.totals;
      const ch = t.price_change || 0;
      return `<tr class="pp-season-row" data-slug="${s.slug}" tabindex="0">
        <td class="pp-l"><b>${esc(s.label)}</b>${s.is_current ? ' <span class="pp-live">LIVE</span>' : ""}</td>
        <td>${esc(s.team_short || "")}</td>
        <td class="pp-l"><div class="pp-inline-bar"><span style="width:${(t.total_points / maxPts) * 100}%"></span><b>${fmtInt(t.total_points)}</b></div></td>
        <td>${t.appearances}</td><td>${fmtInt(t.minutes)}</td><td>${t.goals_scored}</td><td>${t.assists}</td><td>${t.clean_sheets}</td><td>${t.bonus}</td>
        <td>${fmt2(t.expected_goals)}</td><td>${fmt2(t.expected_assists)}</td><td>${fmt2(t.points_per_90)}</td><td>${t.return_rate}%</td>
        <td>${fmtPrice(t.start_price)}</td><td>${fmtPrice(t.end_price)}</td>
        <td class="${ch > 0 ? "up" : ch < 0 ? "down" : ""}">${fmtSigned(ch)}</td><td>${t.points_per_million != null ? fmt1(t.points_per_million) : "–"}</td>
      </tr>`;
    }).join("");
    $("ppSeasonTable").innerHTML = head + `<tbody>${body}</tbody>`;
    $("ppSeasonTable").querySelectorAll(".pp-season-row").forEach((tr) => tr.addEventListener("click", () => {
      const s = state.profile.seasons.find((x) => x.slug === tr.dataset.slug);
      state.timeline = s.is_current ? "current" : `season:${s.slug}`;
      state.expanded.clear();
      state.logLimit = 20;
      renderTimelineBar(); renderPeriod();
      window.scrollTo({ top: $("ppTimeline").getBoundingClientRect().top + window.scrollY - 80, behavior: "smooth" });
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
    $("ppRollingToggle").addEventListener("change", (e) => { state.rolling = e.target.checked; renderMetricChart(buildBuckets()); });
    document.querySelectorAll("#ppSortSeg button").forEach((b) => b.addEventListener("click", () => { state.sort = b.dataset.sort; renderLog(buildBuckets()); }));
    let rt;
    window.addEventListener("resize", () => {
      clearTimeout(rt);
      rt = setTimeout(() => { if (state.profile) { const b = buildBuckets(); renderMetricChart(b); renderPriceChart(b, periodTotals(b)); } }, 150);
    });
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
