// Data health and the weekly scorecard: the overview card, the scorecard page
// (#/scorecard), the data health page (#/health) with its checks, owners,
// targets and burn-down, and the backup check.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;
  var SVG = "http://www.w3.org/2000/svg";

  // The same quiet tints the governance screens use.
  var GOOD = "#4E6B51";
  var BAD = "#9A4A3E";
  var AMBER = "#8A6D35";
  var QUIET = "#6E6A64";
  var LINE = "#D8D3CB";
  var TINT = { good: "#EEF2EC", bad: "#F6EAE6", amber: "#F6F0E2", quiet: "#F1EFEB" };
  var STATUSES = [["in-use", "In use"], ["parallel-run", "Parallel run"], ["retired", "Retired"]];
  var TARGET_LABEL = { met: "Met", late: "Past target date", due: "Due within 2 weeks", "on-track": "On track", "no-date": "No date set" };
  var TARGET_TONE = { met: "good", late: "bad", due: "amber", "on-track": "quiet", "no-date": "amber" };

  // ------------------------------------------------------------------------
  // Small pieces
  // ------------------------------------------------------------------------

  function svg(tag, attrs) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) el.appendChild(arguments[i]);
    return el;
  }

  function scoreTone(score) {
    if (score === null || score === undefined) return "quiet";
    if (score >= 85) return "good";
    if (score >= 65) return "amber";
    return "bad";
  }
  function toneColour(tone) {
    return { good: GOOD, bad: BAD, amber: AMBER, quiet: QUIET }[tone] || QUIET;
  }

  function tag(text, tone) {
    var el = h("span", { class: "pill", text: text });
    el.style.background = TINT[tone] || TINT.quiet;
    el.style.color = toneColour(tone);
    return el;
  }

  // A trend line with no axes: a glance, not a chart to read values from.
  // Gaps in the weeks (null) break the line rather than drop to zero.
  function sparkline(values, opts) {
    opts = opts || {};
    var w = opts.width || 120;
    var hgt = opts.height || 32;
    var pad = 3;
    var nums = values.filter(function (v) { return typeof v === "number"; });
    var box = svg("svg", { width: w, height: hgt, viewBox: "0 0 " + w + " " + hgt, role: "img", "aria-label": opts.label || "Trend" });
    box.style.display = "block";
    box.style.overflow = "visible";
    if (nums.length < 2) {
      box.appendChild(svg("line", { x1: pad, x2: w - pad, y1: hgt / 2, y2: hgt / 2, stroke: LINE, "stroke-width": 1, "stroke-dasharray": "2 3" }));
      return box;
    }
    var lo = opts.min !== undefined ? opts.min : Math.min.apply(null, nums);
    var hi = opts.max !== undefined ? opts.max : Math.max.apply(null, nums);
    if (hi === lo) { hi += 1; lo -= 1; }
    var step = (w - pad * 2) / Math.max(1, values.length - 1);
    var y = function (v) { return hgt - pad - ((v - lo) / (hi - lo)) * (hgt - pad * 2); };
    var colour = opts.colour || QUIET;
    var d = "";
    var last = null;
    values.forEach(function (v, i) {
      if (typeof v !== "number") { last = null; return; }
      var x = pad + i * step;
      d += (last === null ? "M" : "L") + x.toFixed(1) + " " + y(v).toFixed(1) + " ";
      last = [x, y(v)];
    });
    // A soft fill under the line, then the line, then the latest point.
    if (opts.fill !== false) {
      var firstI = values.findIndex(function (v) { return typeof v === "number"; });
      var area = d + "L" + last[0].toFixed(1) + " " + (hgt - pad) + " L" + (pad + firstI * step).toFixed(1) + " " + (hgt - pad) + " Z";
      box.appendChild(svg("path", { d: area, fill: colour, opacity: "0.08", stroke: "none" }));
    }
    box.appendChild(svg("path", { d: d, fill: "none", stroke: colour, "stroke-width": 1.6, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    if (last) box.appendChild(svg("circle", { cx: last[0], cy: last[1], r: 2.6, fill: colour }));
    return box;
  }

  // The score as a ring, filled to the score out of 100.
  function scoreRing(score, size) {
    size = size || 120;
    var r = size / 2 - 8;
    var c = 2 * Math.PI * r;
    var colour = toneColour(scoreTone(score));
    var pct = typeof score === "number" ? Math.max(0, Math.min(100, score)) / 100 : 0;
    var ring = svg("svg", { width: size, height: size, viewBox: "0 0 " + size + " " + size, role: "img", "aria-label": "Data health " + (score === null ? "not worked out" : score + " out of 100") },
      svg("circle", { cx: size / 2, cy: size / 2, r: r, fill: "none", stroke: LINE, "stroke-width": 8, opacity: "0.6" }),
      svg("circle", { cx: size / 2, cy: size / 2, r: r, fill: "none", stroke: colour, "stroke-width": 8, "stroke-linecap": "round", "stroke-dasharray": (c * pct).toFixed(1) + " " + c.toFixed(1), transform: "rotate(-90 " + size / 2 + " " + size / 2 + ")" }));
    var big = svg("text", { x: size / 2, y: size / 2 + 2, "text-anchor": "middle", "dominant-baseline": "middle", fill: colour, "font-size": Math.round(size / 3.4), "font-weight": "600" });
    big.textContent = score === null || score === undefined ? "-" : String(score);
    var small = svg("text", { x: size / 2, y: size / 2 + size / 4.6, "text-anchor": "middle", fill: QUIET, "font-size": Math.round(size / 11) });
    small.textContent = "out of 100";
    ring.appendChild(big);
    ring.appendChild(small);
    ring.style.flex = "none";
    return ring;
  }

  // A thin bar: the share of records with a gap.
  function shareBar(ratio, tone) {
    var outer = h("div", { title: Math.round((ratio || 0) * 100) + "% with a gap" });
    outer.style.cssText = "height:6px;border-radius:3px;background:" + TINT.quiet + ";min-width:80px;overflow:hidden";
    var inner = h("div");
    inner.style.cssText = "height:100%;border-radius:3px;width:" + Math.max(ratio ? 3 : 0, Math.round((ratio || 0) * 100)) + "%;background:" + toneColour(tone);
    outer.appendChild(inner);
    return outer;
  }

  function fmtValue(n) {
    if (n.value === null || n.value === undefined) return "-";
    return n.money ? A.money(n.value) : String(n.value) + (n.suffix || "");
  }

  // "up £120.00 on last week", coloured by whether that is good news.
  function changeLine(n) {
    if (n.change === null || n.change === undefined) return h("span", { class: "small muted", text: "No figure for last week yet" });
    if (!n.change) return h("span", { class: "small muted", text: "No change on last week" });
    var up = n.change > 0;
    var good = n.better === "up" ? up : !up;
    var amount = n.money ? A.money(Math.abs(n.change)) : String(Math.abs(n.change));
    var el = h("span", { class: "small", text: (up ? "Up " : "Down ") + amount + " on last week" });
    el.style.color = good ? GOOD : BAD;
    el.style.fontWeight = "500";
    return el;
  }

  function recordLink(i) {
    if (i.link) return h("a", { href: i.link, text: i.title });
    if (i.reg && i.id) return h("a", { href: "#/reg/" + i.reg + "/" + encodeURIComponent(i.id), text: i.title });
    return h("span", { text: i.title });
  }

  function itemList(items, more) {
    if (!items || !items.length) return h("p", { class: "small muted", text: "Nothing to show." });
    // The first 25; the full screen behind each figure has the rest.
    var SHOWN = 25;
    if (items.length > SHOWN) { more = (more || 0) + items.length - SHOWN; items = items.slice(0, SHOWN); }
    return h("div", null,
      h("ul", { class: "small" }, items.map(function (i) {
        return h("li", null, recordLink(i), i.detail ? h("span", { class: "muted", text: "  " + i.detail }) : null);
      })),
      more ? h("p", { class: "small muted", text: "And " + more + " more." }) : null);
  }

  function trendValues(trend, key) {
    return (trend || []).map(function (t) { return t[key] === undefined ? null : t[key]; });
  }

  // ------------------------------------------------------------------------
  // Overview card (also the board pack section)
  // ------------------------------------------------------------------------

  UI.cards.health = function (s) {
    var nums = s.numbers || [];
    var score = nums.filter(function (n) { return n.key === "health"; })[0] || {};
    var sp = s.spreadsheets || {};
    var tiles = nums.map(function (n) {
      var tile = h("a", { href: n.link, class: "stat" });
      tile.style.textDecoration = "none";
      tile.style.color = "inherit";
      A.append(tile, h("b", { text: fmtValue(n) }), h("span", { text: n.label + (n.key === "arrears" && n.count ? ", " + n.count + (n.count === 1 ? " tenancy" : " tenancies") : "") }), changeLine(n));
      return tile;
    });
    var head = h("div", { class: "bar" },
      h("h3", null, h("a", { href: "#/scorecard", text: "Weekly scorecard" })),
      sparkline(trendValues(s.trend, "score").concat([score.value]), { label: "Data health over recent weeks", colour: toneColour(scoreTone(score.value)), min: 0, max: 100, width: 96, height: 26 }));
    return h("section", { class: "card" },
      head,
      h("div", { class: "stats" }, tiles),
      h("p", { class: "small muted" },
        s.comparedWith ? "Compared with the week of " + A.date(s.comparedWith) + ". " : "No earlier week saved yet. ",
        sp.total ? "Spreadsheets: " + sp.inUse + " in use, " + sp.parallel + " in parallel run, " + sp.retired + " retired. " : "",
        s.backup && s.backup.at ? (s.backup.ok ? "Backup checked " + A.date(s.backup.at.slice(0, 10)) + "." : "The last backup check found a problem.") : ""),
      h("p", { class: "small" }, h("a", { href: "#/scorecard", text: "Scorecard" }), " · ", h("a", { href: "#/health", text: "Data health" }), " · ", h("a", { href: "#/reg/spreadsheets", text: "Spreadsheets" })));
  };

  UI.listFilters.spreadsheets = [{ key: "status", label: "Status", options: STATUSES }];

  // ------------------------------------------------------------------------
  // Scorecard page
  // ------------------------------------------------------------------------

  function scorecardPage() {
    A.show(h("h1", { text: "Weekly scorecard" }), h("p", { class: "muted", text: "Loading…" }));
    var picked = null;
    UI.load().then(function () { return A.api("GET", "scorecard"); }).then(function (s) {
      var listHolder = h("section", { class: "panel" });
      var tiles = [];
      function pick(n, tile) {
        picked = n.key;
        tiles.forEach(function (t) { var on = t.key === picked; t.el.style.borderColor = on ? "#1E1E1C" : "#E4DED3"; t.el.style.boxShadow = on ? "inset 0 0 0 1px #1E1E1C" : "inset 0 0 0 1px transparent"; });
        listHolder.textContent = "";
        A.append(listHolder,
          h("div", { class: "bar" }, h("h2", { text: n.label }), h("a", { href: n.link, text: "Open the full screen" })),
          n.key === "health"
            ? h("p", { class: "small muted", text: "The checks costing the most points first." })
            : n.key === "compliance" ? h("p", { class: "small muted", text: "Missing or expired records for let properties, certificates past expiry and obligations past their due date." })
            : n.key === "repairs" ? h("p", { class: "small muted", text: "Open repairs with a legal or estate deadline missed. Earliest first." })
            : h("p", { class: "small muted", text: "Tenancies owing rent on receipts recorded so far. Largest first." }),
          itemList(n.items));
        if (tile) tile.focus();
      }
      var grid = h("div");
      grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin:16px 0 24px";
      s.numbers.forEach(function (n) {
        var colour = n.key === "health" ? toneColour(scoreTone(n.value)) : n.value ? BAD : GOOD;
        // A card that acts as a button, not a <button>: the house button style
        // (uppercase, one line, dark on hover) is wrong for a figure tile.
        var tile = h("div", { class: "card", role: "button", tabindex: "0", "aria-label": n.label + ": " + fmtValue(n) + ". Show the list.", onclick: function () { pick(n, tile); } });
        tile.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(n, tile); } });
        tile.style.cssText = "text-align:left;cursor:pointer;outline-offset:2px;border:1px solid #E4DED3;box-shadow:inset 0 0 0 1px transparent;display:flex;flex-direction:column;gap:8px;padding:24px 26px;min-width:0";
        var big = h("div", { text: fmtValue(n) });
        big.style.cssText = "font:400 38px/1.05 'Cormorant Garamond',Georgia,serif;font-variant-numeric:lining-nums tabular-nums;color:" + colour;
        A.append(tile,
          h("div", { class: "small muted", text: n.label }),
          big,
          n.key === "arrears" ? h("div", { class: "small", text: n.count + (n.count === 1 ? " tenancy" : " tenancies") + (n.countChange ? " (" + (n.countChange > 0 ? "+" : "") + n.countChange + ")" : "") }) : null,
          changeLine(n),
          sparkline(trendValues(s.trend, { arrears: "arrears", compliance: "complianceOverdue", repairs: "repairsOverdue", health: "score" }[n.key]).concat([n.value]), { label: n.label + " over recent weeks", colour: colour, width: 160, height: 30, min: n.key === "health" ? 0 : undefined, max: n.key === "health" ? 100 : undefined }));
        tiles.push({ key: n.key, el: tile });
        grid.appendChild(tile);
      });
      var sp = s.spreadsheets || {};
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Weekly scorecard" }), h("span", { class: "muted", text: "Week of " + A.date(s.week) })),
        UI.tabs("scorecard"),
        h("p", { class: "muted", text: s.comparedWith ? "Each figure against the snapshot for the week of " + A.date(s.comparedWith) + ". Click a figure for the records behind it." : "No earlier week has been saved yet, so there is no change to show. The weekly digest saves one each week." }),
        grid,
        listHolder,
        h("section", { class: "panel" },
          h("div", { class: "bar" }, h("h3", { text: "Spreadsheets being retired" }), h("a", { href: "#/reg/spreadsheets", text: "The register" })),
          sp.total ? h("div", { class: "stats" }, A.stat(sp.inUse, "still in use", true), A.stat(sp.parallel, "in parallel run"), A.stat(sp.retired, "retired")) : h("p", { class: "small muted", text: "No spreadsheets recorded yet. List each one the office still keeps and the screen that replaces it." }),
          sp.total ? h("p", { class: "small muted", text: sp.retired + " of " + sp.total + " retired." }) : null));
      pick(s.numbers[0]);
    }).catch(function (e) { A.show(h("h1", { text: "Weekly scorecard" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Data health page
  // ------------------------------------------------------------------------

  function targetCell(c) {
    if (!c.target) {
      return A.can("governance", "edit") ? UI.addLink("healthTargets", "Set owner", { check: c.key, targetCount: 0 }) : h("span", { class: "muted", text: "No owner" });
    }
    var t = c.target;
    return h("div", null,
      h("a", { href: "#/reg/healthTargets/" + t.id, text: t.owner || "No owner" }),
      h("div", { class: "small muted", text: (t.targetCount ? "To " + t.targetCount : "To nil") + (t.targetDate ? " by " + A.date(t.targetDate) : "") }),
      tag(TARGET_LABEL[t.state] || t.state, TARGET_TONE[t.state]));
  }

  function checkRows(c, history) {
    var tone = !c.count ? "good" : c.ratio >= 0.25 ? "bad" : "amber";
    var detail = h("tr");
    detail.hidden = true;
    var cell = h("td", { colspan: "6" });
    A.append(cell, h("p", { class: "small muted", text: c.why }), itemList(c.items, c.more));
    detail.appendChild(cell);
    var toggle = h("button", { type: "button", class: "link", "aria-expanded": "false", text: c.label, onclick: function () {
      detail.hidden = !detail.hidden;
      toggle.setAttribute("aria-expanded", detail.hidden ? "false" : "true");
    } });
    toggle.style.textAlign = "left";
    var burn = history.map(function (w) { return w.checks && typeof w.checks[c.key] === "number" ? w.checks[c.key] : null; }).concat([c.count]);
    var share = c.measure === "hectares"
      ? (c.hectares || 0) + " of " + (c.totalHectares || 0) + " ha (" + c.count + " parcels)"
      : c.count + " of " + c.total;
    var row = h("tr", null,
      h("td", null, toggle, c.count ? null : h("div", { class: "small muted", text: "Clear" })),
      h("td", { class: "num" }, h("b", { text: String(c.count) })),
      h("td", null, shareBar(c.ratio, tone), h("div", { class: "small muted", text: share })),
      h("td", { class: "num", title: "Weight " + c.weight }, c.lost ? h("span", { text: "-" + c.lost }) : h("span", { class: "muted", text: "0" })),
      h("td", null, sparkline(burn, { label: c.label + " week by week", colour: toneColour(tone), width: 90, height: 24, min: 0 })),
      h("td", null, targetCell(c)));
    return [row, detail];
  }

  function groupPanel(name, checks, history) {
    var lost = checks.reduce(function (s, c) { return s + (c.lost || 0); }, 0);
    return h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h2", { text: name }), lost ? tag("-" + Math.round(lost * 10) / 10 + " points", lost >= 5 ? "bad" : "amber") : tag("Clear", "good")),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Check", "Gaps", "Share", "Points", "Weeks", "Owner and target"].map(function (t) { return h("th", { text: t }); }))),
        h("tbody", null, checks.map(function (c) { return checkRows(c, history); })))));
  }

  function backupPanel(b, reload) {
    var owner = A.me() && A.me().role === "owner";
    var last = b.last;
    var out = h("section", { class: "panel" }, h("div", { class: "bar" }, h("h2", { text: "Backup check" }),
      last ? tag(last.ok ? "Opens and matches" : last.configured === false ? "Not set up" : "Problem", last.ok ? "good" : "bad") : null));
    if (!b.configured) {
      A.append(out,
        h("p", { text: "Nightly backups are not set up, so there is no backup to check." }),
        h("p", { class: "small muted", text: "Set " + (b.missing || []).join(" and ") + " in Vercel. BACKUP_KEY must be 16 or more characters; keep a copy outside Vercel, in a password manager." }));
      return out;
    }
    if (!last) A.append(out, h("p", { class: "muted", text: "The latest backup has not been checked yet." }));
    else {
      A.append(out,
        h("p", null, "Checked " + A.when(last.at) + ". ",
          last.backup ? h("span", { class: "muted", text: last.backup.pathname + ", uploaded " + A.when(last.backup.uploadedAt) + (last.backup.ageDays !== undefined ? " (" + last.backup.ageDays + " days old)" : "") }) : null),
        (last.problems || []).length ? h("div", { class: "alert-box" }, h("ul", null, last.problems.map(function (p) { return h("li", { text: p }); }))) : null,
        last.counts ? h("div", { class: "stats" },
          A.stat(last.counts.backup.records, "records in the backup"),
          A.stat(last.counts.live.records, "records in the database"),
          A.stat((last.differences || []).length, "collections that differ")) : null,
        (last.differences || []).length ? h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Collection", "Backup", "Now", "Change"].map(function (t) { return h("th", { text: t }); }))),
          h("tbody", null, last.differences.map(function (d) {
            return h("tr", null, h("td", { text: d.collection }), h("td", { class: "num", text: String(d.backup) }), h("td", { class: "num", text: String(d.live) }), h("td", { class: "num", text: (d.diff > 0 ? "+" : "") + d.diff }));
          })))) : null,
        h("p", { class: "small muted", text: "Records added or removed since the backup was taken show as small differences. A collection missing from the backup, or far smaller, is a problem." }));
    }
    if (owner) {
      var err = A.errorLine ? A.errorLine() : h("p", { class: "error" });
      var btn = h("button", { type: "button", text: "Check the latest backup now", onclick: function () {
        btn.disabled = true;
        btn.textContent = "Opening the backup…";
        A.api("POST", "backupverify").then(function (r) {
          A.toast(r.ok ? "The latest backup opens and matches." : "The backup check found a problem.");
          reload();
        }).catch(function (e) { btn.disabled = false; btn.textContent = "Check the latest backup now"; err.textContent = e.message; });
      } });
      A.append(out, h("p", null, btn), err);
    }
    return out;
  }

  function healthPage() {
    A.show(h("h1", { text: "Data health" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "health"); }).then(function (d) {
      var history = d.history || [];
      var groups = [];
      var byGroup = {};
      d.checks.forEach(function (c) {
        if (!byGroup[c.group]) { byGroup[c.group] = []; groups.push(c.group); }
        byGroup[c.group].push(c);
      });
      var worst = d.checks.filter(function (c) { return c.count; }).sort(function (a, b) { return b.lost - a.lost; }).slice(0, 3);
      var canEdit = A.can("governance", "edit");
      var snapErr = h("span", { class: "error small" });
      var snap = canEdit ? h("button", { type: "button", class: "secondary", text: "Save this week's snapshot", onclick: function () {
        snap.disabled = true;
        A.api("POST", "healthsnapshot").then(function () { A.toast("Snapshot saved for this week."); healthPage(); })
          .catch(function (e) { snap.disabled = false; snapErr.textContent = e.message; });
      } }) : null;

      var hero = h("section", { class: "panel" });
      var row = h("div");
      row.style.cssText = "display:flex;gap:24px;align-items:center;flex-wrap:wrap";
      var trend = h("div");
      trend.style.cssText = "flex:1;min-width:220px";
      A.append(trend,
        h("div", { class: "small muted", text: history.length ? "Week by week, last " + (history.length + 1) + " weeks" : "Week by week" }),
        sparkline(history.map(function (w) { return w.score; }).concat([d.score]), { label: "Data health week by week", colour: toneColour(scoreTone(d.score)), width: 320, height: 56, min: 0, max: 100 }),
        h("p", { class: "small" }, d.failing ? d.failing + " of " + d.checks.length + " checks have gaps." : "Every check is clear."),
        worst.length ? h("p", { class: "small muted", text: "Costing the most: " + worst.map(function (c) { return c.label.toLowerCase() + " (" + c.lost + ")"; }).join(", ") + "." }) : null);
      A.append(row, scoreRing(d.score, 132), trend);
      A.append(hero, row,
        h("details", null, h("summary", { class: "small", text: "How the score is worked out" }),
          h("p", { class: "small muted", text: "Each check counts the records with a gap out of the records it looked at. The score is " + d.formula + ". Land is measured in hectares where parcels have an area. The points column shows what each check costs out of 100; click a check to see its records." })));

      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Data health" }), h("div", null, snap, " ", snapErr)),
        UI.tabs("health"),
        h("p", { class: "muted", text: "How complete the estate's records are, check by check, with who is clearing each and by when. A snapshot is saved with each weekly digest." }),
        hero,
        groups.map(function (g) { return groupPanel(g, byGroup[g], history); }),
        backupPanel(d.backup || {}, healthPage));
    }).catch(function (e) { A.show(h("h1", { text: "Data health" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("scorecard", scorecardPage);
  A.page("health", healthPage);
  UI.extraTabs.push(["#/scorecard", "Scorecard", "scorecard"], ["#/health", "Data health", "health"]);
})();
