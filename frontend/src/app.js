(function(){
  "use strict";

  var NS = "http://www.w3.org/2000/svg";
  var MONTH_DAYS = 30.44;
  var GROWTH_MS = 16000;

  /* ---------- Backend config & helpers ---------- */
  /* apiBase comes from the small inline <script> in index.html (window.__WEALTH_CONFIG__).
     It is not a secret — any visitor's browser can see it — it's just centralized here
     so it's easy to change without touching this file. An empty string disables the
     network calls and the app falls back to fully local behavior. */
  var CONFIG = window.__WEALTH_CONFIG__ || {};
  var API_BASE = (CONFIG.apiBase || "").replace(/\/+$/, "");

  function apiFetch(path, opts, timeoutMs){
    if (!API_BASE) return Promise.reject(new Error("no-api-base"));
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function(){ ctrl.abort(); }, timeoutMs || 6000) : null;
    var finalOpts = Object.assign({}, opts, ctrl ? { signal: ctrl.signal } : {});
    return fetch(API_BASE + path, finalOpts).then(function(res){
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error("http-" + res.status);
      return res.json();
    }, function(err){
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function icon(paths, stroke) {
    return '<svg class="od-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (stroke || 2) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }

  var DEFAULT_STATE = {
    accounts: [
      { name: "招商银行", amount: 10000, rate: 2.0 },
      { name: "工商银行", amount: 100, rate: 0.2 },
      { name: "余额宝", amount: 3000, rate: 1.02 }
    ],
    incomes: [
      { name: "工资", amount: 20000000 },
      { name: "分红", amount: 100 }
    ],
    expenses: [
      { name: "吃饭", amount: 2000 }
    ],
    debts: [
      { name: "房贷", amount: 5000, cycle: "month", months: 0, payDay: 10 },
      { name: "车贷", amount: 3000, cycle: "month", months: 0, payDay: 15 },
      { name: "花呗", amount: 1500, cycle: "once", date: "12-25" },
      { name: "招商信用卡", amount: 100, cycle: "once", date: "01-02" }
    ]
  };

  var state = clone(DEFAULT_STATE);
  var days = 7305;
  var series = null;
  var shared = false;
  var nick = "";
  var lastProgress = 1;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var growth = { raf: 0, active: false };
  var live = { bal: 0, rDaily: 0, dailyFlow: 0, lastTs: 0, perSec: 0 };

  function clone(o){ return JSON.parse(JSON.stringify(o)); }
  function num(v){ var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function sum(arr, fn){ return arr.reduce(function(s, x){ return s + fn(x); }, 0); }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){ return { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]; }); }
  function addDays(d, n){ var x = new Date(d); x.setDate(x.getDate() + n); return x; }

  function fmtMoney(v, dp){
    dp = dp == null ? 2 : dp;
    return "¥" + Math.abs(v).toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function signedMoney(v, dp){
    dp = dp == null ? 0 : dp;
    var s = v > 0 ? "+" : (v < 0 ? "-" : "");
    return s + "¥" + Math.abs(v).toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function fmtShort(v){
    var abs = Math.abs(v);
    var sign = v < 0 ? "-" : "";
    if (abs >= 100000000){
      var yi = abs / 100000000;
      var sy = yi >= 100 ? yi.toFixed(0) : (yi >= 10 ? yi.toFixed(1) : yi.toFixed(2));
      sy = sy.replace(/\.0$/, "").replace(/(\.\d)0$/, "$1");
      return sign + sy + "亿";
    }
    if (abs >= 10000){
      var w = abs / 10000;
      var s = w >= 100 ? w.toFixed(0) : (w >= 10 ? w.toFixed(1) : w.toFixed(2));
      s = s.replace(/\.0$/, "").replace(/(\.\d)0$/, "$1");
      return sign + s + "万";
    }
    return sign + Math.round(abs).toLocaleString("zh-CN");
  }
  function fmtDate(dt, totalDays){
    if (totalDays > 365) return (dt.getFullYear() % 100) + "/" + (dt.getMonth() + 1);
    return (dt.getMonth() + 1) + "月";
  }

  function parseMonthDay(str){
    if (!str) return null;
    var m = /^\s*(\d{1,2})\s*[\-\/\.月]\s*(\d{1,2})\s*日?\s*$/.exec(str);
    if (!m) return null;
    var mo = parseInt(m[1], 10), d = parseInt(m[2], 10);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return { month: mo, day: d };
  }

  function accountDailyRate(ratePct){
    var r = num(ratePct);
    if (r < -99) r = -99;
    return r === 0 ? 0 : Math.pow(1 + r / 100, 1 / 365) - 1;
  }

  /* Pour cash into accounts in proportion to their current balance, so this
     month's savings also start compounding next day. Zero-balance fallback
     spreads evenly. */
  function addToAccounts(accounts, amount){
    if (!accounts.length || !amount) return;
    var totalBal = 0;
    for (var i = 0; i < accounts.length; i++) totalBal += accounts[i].bal;
    if (Math.abs(totalBal) < 1e-6){
      accounts[0].bal += amount;
      return;
    }
    for (var j = 0; j < accounts.length; j++){
      accounts[j].bal += amount * (accounts[j].bal / totalBal);
    }
  }

  function buildSeries(){
    var monthlyIncome = sum(state.incomes, function(i){ return num(i.amount); });
    var monthlyExpenseBase = sum(state.expenses, function(e){ return num(e.amount); });
    var monthlyDebtItems = state.debts.filter(function(d){ return d.cycle === "month"; });
    var monthlyDebt = sum(monthlyDebtItems, function(d){ return num(d.amount); });
    var monthlyNet = monthlyIncome - monthlyExpenseBase - monthlyDebt;

    /* Every yuan sits in an account, so the entire balance — old savings plus
       every paycheck, net of expenses — compounds every day. This is what bends
       the curve upward instead of drawing a straight line. */
    var accounts = state.accounts.map(function(a){
      var amount = num(a.amount);
      return { bal: amount, rDaily: accountDailyRate(a.rate) };
    });
    var initial = sum(accounts, function(a){ return a.bal; });

    var start = new Date();
    start.setHours(0, 0, 0, 0);
    var N = days;

    /* One-off debts (花呗 / 信用卡) fire once a year on their month-day. */
    var oneTimes = [];
    state.debts.forEach(function(d){
      if (d.cycle !== "once") return;
      var md = parseMonthDay(d.date);
      if (!md) return;
      var y = start.getFullYear();
      var cand = new Date(y, md.month - 1, md.day);
      if (cand < start) cand = new Date(y + 1, md.month - 1, md.day);
      for (var guard = 0; guard < 200; guard++){
        var off = Math.round((cand - start) / 86400000);
        if (off > N) break;
        if (off >= 0) oneTimes.push({ off: off, amount: num(d.amount) });
        cand = new Date(cand.getFullYear() + 1, md.month - 1, md.day);
      }
    });

    /* Monthly debts are deducted on their chosen repayment day each month. */
    var monthlyByDay = {};
    var monthlyDebtTotal = 0;
    monthlyDebtItems.forEach(function(d){
      var amt = num(d.amount);
      if (!amt) return;
      monthlyDebtTotal += amt;
      var term = num(d.months);
      var pd = Math.max(1, Math.min(31, Math.round(num(d.payDay) || 1)));
      var maxMonths = term > 0 ? term : Math.ceil(N / MONTH_DAYS) + 2;
      var paid = 0;
      for (var k = 0; k < maxMonths && (term <= 0 || paid < term); k++){
        var y = start.getFullYear();
        var mo = start.getMonth() + k;
        var lastDay = new Date(y, mo + 1, 0).getDate();
        var dt = new Date(y, mo, Math.min(pd, lastDay));
        var off = Math.round((dt - start) / 86400000);
        if (off < 0) continue;
        if (off > N) break;
        monthlyByDay[off] = (monthlyByDay[off] || 0) + amt;
        paid++;
      }
    });

    /* Bucket one-off debts by day for O(1) lookup while stepping. */
    var onceByDay = {};
    for (var oi = 0; oi < oneTimes.length; oi++){
      var od = oneTimes[oi].off;
      onceByDay[od] = (onceByDay[od] || 0) + oneTimes[oi].amount;
    }

    var pts = [];
    var dailyNet = (monthlyIncome - monthlyExpenseBase - monthlyDebtTotal) / MONTH_DAYS;
    var interestCum = 0;
    for (var day = 0; day <= N; day++){
      var date = addDays(start, day);
      if (day > 0){
        /* 1) compound yesterday's full end-of-day balance across every account */
        for (var ai = 0; ai < accounts.length; ai++){
          var g = accounts[ai].bal * accounts[ai].rDaily;
          accounts[ai].bal += g;
          interestCum += g;
        }
        /* 2) income & fixed expenses spread evenly across every day of the month,
              so the line stays smooth instead of jumping on payday */
        var inflow = monthlyIncome / MONTH_DAYS;
        var outflow = monthlyExpenseBase / MONTH_DAYS;
        addToAccounts(accounts, inflow - outflow);
        /* 3) monthly debts land on their repayment day; one-off debts on their date */
        if (monthlyByDay[day]) addToAccounts(accounts, -monthlyByDay[day]);
        if (onceByDay[day]) addToAccounts(accounts, -onceByDay[day]);
      }
      var total = 0;
      for (var bi = 0; bi < accounts.length; bi++) total += accounts[bi].bal;
      pts.push({ day: day, value: total, interest: interestCum, date: date });
    }

    /* Blended effective annual rate across accounts (disclosure figure). */
    var dailyGrowth0 = 0;
    for (var gi = 0; gi < accounts.length; gi++){
      dailyGrowth0 += num(state.accounts[gi].amount) * accounts[gi].rDaily;
    }
    var blendedRate = initial > 0.0001 ? (dailyGrowth0 / initial) * 365 * 100 : 0;

    var totalAbs = initial;
    totalAbs += sum(state.incomes, function(i){ return Math.abs(num(i.amount)); });
    totalAbs += sum(state.expenses, function(e){ return Math.abs(num(e.amount)); });
    totalAbs += sum(state.debts, function(d){ return Math.abs(num(d.amount)); });

    return {
      pts: pts, monthlyNet: monthlyNet, dailyNet: dailyNet, initial: initial,
      days: N, empty: totalAbs < 0.0001, blendedRate: blendedRate,
      interestCum: interestCum, oneTimes: oneTimes,
      accounts: state.accounts.map(function(a){
        return { amount: num(a.amount), rDaily: accountDailyRate(a.rate) };
      })
    };
  }

  function rangeName(d){
    if (d >= 7305) return "20 年";
    if (d >= 3650) return "10 年";
    if (d >= 1096) return "3 年";
    if (d >= 365) return "1 年";
    if (d >= 183) return "6 个月";
    if (d >= 91) return "3 个月";
    return Math.round(d / 30.44) + " 个月";
  }

  var heroInt = document.getElementById("heroInt");
  var heroFrac = document.getElementById("heroFrac");
  var statusPill = document.getElementById("statusPill");
  var statusText = document.getElementById("statusText");
  var heroRate = document.getElementById("heroRate");
  var chartSub = document.getElementById("chartSub");
  var chartStale = document.getElementById("chartStale");
  var chartBox = document.getElementById("chartBox");
  var svg = document.getElementById("chart");
  var chartEmpty = document.getElementById("chartEmpty");
  var chartTip = document.getElementById("chartTip");
  var tipDate = document.getElementById("tipDate");
  var tipVal = document.getElementById("tipVal");
  var tipSub = document.getElementById("tipSub");
  var tipInterest = document.getElementById("tipInterest");
  var panelScroll = document.getElementById("panelScroll");
  var rangeGroup = document.getElementById("rangeGroup");
  var completeBtn = document.getElementById("completeBtn");
  var sharedBanner = document.getElementById("sharedBanner");
  var toast = document.getElementById("toast");
  var toastText = document.getElementById("toastText");
  var appEl = document.getElementById("app");

  function setHeroNumber(v){
    var neg = v < 0;
    var parts = Math.abs(v).toFixed(3).split(".");
    var intStr = Number(parts[0]).toLocaleString("zh-CN");
    heroInt.textContent = (neg ? "-" : "") + intStr;
    heroFrac.textContent = "." + parts[1];
  }

  var rateBadge = document.getElementById("rateBadge");
  var rateVal = document.getElementById("rateVal");

  function updateHero(){
    var net = series.monthlyNet;
    var daily = series.dailyNet;
    var dailyGrowth = 0;
    for (var i = 0; i < series.accounts.length; i++){
      dailyGrowth += series.accounts[i].amount * series.accounts[i].rDaily;
    }
    var perSec = (dailyGrowth + daily) / 86400;

    live.bal = series.initial;
    live.accounts = series.accounts.map(function(a){ return { bal: a.amount, rDaily: a.rDaily }; });
    live.dailyFlow = daily;
    live.lastTs = performance.now();
    live.perSec = perSec;

    statusPill.classList.remove("gain", "loss", "flat");
    heroRate.classList.remove("gain", "loss");
    if (net > 0.0001){
      statusPill.classList.add("gain");
      statusText.textContent = "你正在赚钱";
      heroRate.classList.add("gain");
    } else if (net < -0.0001){
      statusPill.classList.add("loss");
      statusText.textContent = "你正在亏钱";
      heroRate.classList.add("loss");
    } else {
      statusPill.classList.add("flat");
      statusText.textContent = "收支平衡";
    }
    var sign = perSec > 0 ? "+" : (perSec < 0 ? "-" : "");
    heroRate.textContent = sign + "¥" + Math.abs(perSec).toFixed(4) + " / 秒";

    chartSub.textContent = "未来 " + rangeName(series.days);

    var ar = series.blendedRate || 0;
    rateVal.textContent = (Math.abs(ar) < 0.005 ? "0" : (Math.abs(ar) >= 100 ? ar.toFixed(0) : parseFloat(ar.toFixed(2)))) + "%";
    rateBadge.classList.toggle("loss", ar < 0);
  }

  function tick(){
    if (series){
      var now = performance.now();
      var dtSec = Math.max(0, (now - live.lastTs) / 1000);
      live.lastTs = now;
      var growthPart = 0;
      if (live.accounts){
        for (var i = 0; i < live.accounts.length; i++){
          var a = live.accounts[i];
          var g = a.bal * a.rDaily * (dtSec / 86400);
          a.bal += g;
          growthPart += g;
        }
        addToAccounts(live.accounts, live.dailyFlow * (dtSec / 86400));
      }
      live.bal += growthPart + live.dailyFlow * (dtSec / 86400);
      setHeroNumber(live.bal);
    }
    requestAnimationFrame(tick);
  }

  function svgEl(tag, attrs){
    var e = document.createElementNS(NS, tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  var chartFrame = null;

  function cssVal(name, fallback){
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e){ return fallback; }
  }

  function buildChart(){
    if (!series) return;
    chartFrame = null;
    var rect = chartBox.getBoundingClientRect();
    var W = Math.max(10, rect.width);
    var H = Math.max(10, rect.height);
    svg.replaceChildren();
    svg.setAttribute("width", W);
    svg.setAttribute("height", H);

    var pts = series.pts;
    var N = pts.length - 1;
    var vals = pts.map(function(p){ return p.value; });
    var lo = Math.min.apply(null, vals);
    var hi = Math.max.apply(null, vals);
    if (!isFinite(lo) || !isFinite(hi)){ lo = 0; hi = 1; }
    if (hi - lo < 1e-6){
      /* 曲线几乎没有变化（数据太少，或者金额太小），上下各留一点空间，
         不然整条曲线会变成贴边的一条直线，这种情况下没有“真实的另一端”
         可言，留白纯粹是为了能看见这条线。 */
      lo -= 100;
      hi += 100;
    }
    /* 其余情况完全不加人为留白：上边界就是曲线自身的最大值，下边界就是
       曲线自身的最小值——不管曲线是涨是跌，起点和终点都如实落在图表的
       上下边缘，两端显示的都是真实数据，不会被任何留白公式拉出一个和
       实际走势不相关的虚高或虚低的值。 */

    var narrow = W < 560;
    var P = { l: narrow ? 46 : 66, r: narrow ? 14 : 24, t: 16, b: narrow ? 28 : 34 };
    var plotW = W - P.l - P.r;
    var plotH = H - P.t - P.b;

    function xOf(d){ return P.l + (d / N) * plotW; }
    function yOf(v){ return P.t + (1 - (v - lo) / (hi - lo)) * plotH; }

    var gain = series.monthlyNet >= 0;
    var stroke = gain ? cssVal("--gain", "#0d8a63") : cssVal("--loss", "#cf3726");
    var gradId = gain ? "gradGain" : "gradLoss";
    var clipId = "revealClip";

    var defs = svgEl("defs");
    var grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": stroke, "stop-opacity": "0.18" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": stroke, "stop-opacity": "0" }));
    defs.appendChild(grad);

    var clip = svgEl("clipPath", { id: clipId });
    var clipRect = svgEl("rect", { x: P.l, y: P.t - 10, width: 0, height: plotH + 20 });
    clip.appendChild(clipRect);
    defs.appendChild(clip);
    svg.appendChild(defs);

    var gridG = svgEl("g");
    var TICKS = 4;
    for (var k = 0; k <= TICKS; k++){
      var gv = lo + (k / TICKS) * (hi - lo);
      var gy = yOf(gv);
      gridG.appendChild(svgEl("line", { x1: P.l, y1: gy, x2: W - P.r, y2: gy, stroke: "rgba(33,30,26,0.09)", "stroke-width": 1 }));
      var gt = svgEl("text", { x: P.l - 10, y: gy + 4, "text-anchor": "end", class: "axis-label" });
      gt.textContent = fmtShort(gv);
      gridG.appendChild(gt);
    }
    svg.appendChild(gridG);

    if (lo < 0 && hi > 0){
      var zy = yOf(0);
      svg.appendChild(svgEl("line", { x1: P.l, y1: zy, x2: W - P.r, y2: zy, stroke: "rgba(33,30,26,0.32)", "stroke-width": 1.2, "stroke-dasharray": "5 4" }));
    }

    var xG = svgEl("g");
    var XT = narrow ? 3 : 4;
    for (var kx = 0; kx <= XT; kx++){
      var dd = Math.round((kx / XT) * N);
      var xx = xOf(dd);
      var xt = svgEl("text", {
        x: xx,
        y: H - P.b + 20,
        "text-anchor": kx === 0 ? "start" : (kx === XT ? "end" : "middle"),
        class: "axis-label"
      });
      xt.textContent = fmtDate(pts[dd].date, series.days);
      xG.appendChild(xt);
    }
    svg.appendChild(xG);

    var dLine = "";
    for (var i = 0; i <= N; i++){
      dLine += (i === 0 ? "M" : "L") + xOf(pts[i].day).toFixed(1) + " " + yOf(pts[i].value).toFixed(1) + " ";
    }
    var baseY = P.t + plotH;
    var dArea = "M " + xOf(0).toFixed(1) + " " + baseY.toFixed(1) + " " + dLine.replace(/^M/, "L") + "L " + xOf(N).toFixed(1) + " " + baseY.toFixed(1) + " Z";

    var areaG = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    areaG.appendChild(svgEl("path", { d: dArea, fill: "url(#" + gradId + ")" }));
    svg.appendChild(areaG);

    var lineG = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    lineG.appendChild(svgEl("path", {
      d: dLine,
      fill: "none",
      stroke: stroke,
      "stroke-width": 2.6,
      "stroke-linejoin": "round",
      "stroke-linecap": "round"
    }));
    svg.appendChild(lineG);

    var dotG = svgEl("g");
    dotG.setAttribute("data-role", "head");
    dotG.appendChild(svgEl("circle", { cx: xOf(0), cy: yOf(pts[0].value), r: 11, fill: stroke, "fill-opacity": "0.16" }));
    dotG.appendChild(svgEl("circle", { cx: xOf(0), cy: yOf(pts[0].value), r: 4.5, fill: stroke, stroke: "#fff", "stroke-width": 1.5 }));
    svg.appendChild(dotG);

    var hoverG = svgEl("g", { opacity: "0" });
    var hoverVLine = svgEl("line", { y1: P.t, y2: P.t + plotH, stroke: "rgba(33,30,26,0.30)", "stroke-width": 1.2, "stroke-dasharray": "4 4" });
    var hoverHalo = svgEl("circle", { r: 11, fill: stroke, "fill-opacity": "0.16" });
    var hoverDot = svgEl("circle", { r: 4.8, fill: stroke, stroke: "#fff", "stroke-width": 2 });
    hoverG.appendChild(hoverVLine);
    hoverG.appendChild(hoverHalo);
    hoverG.appendChild(hoverDot);
    svg.appendChild(hoverG);

    chartFrame = {
      geom: { xOf: xOf, yOf: yOf, left: P.l, right: P.l + plotW, plotW: plotW, N: N, pts: pts, W: W, H: H },
      update: function(p){
        p = Math.min(1, Math.max(0, p == null ? 1 : p));
        clipRect.setAttribute("width", plotW * p);
        var fidx = p * N;
        var i0 = Math.floor(fidx);
        var i1 = Math.min(N, i0 + 1);
        var frac = fidx - i0;
        var vx = xOf(pts[i0].day) + (xOf(pts[i1].day) - xOf(pts[i0].day)) * frac;
        var vy = yOf(pts[i0].value) + (yOf(pts[i1].value) - yOf(pts[i0].value)) * frac;
        var circles = dotG.children;
        circles[0].setAttribute("cx", vx); circles[0].setAttribute("cy", vy);
        circles[1].setAttribute("cx", vx); circles[1].setAttribute("cy", vy);
        dotG.style.opacity = p <= 0.001 ? "0" : "1";
      },
      showHover: function(day){
        if (day == null){
          hoverG.setAttribute("opacity", "0");
          return;
        }
        var px = xOf(day);
        var py = yOf(pts[day].value);
        hoverVLine.setAttribute("x1", px);
        hoverVLine.setAttribute("x2", px);
        hoverVLine.setAttribute("y1", P.t);
        hoverVLine.setAttribute("y2", P.t + plotH);
        hoverHalo.setAttribute("cx", px); hoverHalo.setAttribute("cy", py);
        hoverDot.setAttribute("cx", px); hoverDot.setAttribute("cy", py);
        hoverG.setAttribute("opacity", "1");
        return { x: px, y: py };
      }
    };
  }

  function drawChart(progress){
    if (!series) return;
    buildChart();
    if (chartFrame) chartFrame.update(progress == null ? 1 : progress);
    lastProgress = progress == null ? 1 : progress;
    hideTip();
  }

  /* ---------- Hover readout ---------- */
  function fmtTipDate(dt){
    var y = dt.getFullYear();
    var m = dt.getMonth() + 1;
    var d = dt.getDate();
    return y + " 年 " + m + " 月 " + d + " 日";
  }

  function hideTip(){
    chartTip.classList.remove("show");
  }

  function showTipAt(day){
    if (!series || !chartFrame || series.empty){ hideTip(); return; }
    var N = series.days;
    var maxDay = growth.active ? Math.floor(lastProgress * N) : N;
    if (maxDay < 1){ hideTip(); return; }
    day = Math.max(0, Math.min(maxDay, Math.round(day)));
    var pt = series.pts[day];
    if (!pt) { hideTip(); return; }

    var pos = chartFrame.showHover(day);
    if (!pos) { hideTip(); return; }

    var rect = chartBox.getBoundingClientRect();
    var vs = series.initial;
    var diff = pt.value - vs;

    tipDate.textContent = fmtTipDate(pt.date, N);
    tipVal.textContent = (pt.value < 0 ? "-" : "") + fmtMoney(pt.value, 0);
    tipVal.classList.remove("gain", "loss");
    if (pt.value > vs) tipVal.classList.add("gain");
    else if (pt.value < vs) tipVal.classList.add("loss");
    tipSub.textContent = (day === 0 ? "起始净资产" : "较起始 " + signedMoney(diff, 0));
    tipSub.classList.remove("gain", "loss");
    if (diff > 0) tipSub.classList.add("gain");
    else if (diff < 0) tipSub.classList.add("loss");
    if (tipInterest){
      tipInterest.textContent = "累计利息 +" + fmtMoney(Math.max(0, pt.interest), 0);
      tipInterest.hidden = day === 0;
    }

    chartTip.classList.add("show");
    var gap = 14;
    var tipW = chartTip.offsetWidth || 150;
    var tipH = chartTip.offsetHeight || 74;
    var tx = Math.min(Math.max(pos.x, tipW / 2 + 8), rect.width - tipW / 2 - 8);
    var above = pos.y - tipH - gap >= 4;
    var ty = above ? pos.y - tipH - gap : pos.y + gap;
    if (!above && ty + tipH > rect.height - 4){
      ty = Math.max(4, Math.min(pos.y - tipH - gap, rect.height - tipH - 4));
    }
    chartTip.style.left = tx + "px";
    chartTip.style.top = ty + "px";
  }

  function dayFromClientX(clientX){
    if (!chartFrame) return null;
    var rect = chartBox.getBoundingClientRect();
    var x = clientX - rect.left;
    var g = chartFrame.geom;
    if (x < g.left - 8 || x > g.right + 8) return null;
    var t = (x - g.left) / g.plotW;
    t = Math.max(0, Math.min(1, t));
    return Math.round(t * g.N);
  }

  chartBox.addEventListener("pointermove", function(e){
    if (!series || !chartFrame || series.empty) return;
    if (e.pointerType === "touch"){
      chartBox.classList.add("touching");
    }
    var day = dayFromClientX(e.clientX);
    if (day == null){ hideTip(); if (chartFrame) chartFrame.showHover(null); return; }
    showTipAt(day);
  });
  chartBox.addEventListener("pointerleave", function(){
    chartBox.classList.remove("touching");
    hideTip();
    if (chartFrame) chartFrame.showHover(null);
  });
  chartBox.addEventListener("pointerdown", function(e){
    if (e.pointerType === "touch"){
      var day = dayFromClientX(e.clientX);
      if (day != null) showTipAt(day);
    }
  });

  /* Keyboard readout */
  var kbDay = null;
  var chartA11y = document.getElementById("chartA11y");
  chartBox.addEventListener("focus", function(){
    if (!series || series.empty) return;
    kbDay = Math.round(series.days * (lastProgress || 1));
    showTipAt(kbDay);
    announceDay(kbDay);
  });
  chartBox.addEventListener("blur", function(){
    kbDay = null;
    hideTip();
    if (chartFrame) chartFrame.showHover(null);
  });
  chartBox.addEventListener("keydown", function(e){
    if (!series || series.empty) return;
    var step = e.shiftKey ? 30 : 1;
    var maxDay = Math.round(series.days * (lastProgress || 1));
    if (e.key === "ArrowLeft" || e.key === "ArrowRight"){
      e.preventDefault();
      kbDay = Math.max(0, Math.min(maxDay, (kbDay == null ? maxDay : kbDay) + (e.key === "ArrowRight" ? step : -step)));
      showTipAt(kbDay);
      announceDay(kbDay);
    } else if (e.key === "Home"){
      e.preventDefault();
      kbDay = 0; showTipAt(0); announceDay(0);
    } else if (e.key === "End"){
      e.preventDefault();
      kbDay = maxDay; showTipAt(maxDay); announceDay(maxDay);
    } else if (e.key === "Escape"){
      hideTip();
    }
  });
  function announceDay(day){
    if (!series || !chartA11y) return;
    var pt = series.pts[day];
    if (!pt) return;
    chartA11y.textContent = fmtTipDate(pt.date, series.days) + "，净资产 " + fmtMoney(pt.value, 0);
  }

  function stopGrowth(){ if (growth.raf) cancelAnimationFrame(growth.raf); growth.raf = 0; growth.active = false; }

  function smoothstep(p){ return p * p * (3 - 2 * p); }

  function startGrowth(duration){
    stopGrowth();
    if (duration <= 0 || reduced){ drawChart(1); return; }
    buildChart();
    if (!chartFrame) return;
    growth.active = true;
    completeBtn.classList.remove("done");
    var t0 = performance.now();
    function frame(t){
      var p = Math.min(1, (t - t0) / duration);
      var eased = smoothstep(p);
      chartFrame.update(eased);
      lastProgress = eased;
      if (p < 1) growth.raf = requestAnimationFrame(frame);
      else { growth.raf = 0; growth.active = false; }
    }
    growth.raf = requestAnimationFrame(frame);
  }

  function recompute(play){
    series = buildSeries();
    updateHero();
    if (series.empty){
      chartFrame = null;
      svg.replaceChildren();
      hideTip();
      chartEmpty.hidden = false;
      return;
    }
    chartEmpty.hidden = true;
    if (play) startGrowth(GROWTH_MS);
    else drawChart(1);
  }

  /* Edits mark the curve as stale; the user regenerates explicitly. */
  var dirty = false;
  var regenBtn = document.getElementById("regenBtn");
  var regenLabel = document.getElementById("regenLabel");

  function markDirty(){
    dirty = true;
    regenBtn.classList.add("is-dirty");
    regenLabel.textContent = "生成新曲线";
    if (chartStale) chartStale.hidden = false;
    invalidateShareCache();
  }
  function clearDirty(){
    dirty = false;
    regenBtn.classList.remove("is-dirty");
    regenLabel.textContent = "重新生成";
    if (chartStale) chartStale.hidden = true;
  }

  function regenerate(){
    clearDirty();
    hideTip();
    stopGrowth();
    recompute(true);
    showToast("已按最新数据生成预测曲线");
  }

  var GROUPS = [
    { key: "accounts", title: "资产账户", hint: "存量资金 · 年化复利", sumTone: "neutral", add: "添加账户" },
    { key: "incomes", title: "收入", hint: "每月进账", sumTone: "gain", add: "添加收入" },
    { key: "expenses", title: "固定支出", hint: "每月支出", sumTone: "loss", add: "添加支出" },
    { key: "debts", title: "负债 / 还款", hint: "月供或一次性", sumTone: "loss", add: "添加负债", debt: true }
  ];

  function groupSum(key){
    var arr = state[key];
    return sum(arr, function(x){ return num(x.amount); });
  }

  function rowMoney(group, idx, amount){
    return '<div class="cell-money"><span class="cur">¥</span>' +
      '<input type="number" inputmode="decimal" data-field="amount" data-group="' + group + '" data-index="' + idx + '" value="' + esc(amount) + '" aria-label="金额"></div>';
  }

  function renderPanel(){
    var html = "";

    GROUPS.forEach(function(g){
      var arr = state[g.key];
      var total = groupSum(g.key);
      var sumClass = "";
      if (g.key === "incomes") sumClass = total > 0 ? "gain" : "";
      else if (g.key === "expenses" || g.key === "debts") sumClass = total > 0 ? "loss" : "";
      html += '<section class="group">';
      html += '<div class="group-head"><div class="group-title">' + esc(g.title) +
        ' <span class="group-hint">' + esc(g.hint) + '</span></div>' +
        '<span class="group-sum ' + sumClass + '">' + fmtMoney(total, 0) + '</span></div>';
      html += '<div class="rows">';

      arr.forEach(function(item, idx){
        if (g.debt){
          var isOnce = item.cycle === "once";
          html += '<div class="row">' +
            '<div class="row-main">' +
              '<input class="cell name" type="text" data-field="name" data-group="debts" data-index="' + idx + '" value="' + esc(item.name) + '" aria-label="负债名称">' +
              rowMoney("debts", idx, item.amount) +
              '<button class="row-del" type="button" data-del="debts" data-index="' + idx + '" aria-label="删除该负债">×</button>' +
            '</div>' +
            '<div class="row-meta debt-meta">' +
              '<span class="meta-label">类型</span>' +
              '<select class="cycle" data-field="cycle" data-group="debts" data-index="' + idx + '" aria-label="还款方式">' +
                '<option value="month"' + (item.cycle === "month" ? " selected" : "") + '>每月还</option>' +
                '<option value="once"' + (isOnce ? " selected" : "") + '>一次性</option>' +
              '</select>' +
              '<input class="date-input" type="text" ' + (isOnce ? "" : "hidden ") +
                'data-field="date" data-group="debts" data-index="' + idx + '" value="' + esc(item.date || "") + '" placeholder="MM-DD" aria-label="还款日期 月-日">' +
              '<span class="meta-label term-wrap day-wrap" ' + (isOnce ? "hidden" : "") + '>每月</span>' +
              '<input class="term-input term-wrap day-wrap" type="number" min="1" max="31" step="1" ' + (isOnce ? "hidden " : "") +
                'data-field="payDay" data-group="debts" data-index="' + idx + '" value="' + esc(item.payDay || 1) + '" placeholder="1" title="每月还款日（1-31）" aria-label="每月还款日">' +
              '<span class="meta-label term-wrap day-wrap" ' + (isOnce ? "hidden" : "") + '>号 · 共</span>' +
              '<input class="term-input term-wrap" type="number" min="0" step="1" ' + (isOnce ? "hidden " : "") +
                'data-field="months" data-group="debts" data-index="' + idx + '" value="' + esc(item.months || 0) + '" placeholder="0" title="还款期数，0 表示长期每月还款" aria-label="还款期数（月），0 表示长期每月还款">' +
              '<span class="meta-label term-wrap" ' + (isOnce ? "hidden" : "") + ' title="0 表示长期每月还款">期</span>' +
            '</div>' +
          '</div>';
        } else {
          html += '<div class="row"><div class="row-main">' +
            '<input class="cell name" type="text" data-field="name" data-group="' + g.key + '" data-index="' + idx + '" value="' + esc(item.name) + '" aria-label="名称">' +
            rowMoney(g.key, idx, item.amount) +
            '<button class="row-del" type="button" data-del="' + g.key + '" data-index="' + idx + '" aria-label="删除">×</button>' +
          '</div>';
          if (g.key === "accounts"){
            html += '<div class="row-meta">' +
              '<span class="meta-label">年化收益率</span>' +
              '<div class="rate-mini">' +
                '<input type="number" inputmode="decimal" step="0.01" ' +
                  'data-field="rate" data-group="accounts" data-index="' + idx + '" ' +
                  'value="' + esc(item.rate == null ? 0 : item.rate) + '" aria-label="年化收益率 百分比">' +
                '<span class="rate-mini-pct">%</span>' +
              '</div>' +
              '<span class="meta-label rate-hint">按日复利</span>' +
            '</div>';
          } else if (g.key === "incomes"){
            html += '<div class="row-meta">' +
              '<span class="meta-label rate-hint">按月平均到每天</span>' +
            '</div>';
          }
          html += '</div>';
        }
      });

      html += '</div>';
      html += '<button class="add-btn" type="button" data-add="' + g.key + '">' +
        icon('<path d="M12 5v14"/><path d="M5 12h14"/>', 2) + esc(g.add) + '</button>';
      html += '</section>';
    });
    panelScroll.innerHTML = html;
  }

  function newItem(key){
    if (key === "debts") return { name: "新负债", amount: 0, cycle: "month", months: 0, payDay: 1 };
    if (key === "accounts") return { name: "新账户", amount: 0, rate: 0 };
    if (key === "incomes") return { name: "新收入", amount: 0 };
    return { name: "新支出", amount: 0 };
  }

  function isValidDate(v){ return parseMonthDay(v) !== null || !v; }

  panelScroll.addEventListener("input", function(e){
    var el = e.target;
    if (el.matches(".date-input")){
      el.classList.toggle("invalid", !!el.value && !isValidDate(el.value));
    }
    if (!el.matches("[data-field]")) return;
    var group = el.dataset.group;
    var idx = parseInt(el.dataset.index, 10);
    var field = el.dataset.field;
    if (!state[group] || !state[group][idx]) return;
    var val = el.value;
    if (field === "amount") val = num(val);
    if (field === "rate") val = num(val);
    if (field === "months") val = Math.max(0, Math.round(num(val)));
    if (field === "payDay") val = Math.max(1, Math.min(31, Math.round(num(val) || 1)));
    state[group][idx][field] = val;

    if (field === "cycle"){
      var dateInput = el.closest(".row").querySelector(".date-input");
      var isOnceNow = val === "once";
      if (dateInput){
        dateInput.hidden = !isOnceNow;
        if (isOnceNow && !dateInput.value) dateInput.value = "12-25";
        if (isOnceNow && !state[group][idx].date) state[group][idx].date = dateInput.value;
      }
      el.closest(".row").querySelectorAll(".term-wrap").forEach(function(ti){ ti.hidden = isOnceNow; });
      if (!isOnceNow && !state[group][idx].months) state[group][idx].months = 0;
    }
    if (field === "amount" || field === "rate" || field === "cycle" || field === "date" || field === "months" || field === "payDay"){
      updateGroupSums();
      markDirty();
    }
  });

  panelScroll.addEventListener("change", function(e){
    if (e.target.matches("select[data-field=cycle]")){
      var group = e.target.dataset.group;
      var idx = parseInt(e.target.dataset.index, 10);
      var dateInput = e.target.closest(".row").querySelector(".date-input");
      var isOnce = e.target.value === "once";
      if (dateInput){
        dateInput.hidden = !isOnce;
        if (isOnce && !dateInput.value){
          dateInput.value = state[group][idx].date || "12-25";
          state[group][idx].date = dateInput.value;
        }
      }
      e.target.closest(".row").querySelectorAll(".term-wrap").forEach(function(ti){ ti.hidden = isOnce; });
      markDirty();
    }
  });

  panelScroll.addEventListener("click", function(e){
    var del = e.target.closest("[data-del]");
    if (del){
      var key = del.dataset.del;
      var idx = parseInt(del.dataset.index, 10);
      state[key].splice(idx, 1);
      renderPanel();
      markDirty();
      return;
    }
    var add = e.target.closest("[data-add]");
    if (add){
      var key2 = add.dataset.add;
      state[key2].push(newItem(key2));
      renderPanel();
      markDirty();
      var rows = panelScroll.querySelector('[data-add="' + key2 + '"]');
      if (rows) rows.focus();
    }
  });

  function updateGroupSums(){
    GROUPS.forEach(function(g){
      var section = panelScroll.querySelector('[data-add="' + g.key + '"]');
      if (!section) return;
      var head = section.closest(".group").querySelector(".group-sum");
      if (!head) return;
      var total = groupSum(g.key);
      head.textContent = fmtMoney(total, 0);
      head.classList.remove("gain", "loss");
      if (g.key === "incomes" && total > 0) head.classList.add("gain");
      if ((g.key === "expenses" || g.key === "debts") && total > 0) head.classList.add("loss");
    });
  }

  function setDays(d, play){
    days = d;
    rangeGroup.querySelectorAll("button").forEach(function(b){
      b.classList.toggle("active", parseInt(b.dataset.days, 10) === d);
    });
    stopGrowth();
    clearDirty();
    recompute(play !== false);
  }

  rangeGroup.addEventListener("click", function(e){
    var btn = e.target.closest("button");
    if (!btn) return;
    if (btn.dataset.custom){
      document.getElementById("monthsInput").value = Math.max(1, Math.round(days / MONTH_DAYS));
      openDialog("customDialog");
      return;
    }
    var d = parseInt(btn.dataset.days, 10);
    if (d) setDays(d, true);
  });

  completeBtn.addEventListener("click", function(){
    stopGrowth();
    if (dirty){
      clearDirty();
      hideTip();
      recompute(false);
    } else {
      drawChart(1);
    }
    completeBtn.classList.add("done");
    setTimeout(function(){ completeBtn.classList.remove("done"); }, 900);
  });

  function openDialog(id){
    var dlg = document.getElementById(id);
    if (!dlg) return;
    if (id === "shareDialog"){
      document.getElementById("nickInput").value = nick;
      renderShareStats();
      refreshShareLink();
    }
    if (id === "customDialog"){
      document.getElementById("monthsInput").value = Math.max(1, Math.round(days / MONTH_DAYS));
    }
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
  }
  function closeDialog(dlg){
    if (!dlg) return;
    if (typeof dlg.close === "function" && dlg.open) dlg.close();
    else dlg.removeAttribute("open");
  }

  document.querySelectorAll("[data-close]").forEach(function(btn){
    btn.addEventListener("click", function(){ closeDialog(document.getElementById(btn.dataset.close)); });
  });
  ["shareDialog", "customDialog"].forEach(function(id){
    var dlg = document.getElementById(id);
    if (!dlg) return;
    dlg.addEventListener("click", function(e){ if (e.target === dlg) closeDialog(dlg); });
  });

  document.getElementById("shareBtn").addEventListener("click", function(){ openDialog("shareDialog"); });
  /* "使用帮助" is now a plain link to about.html#how-to-use (see index.html) —
     no JS needed here anymore. */

  document.getElementById("nickInput").addEventListener("input", function(){
    nick = this.value.trim().slice(0, 12);
    /* Nickname is only ever appended to the URL on the client, never part of the
       stored share record, so changing it never needs a new backend round trip. */
    var urlInput = document.getElementById("shareUrl");
    if (urlInput.value && !urlInput.classList.contains("is-loading")){
      urlInput.value = appendNick(shareCache.url);
    }
  });

  /* ---------- Share link: short backend-stored id, with local fallback ---------- */
  var shareCache = { key: "", id: "", url: "" };

  function shareStateKey(){
    return JSON.stringify({ s: state, d: days });
  }

  function invalidateShareCache(){
    shareCache = { key: "", id: "", url: "" };
  }

  function encodeState(s){
    try {
      return btoa(unescape(encodeURIComponent(JSON.stringify(s)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    } catch (e){ return ""; }
  }
  function decodeState(str){
    try {
      var s = str.replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      return JSON.parse(decodeURIComponent(escape(atob(s))));
    } catch (e){ return null; }
  }

  function siteBaseUrl(){
    return location.href.split("?")[0].split("#")[0];
  }

  function appendNick(url){
    return nick ? (url + (url.indexOf("?") >= 0 ? "&" : "?") + "n=" + encodeURIComponent(nick)) : url;
  }

  /* Tries the backend first (short "?id=" link); if it's unreachable or not
     configured, falls back to encoding the whole state into the URL ("?s="),
     which still works end-to-end with zero backend involvement. */
  function createShareLink(){
    var key = shareStateKey();
    if (shareCache.key === key && shareCache.url) return Promise.resolve(shareCache.url);
    return apiFetch("/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: state, days: days })
    }).then(function(data){
      if (!data || !data.id) throw new Error("bad-response");
      var url = siteBaseUrl() + "?id=" + encodeURIComponent(data.id);
      shareCache = { key: key, id: data.id, url: url };
      return url;
    }, function(){
      var url = siteBaseUrl() + "?s=" + encodeState(state) + "&d=" + days;
      shareCache = { key: key, id: "", url: url };
      return url;
    });
  }

  function refreshShareLink(){
    var input = document.getElementById("shareUrl");
    var copyBtn = document.getElementById("copyBtn");
    input.classList.add("is-loading");
    input.value = "正在生成分享链接…";
    if (copyBtn) copyBtn.disabled = true;
    createShareLink().then(function(url){
      input.classList.remove("is-loading");
      input.value = appendNick(url);
      if (copyBtn) copyBtn.disabled = false;
    });
  }

  function renderShareStats(){
    var el = document.getElementById("shareStats");
    if (!el) return;
    if (!series || series.empty){
      el.textContent = "对方打开链接即可查看你的资产曲线。";
      return;
    }
    var end = series.pts.length ? series.pts[series.pts.length - 1].value : series.initial;
    el.textContent =
      "起始净资产 " + fmtMoney(series.initial, 0) +
      " · 预测 " + rangeName(series.days) +
      " · 期末约 " + fmtMoney(end, 0);
  }

  function copyText(text){
    if (navigator.clipboard && navigator.clipboard.writeText){
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function(resolve, reject){
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); resolve(); }
      catch (e){ reject(e); }
      finally { document.body.removeChild(ta); }
    });
  }

  document.getElementById("copyBtn").addEventListener("click", function(){
    var url = document.getElementById("shareUrl").value;
    copyText(url).then(function(){
      showToast("已复制分享链接");
    }).catch(function(){
      var input = document.getElementById("shareUrl");
      input.select();
      showToast("请手动复制链接");
    });
  });

  /* ---------- Download the curve as a PNG ---------- */
  function exportChartPng(){
    if (!series || series.empty || !chartFrame){
      showToast("暂无可下载的曲线");
      return;
    }
    var g = chartFrame.geom;
    var W = g.W, H = g.H;
    var clone = svg.cloneNode(true);
    var revRect = clone.querySelector("clipPath rect");
    if (revRect) revRect.setAttribute("width", g.plotW);
    var srcNodes = svg.querySelectorAll("*");
    var dstNodes = clone.querySelectorAll("*");
    for (var i = 0; i < srcNodes.length; i++){
      var cs = window.getComputedStyle(srcNodes[i]);
      var st = dstNodes[i].style;
      if (cs.fill && cs.fill.indexOf("url(") !== 0) st.fill = cs.fill;
      if (cs.stroke && cs.stroke.indexOf("url(") !== 0) st.stroke = cs.stroke;
      st.strokeWidth = cs.strokeWidth;
      if (cs.strokeDasharray && cs.strokeDasharray !== "none") st.strokeDasharray = cs.strokeDasharray;
      st.strokeLinecap = cs.strokeLinecap;
      st.strokeLinejoin = cs.strokeLinejoin;
      st.fontFamily = cs.fontFamily;
      st.fontSize = cs.fontSize;
      st.fontWeight = cs.fontWeight;
      st.opacity = cs.opacity;
    }
    clone.setAttribute("width", W);
    clone.setAttribute("height", H);
    clone.setAttribute("xmlns", NS);
    var hoverClone = clone.querySelector("g[opacity='0']");
    if (hoverClone) hoverClone.remove();
    var headClone = clone.querySelector("g[data-role='head']");
    if (headClone){
      headClone.style.opacity = 1;
      var hc = headClone.children;
      if (hc[0]){ hc[0].setAttribute("cx", g.xOf(g.N)); hc[0].setAttribute("cy", g.yOf(series.pts[g.N].value)); }
      if (hc[1]){ hc[1].setAttribute("cx", g.xOf(g.N)); hc[1].setAttribute("cy", g.yOf(series.pts[g.N].value)); }
    }
    var svgData = new XMLSerializer().serializeToString(clone);
    var svgBlob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
    var url = URL.createObjectURL(svgBlob);
    var img = new Image();
    img.onload = function(){
      var dpr = 2;
      var pad = 26;
      var fontFamily = cssVal("--font-sans", "sans-serif");

      var endVal = series.pts.length ? series.pts[series.pts.length - 1].value : series.initial;
      var perDayPng = series.days > 0 ? (endVal - series.initial) / series.days : 0;
      var perMonthPng = perDayPng * 30.44;
      var perYearPng = perDayPng * 365;

      var chipH = 26, chipPadX = 10, chipGap = 7, chipR = 13;
      var chips = [
        { label: "每天", val: signedMoney(perDayPng, Math.abs(perDayPng) < 100 ? 1 : 0) },
        { label: "每月", val: signedMoney(perMonthPng, Math.abs(perMonthPng) < 100 ? 1 : 0) },
        { label: "每年", val: signedMoney(perYearPng, Math.abs(perYearPng) < 100 ? 1 : 0) }
      ];
      var measure = document.createElement("canvas").getContext("2d");
      measure.font = "700 11.5px " + fontFamily;
      chips.forEach(function(c){
        c.labelW = measure.measureText(c.label + " ").width;
        measure.font = "800 11.5px " + fontFamily;
        c.valW = measure.measureText(c.val).width;
        c.w = chipPadX * 2 + c.labelW + c.valW;
        measure.font = "700 11.5px " + fontFamily;
      });
      var totalChipW = chips.reduce(function(s, c){ return s + c.w; }, 0) + chipGap * (chips.length - 1);
      var subText = "未来 " + rangeName(series.days) + " · 期末约 " + fmtMoney(endVal, 0);
      measure.font = "600 13px " + fontFamily;
      var subW = measure.measureText(subText).width;
      var chipRows = (pad + 14 + subW + 18 + totalChipW <= pad + W - 14) ? 1 : 2;
      var headH = chipRows === 1 ? 72 : 104;

      var cw = W + pad * 2;
      var ch = H + pad * 2 + headH;
      var canvas = document.createElement("canvas");
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      var ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);

      var paper = cssVal("--paper", "#f3efe6");
      var ink = cssVal("--ink", "#211e1a");
      var muted = cssVal("--muted", "#877f72");
      var card = cssVal("--card", "#ffffff");
      var accent = cssVal("--accent", "#e0402a");

      ctx.fillStyle = paper;
      ctx.fillRect(0, 0, cw, ch);

      var r = 16;
      var x0 = pad - 14, y0 = pad - 14, wC = cw - (pad - 14) * 2, hC = ch - (pad - 14) * 2;
      ctx.beginPath();
      ctx.moveTo(x0 + r, y0);
      ctx.arcTo(x0 + wC, y0, x0 + wC, y0 + hC, r);
      ctx.arcTo(x0 + wC, y0 + hC, x0, y0 + hC, r);
      ctx.arcTo(x0, y0 + hC, x0, y0, r);
      ctx.arcTo(x0, y0, x0 + wC, y0, r);
      ctx.closePath();
      ctx.fillStyle = card;
      ctx.fill();

      ctx.fillStyle = accent;
      ctx.fillRect(pad, pad + 2, 4, 22);

      ctx.fillStyle = ink;
      ctx.font = "800 21px " + fontFamily;
      ctx.textBaseline = "alphabetic";
      ctx.fillText("资产曲线", pad + 14, pad + 22);

      ctx.fillStyle = muted;
      ctx.font = "600 13px " + fontFamily;
      ctx.fillText(subText, pad + 14, pad + 46);

      var toneCol = perDayPng >= 0 ? cssVal("--gain", "#2f9e6b") : cssVal("--loss", "#e0402a");
      var chipBg = cssVal("--paper-2", "#faf7f0");
      var chipLine = cssVal("--line-soft", "#e8e2d5");

      var chipX = chipRows === 1 ? (pad + W - totalChipW) : (pad + 14);
      var chipY = chipRows === 1 ? (pad + 46 - chipH / 2) : (pad + 58);

      chips.forEach(function(c){
        ctx.beginPath();
        ctx.moveTo(chipX + chipR, chipY);
        ctx.arcTo(chipX + c.w, chipY, chipX + c.w, chipY + chipH, chipR);
        ctx.arcTo(chipX + c.w, chipY + chipH, chipX, chipY + chipH, chipR);
        ctx.arcTo(chipX, chipY + chipH, chipX, chipY, chipR);
        ctx.arcTo(chipX, chipY, chipX + c.w, chipY, chipR);
        ctx.closePath();
        ctx.fillStyle = chipBg;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = chipLine;
        ctx.stroke();

        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.font = "700 11.5px " + fontFamily;
        ctx.fillStyle = muted;
        ctx.fillText(c.label + " ", chipX + chipPadX, chipY + chipH / 2 + 0.5);
        ctx.font = "800 11.5px " + fontFamily;
        ctx.fillStyle = toneCol;
        ctx.fillText(c.val, chipX + chipPadX + c.labelW, chipY + chipH / 2 + 0.5);

        chipX += c.w + chipGap;
      });
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = "left";
      ctx.font = "600 13px " + fontFamily;

      ctx.drawImage(img, pad, pad + headH, W, H);

      canvas.toBlob(function(blob){
        URL.revokeObjectURL(url);
        if (!blob){ showToast("生成图片失败，请重试"); return; }
        var a = document.createElement("a");
        var d = new Date();
        var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
        a.download = "财富增长曲线_" + stamp + ".png";
        a.href = URL.createObjectURL(blob);
        document.body.appendChild(a);
        a.click();
        setTimeout(function(){ URL.revokeObjectURL(a.href); document.body.removeChild(a); }, 200);
        showToast("已下载曲线图片");
      }, "image/png");
    };
    img.onerror = function(){
      URL.revokeObjectURL(url);
      showToast("生成图片失败，请重试");
    };
    img.src = url;
  }

  document.getElementById("downloadBtn").addEventListener("click", exportChartPng);

  var toastTimer = 0;
  function showToast(msg){
    toastText.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toast.classList.remove("show"); }, 2200);
  }

  document.getElementById("applyCustom").addEventListener("click", function(){
    var m = parseInt(document.getElementById("monthsInput").value, 10);
    if (!isFinite(m) || m < 1) m = 1;
    if (m > 360) m = 360;
    closeDialog(document.getElementById("customDialog"));
    days = Math.round(m * MONTH_DAYS);
    rangeGroup.querySelectorAll("button").forEach(function(b){ b.classList.remove("active"); });
    var customBtn = rangeGroup.querySelector("[data-custom]");
    if (customBtn) customBtn.classList.add("active");
    stopGrowth();
    clearDirty();
    recompute(true);
  });

  document.querySelectorAll(".month-quick button").forEach(function(b){
    b.addEventListener("click", function(){
      document.getElementById("monthsInput").value = b.dataset.quick;
    });
  });

  document.getElementById("ownBtn").addEventListener("click", function(){
    state = clone(DEFAULT_STATE);
    shared = false;
    invalidateShareCache();
    sharedBanner.hidden = true;
    document.getElementById("brandName").textContent = "财富增长曲线";
    if (history.replaceState){
      try { history.replaceState(null, "", siteBaseUrl()); } catch (e){}
    }
    renderPanel();
    setDays(7305, true);
    showToast("已切换到你的数据");
  });

  /* Collapse / expand data panel */
  var panelTab = document.getElementById("panelTab");
  var panelCollapsed = false;
  function setCollapsed(collapsed){
    panelCollapsed = collapsed;
    appEl.classList.toggle("panel-collapsed", collapsed);
    hideTip();
    setTimeout(onResize, 360);
  }
  document.getElementById("panelClose").addEventListener("click", function(){ setCollapsed(true); });
  panelTab.addEventListener("click", function(){ setCollapsed(false); });
  if (regenBtn) regenBtn.addEventListener("click", regenerate);

  var resizeTimer = 0;
  function onResize(){
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function(){
      if (!series || series.empty) return;
      if (!growth.active) drawChart(lastProgress);
    }, 120);
  }
  if (window.ResizeObserver){
    new ResizeObserver(onResize).observe(chartBox);
  } else {
    window.addEventListener("resize", onResize);
  }

  function applyLoadedState(decoded, d){
    if (!(decoded && decoded.accounts && decoded.incomes && decoded.expenses && decoded.debts)) return false;
    if (Array.isArray(decoded.accounts)){
      decoded.accounts.forEach(function(a){
        if (typeof a.rate !== "number" || !isFinite(a.rate)) a.rate = 0;
      });
    }
    if (Array.isArray(decoded.debts)){
      decoded.debts.forEach(function(dbt){
        if (typeof dbt.months !== "number" || !isFinite(dbt.months)) dbt.months = 0;
        if (typeof dbt.payDay !== "number" || !isFinite(dbt.payDay)) dbt.payDay = 1;
      });
    }
    if (Array.isArray(decoded.incomes)){
      decoded.incomes.forEach(function(i){ delete i.day; });
    }
    state = decoded;
    shared = true;
    if (isFinite(d) && d > 0) days = d;
    return true;
  }

  /* Reads either a short backend-stored "?id=" link or a legacy fully-local
     "?s=" link. Returns a Promise that resolves once `state`/`days` are ready
     (or resolves immediately if there is nothing to load). */
  function loadFromUrl(){
    var q = new URLSearchParams(location.search);
    var n = q.get("n");
    if (n) nick = String(n).slice(0, 12);

    var id = q.get("id");
    if (id){
      return apiFetch("/share/" + encodeURIComponent(id), { method: "GET" }).then(function(data){
        var d = parseInt(q.get("d"), 10);
        var ok = applyLoadedState(data && data.state, (data && data.days) || d);
        if (!ok) showToast("分享内容已过期或不存在");
        return ok;
      }, function(){
        showToast("分享链接已过期或暂时无法访问");
        return false;
      });
    }

    var s = q.get("s");
    if (!s) return Promise.resolve(false);
    var decoded = decodeState(s);
    var d2 = parseInt(q.get("d"), 10);
    return Promise.resolve(applyLoadedState(decoded, d2));
  }

  /* ---------- Visitor counter: backend count with a local fallback ---------- */
  function initVisits(){
    var el = document.getElementById("visitNum");

    function animateTo(base){
      if (!isFinite(base)) base = 128734;
      var start = Math.max(0, base - 14);
      var t0 = performance.now();
      function roll(t){
        var p = Math.min(1, (t - t0) / 1100);
        var eased = 1 - Math.pow(1 - p, 3);
        var val = Math.round(start + (base - start) * eased);
        el.textContent = val.toLocaleString("zh-CN");
        if (p < 1) requestAnimationFrame(roll);
      }
      if (reduced){ el.textContent = base.toLocaleString("zh-CN"); }
      else requestAnimationFrame(roll);
    }

    function localFallback(){
      var base;
      try {
        var stored = localStorage.getItem("wealth_visits");
        base = stored ? (parseInt(stored, 10) || 0) + 1 : 128000 + Math.floor(Math.random() * 60000);
        localStorage.setItem("wealth_visits", String(base));
      } catch (e){ base = 128734; }
      animateTo(base);
    }

    apiFetch("/visit", { method: "POST" }).then(function(data){
      if (data && isFinite(data.total)) animateTo(data.total);
      else localFallback();
    }, localFallback);
  }

  function init(){
    renderPanel();
    loadFromUrl().then(function(){
      if (shared){
        renderPanel();
        sharedBanner.hidden = false;
        document.getElementById("brandName").textContent = nick ? (nick + " 的财富预测") : "好友的财富预测";
        var sb = sharedBanner.querySelector("span");
        if (sb && nick) sb.innerHTML = "这是 <b>" + esc(nick) + "</b> 分享的资产增长预测曲线";
      }
      rangeGroup.querySelectorAll("button").forEach(function(b){
        var bd = parseInt(b.dataset.days, 10);
        var isCustom = !!b.dataset.custom;
        if (isCustom){
          b.classList.toggle("active", ![91, 183, 365, 1096, 3650, 7305].includes(days));
        } else {
          b.classList.toggle("active", bd === days);
        }
      });
      recompute(true);
    });
    initVisits();
    requestAnimationFrame(tick);
  }

  init();
})();(function(){
  "use strict";

  var NS = "http://www.w3.org/2000/svg";
  var MONTH_DAYS = 30.44;
  var GROWTH_MS = 16000;

  /* ---------- Backend config & helpers ---------- */
  /* apiBase comes from the small inline <script> in index.html (window.__WEALTH_CONFIG__).
     It is not a secret — any visitor's browser can see it — it's just centralized here
     so it's easy to change without touching this file. An empty string disables the
     network calls and the app falls back to fully local behavior. */
  var CONFIG = window.__WEALTH_CONFIG__ || {};
  var API_BASE = (CONFIG.apiBase || "").replace(/\/+$/, "");

  function apiFetch(path, opts, timeoutMs){
    if (!API_BASE) return Promise.reject(new Error("no-api-base"));
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function(){ ctrl.abort(); }, timeoutMs || 6000) : null;
    var finalOpts = Object.assign({}, opts, ctrl ? { signal: ctrl.signal } : {});
    return fetch(API_BASE + path, finalOpts).then(function(res){
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error("http-" + res.status);
      return res.json();
    }, function(err){
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function icon(paths, stroke) {
    return '<svg class="od-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (stroke || 2) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }

  var DEFAULT_STATE = {
    accounts: [
      { name: "银行A", amount: 10000, rate: 2.0 },
      { name: "银行B", amount: 100, rate: 0.2 },
      { name: "余额宝", amount: 3000, rate: 1.02 }
    ],
    incomes: [
      { name: "工资", amount: 20000000 },
      { name: "分红", amount: 100 }
    ],
    expenses: [
      { name: "吃饭", amount: 2000 }
    ],
    debts: [
      { name: "房贷", amount: 5000, cycle: "month", months: 0, payDay: 10 },
      { name: "车贷", amount: 3000, cycle: "month", months: 0, payDay: 15 },
      { name: "花呗", amount: 1500, cycle: "once", date: "12-25" },
      { name: "信用卡A", amount: 100, cycle: "once", date: "01-02" }
    ]
  };

  var state = clone(DEFAULT_STATE);
  var days = 7305;
  var series = null;
  var shared = false;
  var nick = "";
  var lastProgress = 1;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var growth = { raf: 0, active: false };
  var live = { bal: 0, rDaily: 0, dailyFlow: 0, lastTs: 0, perSec: 0 };

  function clone(o){ return JSON.parse(JSON.stringify(o)); }
  function num(v){ var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function sum(arr, fn){ return arr.reduce(function(s, x){ return s + fn(x); }, 0); }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){ return { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]; }); }
  function addDays(d, n){ var x = new Date(d); x.setDate(x.getDate() + n); return x; }

  function fmtMoney(v, dp){
    dp = dp == null ? 2 : dp;
    return "¥" + Math.abs(v).toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function signedMoney(v, dp){
    dp = dp == null ? 0 : dp;
    var s = v > 0 ? "+" : (v < 0 ? "-" : "");
    return s + "¥" + Math.abs(v).toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function fmtShort(v){
    var abs = Math.abs(v);
    var sign = v < 0 ? "-" : "";
    if (abs >= 100000000){
      var yi = abs / 100000000;
      var sy = yi >= 100 ? yi.toFixed(0) : (yi >= 10 ? yi.toFixed(1) : yi.toFixed(2));
      sy = sy.replace(/\.0$/, "").replace(/(\.\d)0$/, "$1");
      return sign + sy + "亿";
    }
    if (abs >= 10000){
      var w = abs / 10000;
      var s = w >= 100 ? w.toFixed(0) : (w >= 10 ? w.toFixed(1) : w.toFixed(2));
      s = s.replace(/\.0$/, "").replace(/(\.\d)0$/, "$1");
      return sign + s + "万";
    }
    return sign + Math.round(abs).toLocaleString("zh-CN");
  }
  function fmtDate(dt, totalDays){
    if (totalDays > 365) return (dt.getFullYear() % 100) + "/" + (dt.getMonth() + 1);
    return (dt.getMonth() + 1) + "月";
  }

  function parseMonthDay(str){
    if (!str) return null;
    var m = /^\s*(\d{1,2})\s*[\-\/\.月]\s*(\d{1,2})\s*日?\s*$/.exec(str);
    if (!m) return null;
    var mo = parseInt(m[1], 10), d = parseInt(m[2], 10);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return { month: mo, day: d };
  }

  function accountDailyRate(ratePct){
    var r = num(ratePct);
    if (r < -99) r = -99;
    return r === 0 ? 0 : Math.pow(1 + r / 100, 1 / 365) - 1;
  }

  /* Pour cash into accounts in proportion to their current balance, so this
     month's savings also start compounding next day. Zero-balance fallback
     spreads evenly. */
  function addToAccounts(accounts, amount){
    if (!accounts.length || !amount) return;
    var totalBal = 0;
    for (var i = 0; i < accounts.length; i++) totalBal += accounts[i].bal;
    if (Math.abs(totalBal) < 1e-6){
      accounts[0].bal += amount;
      return;
    }
    for (var j = 0; j < accounts.length; j++){
      accounts[j].bal += amount * (accounts[j].bal / totalBal);
    }
  }

  function buildSeries(){
    var monthlyIncome = sum(state.incomes, function(i){ return num(i.amount); });
    var monthlyExpenseBase = sum(state.expenses, function(e){ return num(e.amount); });
    var monthlyDebtItems = state.debts.filter(function(d){ return d.cycle === "month"; });
    var monthlyDebt = sum(monthlyDebtItems, function(d){ return num(d.amount); });
    var monthlyNet = monthlyIncome - monthlyExpenseBase - monthlyDebt;

    /* Every yuan sits in an account, so the entire balance — old savings plus
       every paycheck, net of expenses — compounds every day. This is what bends
       the curve upward instead of drawing a straight line. */
    var accounts = state.accounts.map(function(a){
      var amount = num(a.amount);
      return { bal: amount, rDaily: accountDailyRate(a.rate) };
    });
    var initial = sum(accounts, function(a){ return a.bal; });

    var start = new Date();
    start.setHours(0, 0, 0, 0);
    var N = days;

    /* One-off debts (花呗 / 信用卡) fire once a year on their month-day. */
    var oneTimes = [];
    state.debts.forEach(function(d){
      if (d.cycle !== "once") return;
      var md = parseMonthDay(d.date);
      if (!md) return;
      var y = start.getFullYear();
      var cand = new Date(y, md.month - 1, md.day);
      if (cand < start) cand = new Date(y + 1, md.month - 1, md.day);
      for (var guard = 0; guard < 200; guard++){
        var off = Math.round((cand - start) / 86400000);
        if (off > N) break;
        if (off >= 0) oneTimes.push({ off: off, amount: num(d.amount) });
        cand = new Date(cand.getFullYear() + 1, md.month - 1, md.day);
      }
    });

    /* Monthly debts are deducted on their chosen repayment day each month. */
    var monthlyByDay = {};
    var monthlyDebtTotal = 0;
    monthlyDebtItems.forEach(function(d){
      var amt = num(d.amount);
      if (!amt) return;
      monthlyDebtTotal += amt;
      var term = num(d.months);
      var pd = Math.max(1, Math.min(31, Math.round(num(d.payDay) || 1)));
      var maxMonths = term > 0 ? term : Math.ceil(N / MONTH_DAYS) + 2;
      var paid = 0;
      for (var k = 0; k < maxMonths && (term <= 0 || paid < term); k++){
        var y = start.getFullYear();
        var mo = start.getMonth() + k;
        var lastDay = new Date(y, mo + 1, 0).getDate();
        var dt = new Date(y, mo, Math.min(pd, lastDay));
        var off = Math.round((dt - start) / 86400000);
        if (off < 0) continue;
        if (off > N) break;
        monthlyByDay[off] = (monthlyByDay[off] || 0) + amt;
        paid++;
      }
    });

    /* Bucket one-off debts by day for O(1) lookup while stepping. */
    var onceByDay = {};
    for (var oi = 0; oi < oneTimes.length; oi++){
      var od = oneTimes[oi].off;
      onceByDay[od] = (onceByDay[od] || 0) + oneTimes[oi].amount;
    }

    var pts = [];
    var dailyNet = (monthlyIncome - monthlyExpenseBase - monthlyDebtTotal) / MONTH_DAYS;
    var interestCum = 0;
    for (var day = 0; day <= N; day++){
      var date = addDays(start, day);
      if (day > 0){
        /* 1) compound yesterday's full end-of-day balance across every account */
        for (var ai = 0; ai < accounts.length; ai++){
          var g = accounts[ai].bal * accounts[ai].rDaily;
          accounts[ai].bal += g;
          interestCum += g;
        }
        /* 2) income & fixed expenses spread evenly across every day of the month,
              so the line stays smooth instead of jumping on payday */
        var inflow = monthlyIncome / MONTH_DAYS;
        var outflow = monthlyExpenseBase / MONTH_DAYS;
        addToAccounts(accounts, inflow - outflow);
        /* 3) monthly debts land on their repayment day; one-off debts on their date */
        if (monthlyByDay[day]) addToAccounts(accounts, -monthlyByDay[day]);
        if (onceByDay[day]) addToAccounts(accounts, -onceByDay[day]);
      }
      var total = 0;
      for (var bi = 0; bi < accounts.length; bi++) total += accounts[bi].bal;
      pts.push({ day: day, value: total, interest: interestCum, date: date });
    }

    /* Blended effective annual rate across accounts (disclosure figure). */
    var dailyGrowth0 = 0;
    for (var gi = 0; gi < accounts.length; gi++){
      dailyGrowth0 += num(state.accounts[gi].amount) * accounts[gi].rDaily;
    }
    var blendedRate = initial > 0.0001 ? (dailyGrowth0 / initial) * 365 * 100 : 0;

    var totalAbs = initial;
    totalAbs += sum(state.incomes, function(i){ return Math.abs(num(i.amount)); });
    totalAbs += sum(state.expenses, function(e){ return Math.abs(num(e.amount)); });
    totalAbs += sum(state.debts, function(d){ return Math.abs(num(d.amount)); });

    return {
      pts: pts, monthlyNet: monthlyNet, dailyNet: dailyNet, initial: initial,
      days: N, empty: totalAbs < 0.0001, blendedRate: blendedRate,
      interestCum: interestCum, oneTimes: oneTimes,
      accounts: state.accounts.map(function(a){
        return { amount: num(a.amount), rDaily: accountDailyRate(a.rate) };
      })
    };
  }

  function rangeName(d){
    if (d >= 7305) return "20 年";
    if (d >= 3650) return "10 年";
    if (d >= 1096) return "3 年";
    if (d >= 365) return "1 年";
    if (d >= 183) return "6 个月";
    if (d >= 91) return "3 个月";
    return Math.round(d / 30.44) + " 个月";
  }

  var heroInt = document.getElementById("heroInt");
  var heroFrac = document.getElementById("heroFrac");
  var statusPill = document.getElementById("statusPill");
  var statusText = document.getElementById("statusText");
  var heroRate = document.getElementById("heroRate");
  var chartSub = document.getElementById("chartSub");
  var chartStale = document.getElementById("chartStale");
  var chartBox = document.getElementById("chartBox");
  var svg = document.getElementById("chart");
  var chartEmpty = document.getElementById("chartEmpty");
  var chartTip = document.getElementById("chartTip");
  var tipDate = document.getElementById("tipDate");
  var tipVal = document.getElementById("tipVal");
  var tipSub = document.getElementById("tipSub");
  var tipInterest = document.getElementById("tipInterest");
  var panelScroll = document.getElementById("panelScroll");
  var rangeGroup = document.getElementById("rangeGroup");
  var completeBtn = document.getElementById("completeBtn");
  var sharedBanner = document.getElementById("sharedBanner");
  var toast = document.getElementById("toast");
  var toastText = document.getElementById("toastText");
  var appEl = document.getElementById("app");

  function setHeroNumber(v){
    var neg = v < 0;
    var parts = Math.abs(v).toFixed(3).split(".");
    var intStr = Number(parts[0]).toLocaleString("zh-CN");
    heroInt.textContent = (neg ? "-" : "") + intStr;
    heroFrac.textContent = "." + parts[1];
  }

  var rateBadge = document.getElementById("rateBadge");
  var rateVal = document.getElementById("rateVal");

  function updateHero(){
    var net = series.monthlyNet;
    var daily = series.dailyNet;
    var dailyGrowth = 0;
    for (var i = 0; i < series.accounts.length; i++){
      dailyGrowth += series.accounts[i].amount * series.accounts[i].rDaily;
    }
    var perSec = (dailyGrowth + daily) / 86400;

    live.bal = series.initial;
    live.accounts = series.accounts.map(function(a){ return { bal: a.amount, rDaily: a.rDaily }; });
    live.dailyFlow = daily;
    live.lastTs = performance.now();
    live.perSec = perSec;

    statusPill.classList.remove("gain", "loss", "flat");
    heroRate.classList.remove("gain", "loss");
    if (net > 0.0001){
      statusPill.classList.add("gain");
      statusText.textContent = "你正在赚钱";
      heroRate.classList.add("gain");
    } else if (net < -0.0001){
      statusPill.classList.add("loss");
      statusText.textContent = "你正在亏钱";
      heroRate.classList.add("loss");
    } else {
      statusPill.classList.add("flat");
      statusText.textContent = "收支平衡";
    }
    var sign = perSec > 0 ? "+" : (perSec < 0 ? "-" : "");
    heroRate.textContent = sign + "¥" + Math.abs(perSec).toFixed(4) + " / 秒";

    chartSub.textContent = "未来 " + rangeName(series.days);

    var ar = series.blendedRate || 0;
    rateVal.textContent = (Math.abs(ar) < 0.005 ? "0" : (Math.abs(ar) >= 100 ? ar.toFixed(0) : parseFloat(ar.toFixed(2)))) + "%";
    rateBadge.classList.toggle("loss", ar < 0);
  }

  function tick(){
    if (series){
      var now = performance.now();
      var dtSec = Math.max(0, (now - live.lastTs) / 1000);
      live.lastTs = now;
      var growthPart = 0;
      if (live.accounts){
        for (var i = 0; i < live.accounts.length; i++){
          var a = live.accounts[i];
          var g = a.bal * a.rDaily * (dtSec / 86400);
          a.bal += g;
          growthPart += g;
        }
        addToAccounts(live.accounts, live.dailyFlow * (dtSec / 86400));
      }
      live.bal += growthPart + live.dailyFlow * (dtSec / 86400);
      setHeroNumber(live.bal);
    }
    requestAnimationFrame(tick);
  }

  function svgEl(tag, attrs){
    var e = document.createElementNS(NS, tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  var chartFrame = null;

  function cssVal(name, fallback){
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e){ return fallback; }
  }

  function buildChart(){
    if (!series) return;
    chartFrame = null;
    var rect = chartBox.getBoundingClientRect();
    var W = Math.max(10, rect.width);
    var H = Math.max(10, rect.height);
    svg.replaceChildren();
    svg.setAttribute("width", W);
    svg.setAttribute("height", H);

    var pts = series.pts;
    var N = pts.length - 1;
    var vals = pts.map(function(p){ return p.value; });
    var lo = Math.min.apply(null, vals);
    var hi = Math.max.apply(null, vals);
    if (!isFinite(lo) || !isFinite(hi)){ lo = 0; hi = 1; }
    if (hi - lo < 1e-6){
      lo -= 100;
      hi += 100;
    }

    var narrow = W < 560;
    var P = { l: narrow ? 46 : 66, r: narrow ? 14 : 24, t: 16, b: narrow ? 28 : 34 };
    var plotW = W - P.l - P.r;
    var plotH = H - P.t - P.b;

    function xOf(d){ return P.l + (d / N) * plotW; }
    function yOf(v){ return P.t + (1 - (v - lo) / (hi - lo)) * plotH; }

    var gain = series.monthlyNet >= 0;
    var stroke = gain ? cssVal("--gain", "#0d8a63") : cssVal("--loss", "#cf3726");
    var gradId = gain ? "gradGain" : "gradLoss";
    var clipId = "revealClip";

    var defs = svgEl("defs");
    var grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": stroke, "stop-opacity": "0.18" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": stroke, "stop-opacity": "0" }));
    defs.appendChild(grad);

    var clip = svgEl("clipPath", { id: clipId });
    var clipRect = svgEl("rect", { x: P.l, y: P.t - 10, width: 0, height: plotH + 20 });
    clip.appendChild(clipRect);
    defs.appendChild(clip);
    svg.appendChild(defs);

    var gridG = svgEl("g");
    var TICKS = 4;
    for (var k = 0; k <= TICKS; k++){
      var gv = lo + (k / TICKS) * (hi - lo);
      var gy = yOf(gv);
      gridG.appendChild(svgEl("line", { x1: P.l, y1: gy, x2: W - P.r, y2: gy, stroke: "rgba(33,30,26,0.09)", "stroke-width": 1 }));
      var gt = svgEl("text", { x: P.l - 10, y: gy + 4, "text-anchor": "end", class: "axis-label" });
      gt.textContent = fmtShort(gv);
      gridG.appendChild(gt);
    }
    svg.appendChild(gridG);

    if (lo < 0 && hi > 0){
      var zy = yOf(0);
      svg.appendChild(svgEl("line", { x1: P.l, y1: zy, x2: W - P.r, y2: zy, stroke: "rgba(33,30,26,0.32)", "stroke-width": 1.2, "stroke-dasharray": "5 4" }));
    }

    var xG = svgEl("g");
    var XT = narrow ? 3 : 4;
    for (var kx = 0; kx <= XT; kx++){
      var dd = Math.round((kx / XT) * N);
      var xx = xOf(dd);
      var xt = svgEl("text", {
        x: xx,
        y: H - P.b + 20,
        "text-anchor": kx === 0 ? "start" : (kx === XT ? "end" : "middle"),
        class: "axis-label"
      });
      xt.textContent = fmtDate(pts[dd].date, series.days);
      xG.appendChild(xt);
    }
    svg.appendChild(xG);

    var dLine = "";
    for (var i = 0; i <= N; i++){
      dLine += (i === 0 ? "M" : "L") + xOf(pts[i].day).toFixed(1) + " " + yOf(pts[i].value).toFixed(1) + " ";
    }
    var baseY = P.t + plotH;
    var dArea = "M " + xOf(0).toFixed(1) + " " + baseY.toFixed(1) + " " + dLine.replace(/^M/, "L") + "L " + xOf(N).toFixed(1) + " " + baseY.toFixed(1) + " Z";

    var areaG = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    areaG.appendChild(svgEl("path", { d: dArea, fill: "url(#" + gradId + ")" }));
    svg.appendChild(areaG);

    var lineG = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    lineG.appendChild(svgEl("path", {
      d: dLine,
      fill: "none",
      stroke: stroke,
      "stroke-width": 2.6,
      "stroke-linejoin": "round",
      "stroke-linecap": "round"
    }));
    svg.appendChild(lineG);

    var dotG = svgEl("g");
    dotG.setAttribute("data-role", "head");
    dotG.appendChild(svgEl("circle", { cx: xOf(0), cy: yOf(pts[0].value), r: 11, fill: stroke, "fill-opacity": "0.16" }));
    dotG.appendChild(svgEl("circle", { cx: xOf(0), cy: yOf(pts[0].value), r: 4.5, fill: stroke, stroke: "#fff", "stroke-width": 1.5 }));
    svg.appendChild(dotG);

    var hoverG = svgEl("g", { opacity: "0" });
    var hoverVLine = svgEl("line", { y1: P.t, y2: P.t + plotH, stroke: "rgba(33,30,26,0.30)", "stroke-width": 1.2, "stroke-dasharray": "4 4" });
    var hoverHalo = svgEl("circle", { r: 11, fill: stroke, "fill-opacity": "0.16" });
    var hoverDot = svgEl("circle", { r: 4.8, fill: stroke, stroke: "#fff", "stroke-width": 2 });
    hoverG.appendChild(hoverVLine);
    hoverG.appendChild(hoverHalo);
    hoverG.appendChild(hoverDot);
    svg.appendChild(hoverG);

    chartFrame = {
      geom: { xOf: xOf, yOf: yOf, left: P.l, right: P.l + plotW, plotW: plotW, N: N, pts: pts, W: W, H: H },
      update: function(p){
        p = Math.min(1, Math.max(0, p == null ? 1 : p));
        clipRect.setAttribute("width", plotW * p);
        var fidx = p * N;
        var i0 = Math.floor(fidx);
        var i1 = Math.min(N, i0 + 1);
        var frac = fidx - i0;
        var vx = xOf(pts[i0].day) + (xOf(pts[i1].day) - xOf(pts[i0].day)) * frac;
        var vy = yOf(pts[i0].value) + (yOf(pts[i1].value) - yOf(pts[i0].value)) * frac;
        var circles = dotG.children;
        circles[0].setAttribute("cx", vx); circles[0].setAttribute("cy", vy);
        circles[1].setAttribute("cx", vx); circles[1].setAttribute("cy", vy);
        dotG.style.opacity = p <= 0.001 ? "0" : "1";
      },
      showHover: function(day){
        if (day == null){
          hoverG.setAttribute("opacity", "0");
          return;
        }
        var px = xOf(day);
        var py = yOf(pts[day].value);
        hoverVLine.setAttribute("x1", px);
        hoverVLine.setAttribute("x2", px);
        hoverVLine.setAttribute("y1", P.t);
        hoverVLine.setAttribute("y2", P.t + plotH);
        hoverHalo.setAttribute("cx", px); hoverHalo.setAttribute("cy", py);
        hoverDot.setAttribute("cx", px); hoverDot.setAttribute("cy", py);
        hoverG.setAttribute("opacity", "1");
        return { x: px, y: py };
      }
    };
  }

  function drawChart(progress){
    if (!series) return;
    buildChart();
    if (chartFrame) chartFrame.update(progress == null ? 1 : progress);
    lastProgress = progress == null ? 1 : progress;
    hideTip();
  }

  /* ---------- Hover readout ---------- */
  function fmtTipDate(dt){
    var y = dt.getFullYear();
    var m = dt.getMonth() + 1;
    var d = dt.getDate();
    return y + " 年 " + m + " 月 " + d + " 日";
  }

  function hideTip(){
    chartTip.classList.remove("show");
  }

  function showTipAt(day){
    if (!series || !chartFrame || series.empty){ hideTip(); return; }
    var N = series.days;
    var maxDay = growth.active ? Math.floor(lastProgress * N) : N;
    if (maxDay < 1){ hideTip(); return; }
    day = Math.max(0, Math.min(maxDay, Math.round(day)));
    var pt = series.pts[day];
    if (!pt) { hideTip(); return; }

    var pos = chartFrame.showHover(day);
    if (!pos) { hideTip(); return; }

    var rect = chartBox.getBoundingClientRect();
    var vs = series.initial;
    var diff = pt.value - vs;

    tipDate.textContent = fmtTipDate(pt.date, N);
    tipVal.textContent = (pt.value < 0 ? "-" : "") + fmtMoney(pt.value, 0);
    tipVal.classList.remove("gain", "loss");
    if (pt.value > vs) tipVal.classList.add("gain");
    else if (pt.value < vs) tipVal.classList.add("loss");
    tipSub.textContent = (day === 0 ? "起始净资产" : "较起始 " + signedMoney(diff, 0));
    tipSub.classList.remove("gain", "loss");
    if (diff > 0) tipSub.classList.add("gain");
    else if (diff < 0) tipSub.classList.add("loss");
    if (tipInterest){
      tipInterest.textContent = "累计利息 +" + fmtMoney(Math.max(0, pt.interest), 0);
      tipInterest.hidden = day === 0;
    }

    chartTip.classList.add("show");
    var gap = 14;
    var tipW = chartTip.offsetWidth || 150;
    var tipH = chartTip.offsetHeight || 74;
    var tx = Math.min(Math.max(pos.x, tipW / 2 + 8), rect.width - tipW / 2 - 8);
    var above = pos.y - tipH - gap >= 4;
    var ty = above ? pos.y - tipH - gap : pos.y + gap;
    if (!above && ty + tipH > rect.height - 4){
      ty = Math.max(4, Math.min(pos.y - tipH - gap, rect.height - tipH - 4));
    }
    chartTip.style.left = tx + "px";
    chartTip.style.top = ty + "px";
  }

  function dayFromClientX(clientX){
    if (!chartFrame) return null;
    var rect = chartBox.getBoundingClientRect();
    var x = clientX - rect.left;
    var g = chartFrame.geom;
    if (x < g.left - 8 || x > g.right + 8) return null;
    var t = (x - g.left) / g.plotW;
    t = Math.max(0, Math.min(1, t));
    return Math.round(t * g.N);
  }

  chartBox.addEventListener("pointermove", function(e){
    if (!series || !chartFrame || series.empty) return;
    if (e.pointerType === "touch"){
      chartBox.classList.add("touching");
    }
    var day = dayFromClientX(e.clientX);
    if (day == null){ hideTip(); if (chartFrame) chartFrame.showHover(null); return; }
    showTipAt(day);
  });
  chartBox.addEventListener("pointerleave", function(){
    chartBox.classList.remove("touching");
    hideTip();
    if (chartFrame) chartFrame.showHover(null);
  });
  chartBox.addEventListener("pointerdown", function(e){
    if (e.pointerType === "touch"){
      var day = dayFromClientX(e.clientX);
      if (day != null) showTipAt(day);
    }
  });

  /* Keyboard readout */
  var kbDay = null;
  var chartA11y = document.getElementById("chartA11y");
  chartBox.addEventListener("focus", function(){
    if (!series || series.empty) return;
    kbDay = Math.round(series.days * (lastProgress || 1));
    showTipAt(kbDay);
    announceDay(kbDay);
  });
  chartBox.addEventListener("blur", function(){
    kbDay = null;
    hideTip();
    if (chartFrame) chartFrame.showHover(null);
  });
  chartBox.addEventListener("keydown", function(e){
    if (!series || series.empty) return;
    var step = e.shiftKey ? 30 : 1;
    var maxDay = Math.round(series.days * (lastProgress || 1));
    if (e.key === "ArrowLeft" || e.key === "ArrowRight"){
      e.preventDefault();
      kbDay = Math.max(0, Math.min(maxDay, (kbDay == null ? maxDay : kbDay) + (e.key === "ArrowRight" ? step : -step)));
      showTipAt(kbDay);
      announceDay(kbDay);
    } else if (e.key === "Home"){
      e.preventDefault();
      kbDay = 0; showTipAt(0); announceDay(0);
    } else if (e.key === "End"){
      e.preventDefault();
      kbDay = maxDay; showTipAt(maxDay); announceDay(maxDay);
    } else if (e.key === "Escape"){
      hideTip();
    }
  });
  function announceDay(day){
    if (!series || !chartA11y) return;
    var pt = series.pts[day];
    if (!pt) return;
    chartA11y.textContent = fmtTipDate(pt.date, series.days) + "，净资产 " + fmtMoney(pt.value, 0);
  }

  function stopGrowth(){ if (growth.raf) cancelAnimationFrame(growth.raf); growth.raf = 0; growth.active = false; }

  function smoothstep(p){ return p * p * (3 - 2 * p); }

  function startGrowth(duration){
    stopGrowth();
    if (duration <= 0 || reduced){ drawChart(1); return; }
    buildChart();
    if (!chartFrame) return;
    growth.active = true;
    completeBtn.classList.remove("done");
    var t0 = performance.now();
    function frame(t){
      var p = Math.min(1, (t - t0) / duration);
      var eased = smoothstep(p);
      chartFrame.update(eased);
      lastProgress = eased;
      if (p < 1) growth.raf = requestAnimationFrame(frame);
      else { growth.raf = 0; growth.active = false; }
    }
    growth.raf = requestAnimationFrame(frame);
  }

  function recompute(play){
    series = buildSeries();
    updateHero();
    if (series.empty){
      chartFrame = null;
      svg.replaceChildren();
      hideTip();
      chartEmpty.hidden = false;
      return;
    }
    chartEmpty.hidden = true;
    if (play) startGrowth(GROWTH_MS);
    else drawChart(1);
  }

  /* Edits mark the curve as stale; the user regenerates explicitly. */
  var dirty = false;
  var regenBtn = document.getElementById("regenBtn");
  var regenLabel = document.getElementById("regenLabel");

  function markDirty(){
    dirty = true;
    regenBtn.classList.add("is-dirty");
    regenLabel.textContent = "生成新曲线";
    if (chartStale) chartStale.hidden = false;
    invalidateShareCache();
  }
  function clearDirty(){
    dirty = false;
    regenBtn.classList.remove("is-dirty");
    regenLabel.textContent = "重新生成";
    if (chartStale) chartStale.hidden = true;
  }

  function regenerate(){
    clearDirty();
    hideTip();
    stopGrowth();
    recompute(true);
    showToast("已按最新数据生成预测曲线");
  }

  var GROUPS = [
    { key: "accounts", title: "资产账户", hint: "存量资金 · 年化复利", sumTone: "neutral", add: "添加账户" },
    { key: "incomes", title: "收入", hint: "每月进账", sumTone: "gain", add: "添加收入" },
    { key: "expenses", title: "固定支出", hint: "每月支出", sumTone: "loss", add: "添加支出" },
    { key: "debts", title: "负债 / 还款", hint: "月供或一次性", sumTone: "loss", add: "添加负债", debt: true }
  ];

  function groupSum(key){
    var arr = state[key];
    return sum(arr, function(x){ return num(x.amount); });
  }

  function rowMoney(group, idx, amount){
    return '<div class="cell-money"><span class="cur">¥</span>' +
      '<input type="number" inputmode="decimal" data-field="amount" data-group="' + group + '" data-index="' + idx + '" value="' + esc(amount) + '" aria-label="金额"></div>';
  }

  function renderPanel(){
    var html = "";

    GROUPS.forEach(function(g){
      var arr = state[g.key];
      var total = groupSum(g.key);
      var sumClass = "";
      if (g.key === "incomes") sumClass = total > 0 ? "gain" : "";
      else if (g.key === "expenses" || g.key === "debts") sumClass = total > 0 ? "loss" : "";
      html += '<section class="group">';
      html += '<div class="group-head"><div class="group-title">' + esc(g.title) +
        ' <span class="group-hint">' + esc(g.hint) + '</span></div>' +
        '<span class="group-sum ' + sumClass + '">' + fmtMoney(total, 0) + '</span></div>';
      html += '<div class="rows">';

      arr.forEach(function(item, idx){
        if (g.debt){
          var isOnce = item.cycle === "once";
          html += '<div class="row">' +
            '<div class="row-main">' +
              '<input class="cell name" type="text" data-field="name" data-group="debts" data-index="' + idx + '" value="' + esc(item.name) + '" aria-label="负债名称">' +
              rowMoney("debts", idx, item.amount) +
              '<button class="row-del" type="button" data-del="debts" data-index="' + idx + '" aria-label="删除该负债">×</button>' +
            '</div>' +
            '<div class="row-meta debt-meta">' +
              '<span class="meta-label">类型</span>' +
              '<select class="cycle" data-field="cycle" data-group="debts" data-index="' + idx + '" aria-label="还款方式">' +
                '<option value="month"' + (item.cycle === "month" ? " selected" : "") + '>每月还</option>' +
                '<option value="once"' + (isOnce ? " selected" : "") + '>一次性</option>' +
              '</select>' +
              '<input class="date-input" type="text" ' + (isOnce ? "" : "hidden ") +
                'data-field="date" data-group="debts" data-index="' + idx + '" value="' + esc(item.date || "") + '" placeholder="MM-DD" aria-label="还款日期 月-日">' +
              '<span class="meta-label term-wrap day-wrap" ' + (isOnce ? "hidden" : "") + '>每月</span>' +
              '<input class="term-input term-wrap day-wrap" type="number" min="1" max="31" step="1" ' + (isOnce ? "hidden " : "") +
                'data-field="payDay" data-group="debts" data-index="' + idx + '" value="' + esc(item.payDay || 1) + '" placeholder="1" title="每月还款日（1-31）" aria-label="每月还款日">' +
              '<span class="meta-label term-wrap day-wrap" ' + (isOnce ? "hidden" : "") + '>号 · 共</span>' +
              '<input class="term-input term-wrap" type="number" min="0" step="1" ' + (isOnce ? "hidden " : "") +
                'data-field="months" data-group="debts" data-index="' + idx + '" value="' + esc(item.months || 0) + '" placeholder="0" title="还款期数，0 表示长期每月还款" aria-label="还款期数（月），0 表示长期每月还款">' +
              '<span class="meta-label term-wrap" ' + (isOnce ? "hidden" : "") + ' title="0 表示长期每月还款">期</span>' +
            '</div>' +
          '</div>';
        } else {
          html += '<div class="row"><div class="row-main">' +
            '<input class="cell name" type="text" data-field="name" data-group="' + g.key + '" data-index="' + idx + '" value="' + esc(item.name) + '" aria-label="名称">' +
            rowMoney(g.key, idx, item.amount) +
            '<button class="row-del" type="button" data-del="' + g.key + '" data-index="' + idx + '" aria-label="删除">×</button>' +
          '</div>';
          if (g.key === "accounts"){
            html += '<div class="row-meta">' +
              '<span class="meta-label">年化收益率</span>' +
              '<div class="rate-mini">' +
                '<input type="number" inputmode="decimal" step="0.01" ' +
                  'data-field="rate" data-group="accounts" data-index="' + idx + '" ' +
                  'value="' + esc(item.rate == null ? 0 : item.rate) + '" aria-label="年化收益率 百分比">' +
                '<span class="rate-mini-pct">%</span>' +
              '</div>' +
              '<span class="meta-label rate-hint">按日复利</span>' +
            '</div>';
          } else if (g.key === "incomes"){
            html += '<div class="row-meta">' +
              '<span class="meta-label rate-hint">按月平均到每天</span>' +
            '</div>';
          }
          html += '</div>';
        }
      });

      html += '</div>';
      html += '<button class="add-btn" type="button" data-add="' + g.key + '">' +
        icon('<path d="M12 5v14"/><path d="M5 12h14"/>', 2) + esc(g.add) + '</button>';
      html += '</section>';
    });
    panelScroll.innerHTML = html;
  }

  function newItem(key){
    if (key === "debts") return { name: "新负债", amount: 0, cycle: "month", months: 0, payDay: 1 };
    if (key === "accounts") return { name: "新账户", amount: 0, rate: 0 };
    if (key === "incomes") return { name: "新收入", amount: 0 };
    return { name: "新支出", amount: 0 };
  }

  function isValidDate(v){ return parseMonthDay(v) !== null || !v; }

  panelScroll.addEventListener("input", function(e){
    var el = e.target;
    if (el.matches(".date-input")){
      el.classList.toggle("invalid", !!el.value && !isValidDate(el.value));
    }
    if (!el.matches("[data-field]")) return;
    var group = el.dataset.group;
    var idx = parseInt(el.dataset.index, 10);
    var field = el.dataset.field;
    if (!state[group] || !state[group][idx]) return;
    var val = el.value;
    if (field === "amount") val = num(val);
    if (field === "rate") val = num(val);
    if (field === "months") val = Math.max(0, Math.round(num(val)));
    if (field === "payDay") val = Math.max(1, Math.min(31, Math.round(num(val) || 1)));
    state[group][idx][field] = val;

    if (field === "cycle"){
      var dateInput = el.closest(".row").querySelector(".date-input");
      var isOnceNow = val === "once";
      if (dateInput){
        dateInput.hidden = !isOnceNow;
        if (isOnceNow && !dateInput.value) dateInput.value = "12-25";
        if (isOnceNow && !state[group][idx].date) state[group][idx].date = dateInput.value;
      }
      el.closest(".row").querySelectorAll(".term-wrap").forEach(function(ti){ ti.hidden = isOnceNow; });
      if (!isOnceNow && !state[group][idx].months) state[group][idx].months = 0;
    }
    if (field === "amount" || field === "rate" || field === "cycle" || field === "date" || field === "months" || field === "payDay"){
      updateGroupSums();
      markDirty();
    }
  });

  panelScroll.addEventListener("change", function(e){
    if (e.target.matches("select[data-field=cycle]")){
      var group = e.target.dataset.group;
      var idx = parseInt(e.target.dataset.index, 10);
      var dateInput = e.target.closest(".row").querySelector(".date-input");
      var isOnce = e.target.value === "once";
      if (dateInput){
        dateInput.hidden = !isOnce;
        if (isOnce && !dateInput.value){
          dateInput.value = state[group][idx].date || "12-25";
          state[group][idx].date = dateInput.value;
        }
      }
      e.target.closest(".row").querySelectorAll(".term-wrap").forEach(function(ti){ ti.hidden = isOnce; });
      markDirty();
    }
  });

  panelScroll.addEventListener("click", function(e){
    var del = e.target.closest("[data-del]");
    if (del){
      var key = del.dataset.del;
      var idx = parseInt(del.dataset.index, 10);
      state[key].splice(idx, 1);
      renderPanel();
      markDirty();
      return;
    }
    var add = e.target.closest("[data-add]");
    if (add){
      var key2 = add.dataset.add;
      state[key2].push(newItem(key2));
      renderPanel();
      markDirty();
      var rows = panelScroll.querySelector('[data-add="' + key2 + '"]');
      if (rows) rows.focus();
    }
  });

  function updateGroupSums(){
    GROUPS.forEach(function(g){
      var section = panelScroll.querySelector('[data-add="' + g.key + '"]');
      if (!section) return;
      var head = section.closest(".group").querySelector(".group-sum");
      if (!head) return;
      var total = groupSum(g.key);
      head.textContent = fmtMoney(total, 0);
      head.classList.remove("gain", "loss");
      if (g.key === "incomes" && total > 0) head.classList.add("gain");
      if ((g.key === "expenses" || g.key === "debts") && total > 0) head.classList.add("loss");
    });
  }

  function setDays(d, play){
    days = d;
    rangeGroup.querySelectorAll("button").forEach(function(b){
      b.classList.toggle("active", parseInt(b.dataset.days, 10) === d);
    });
    stopGrowth();
    clearDirty();
    recompute(play !== false);
  }

  rangeGroup.addEventListener("click", function(e){
    var btn = e.target.closest("button");
    if (!btn) return;
    if (btn.dataset.custom){
      document.getElementById("monthsInput").value = Math.max(1, Math.round(days / MONTH_DAYS));
      openDialog("customDialog");
      return;
    }
    var d = parseInt(btn.dataset.days, 10);
    if (d) setDays(d, true);
  });

  completeBtn.addEventListener("click", function(){
    stopGrowth();
    if (dirty){
      clearDirty();
      hideTip();
      recompute(false);
    } else {
      drawChart(1);
    }
    completeBtn.classList.add("done");
    setTimeout(function(){ completeBtn.classList.remove("done"); }, 900);
  });

  function openDialog(id){
    var dlg = document.getElementById(id);
    if (!dlg) return;
    if (id === "shareDialog"){
      document.getElementById("nickInput").value = nick;
      renderShareStats();
      refreshShareLink();
    }
    if (id === "customDialog"){
      document.getElementById("monthsInput").value = Math.max(1, Math.round(days / MONTH_DAYS));
    }
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
  }
  function closeDialog(dlg){
    if (!dlg) return;
    if (typeof dlg.close === "function" && dlg.open) dlg.close();
    else dlg.removeAttribute("open");
  }

  document.querySelectorAll("[data-close]").forEach(function(btn){
    btn.addEventListener("click", function(){ closeDialog(document.getElementById(btn.dataset.close)); });
  });
  ["shareDialog", "customDialog"].forEach(function(id){
    var dlg = document.getElementById(id);
    if (!dlg) return;
    dlg.addEventListener("click", function(e){ if (e.target === dlg) closeDialog(dlg); });
  });

  document.getElementById("shareBtn").addEventListener("click", function(){ openDialog("shareDialog"); });
  /* "使用帮助" is now a plain link to about.html#how-to-use (see index.html) —
     no JS needed here anymore. */

  document.getElementById("nickInput").addEventListener("input", function(){
    nick = this.value.trim().slice(0, 12);
    /* Nickname is only ever appended to the URL on the client, never part of the
       stored share record, so changing it never needs a new backend round trip. */
    var urlInput = document.getElementById("shareUrl");
    if (urlInput.value && !urlInput.classList.contains("is-loading")){
      urlInput.value = appendNick(shareCache.url);
    }
  });

  /* ---------- Share link: short backend-stored id, with local fallback ---------- */
  var shareCache = { key: "", id: "", url: "" };

  function shareStateKey(){
    return JSON.stringify({ s: state, d: days });
  }

  function invalidateShareCache(){
    shareCache = { key: "", id: "", url: "" };
  }

  function encodeState(s){
    try {
      return btoa(unescape(encodeURIComponent(JSON.stringify(s)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    } catch (e){ return ""; }
  }
  function decodeState(str){
    try {
      var s = str.replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      return JSON.parse(decodeURIComponent(escape(atob(s))));
    } catch (e){ return null; }
  }

  function siteBaseUrl(){
    return location.href.split("?")[0].split("#")[0];
  }

  function appendNick(url){
    return nick ? (url + (url.indexOf("?") >= 0 ? "&" : "?") + "n=" + encodeURIComponent(nick)) : url;
  }

  /* Tries the backend first (short "?id=" link); if it's unreachable or not
     configured, falls back to encoding the whole state into the URL ("?s="),
     which still works end-to-end with zero backend involvement. */
  function createShareLink(){
    var key = shareStateKey();
    if (shareCache.key === key && shareCache.url) return Promise.resolve(shareCache.url);
    return apiFetch("/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: state, days: days })
    }).then(function(data){
      if (!data || !data.id) throw new Error("bad-response");
      var url = siteBaseUrl() + "?id=" + encodeURIComponent(data.id);
      shareCache = { key: key, id: data.id, url: url };
      return url;
    }, function(){
      var url = siteBaseUrl() + "?s=" + encodeState(state) + "&d=" + days;
      shareCache = { key: key, id: "", url: url };
      return url;
    });
  }

  function refreshShareLink(){
    var input = document.getElementById("shareUrl");
    var copyBtn = document.getElementById("copyBtn");
    input.classList.add("is-loading");
    input.value = "正在生成分享链接…";
    if (copyBtn) copyBtn.disabled = true;
    createShareLink().then(function(url){
      input.classList.remove("is-loading");
      input.value = appendNick(url);
      if (copyBtn) copyBtn.disabled = false;
    });
  }

  function renderShareStats(){
    var el = document.getElementById("shareStats");
    if (!el) return;
    if (!series || series.empty){
      el.textContent = "对方打开链接即可查看你的资产曲线。";
      return;
    }
    var end = series.pts.length ? series.pts[series.pts.length - 1].value : series.initial;
    el.textContent =
      "起始净资产 " + fmtMoney(series.initial, 0) +
      " · 预测 " + rangeName(series.days) +
      " · 期末约 " + fmtMoney(end, 0);
  }

  function copyText(text){
    if (navigator.clipboard && navigator.clipboard.writeText){
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function(resolve, reject){
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); resolve(); }
      catch (e){ reject(e); }
      finally { document.body.removeChild(ta); }
    });
  }

  document.getElementById("copyBtn").addEventListener("click", function(){
    var url = document.getElementById("shareUrl").value;
    copyText(url).then(function(){
      showToast("已复制分享链接");
    }).catch(function(){
      var input = document.getElementById("shareUrl");
      input.select();
      showToast("请手动复制链接");
    });
  });

  /* ---------- Download the curve as a PNG ---------- */
  function exportChartPng(){
    if (!series || series.empty || !chartFrame){
      showToast("暂无可下载的曲线");
      return;
    }
    var g = chartFrame.geom;
    var W = g.W, H = g.H;
    var clone = svg.cloneNode(true);
    var revRect = clone.querySelector("clipPath rect");
    if (revRect) revRect.setAttribute("width", g.plotW);
    var srcNodes = svg.querySelectorAll("*");
    var dstNodes = clone.querySelectorAll("*");
    for (var i = 0; i < srcNodes.length; i++){
      var cs = window.getComputedStyle(srcNodes[i]);
      var st = dstNodes[i].style;
      if (cs.fill && cs.fill.indexOf("url(") !== 0) st.fill = cs.fill;
      if (cs.stroke && cs.stroke.indexOf("url(") !== 0) st.stroke = cs.stroke;
      st.strokeWidth = cs.strokeWidth;
      if (cs.strokeDasharray && cs.strokeDasharray !== "none") st.strokeDasharray = cs.strokeDasharray;
      st.strokeLinecap = cs.strokeLinecap;
      st.strokeLinejoin = cs.strokeLinejoin;
      st.fontFamily = cs.fontFamily;
      st.fontSize = cs.fontSize;
      st.fontWeight = cs.fontWeight;
      st.opacity = cs.opacity;
    }
    clone.setAttribute("width", W);
    clone.setAttribute("height", H);
    clone.setAttribute("xmlns", NS);
    var hoverClone = clone.querySelector("g[opacity='0']");
    if (hoverClone) hoverClone.remove();
    var headClone = clone.querySelector("g[data-role='head']");
    if (headClone){
      headClone.style.opacity = 1;
      var hc = headClone.children;
      if (hc[0]){ hc[0].setAttribute("cx", g.xOf(g.N)); hc[0].setAttribute("cy", g.yOf(series.pts[g.N].value)); }
      if (hc[1]){ hc[1].setAttribute("cx", g.xOf(g.N)); hc[1].setAttribute("cy", g.yOf(series.pts[g.N].value)); }
    }
    var svgData = new XMLSerializer().serializeToString(clone);
    var svgBlob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
    var url = URL.createObjectURL(svgBlob);
    var img = new Image();
    img.onload = function(){
      var dpr = 2;
      var pad = 26;
      var fontFamily = cssVal("--font-sans", "sans-serif");

      var endVal = series.pts.length ? series.pts[series.pts.length - 1].value : series.initial;
      var perDayPng = series.days > 0 ? (endVal - series.initial) / series.days : 0;
      var perMonthPng = perDayPng * 30.44;
      var perYearPng = perDayPng * 365;

      var chipH = 26, chipPadX = 10, chipGap = 7, chipR = 13;
      var chips = [
        { label: "每天", val: signedMoney(perDayPng, Math.abs(perDayPng) < 100 ? 1 : 0) },
        { label: "每月", val: signedMoney(perMonthPng, Math.abs(perMonthPng) < 100 ? 1 : 0) },
        { label: "每年", val: signedMoney(perYearPng, Math.abs(perYearPng) < 100 ? 1 : 0) }
      ];
      var measure = document.createElement("canvas").getContext("2d");
      measure.font = "700 11.5px " + fontFamily;
      chips.forEach(function(c){
        c.labelW = measure.measureText(c.label + " ").width;
        measure.font = "800 11.5px " + fontFamily;
        c.valW = measure.measureText(c.val).width;
        c.w = chipPadX * 2 + c.labelW + c.valW;
        measure.font = "700 11.5px " + fontFamily;
      });
      var totalChipW = chips.reduce(function(s, c){ return s + c.w; }, 0) + chipGap * (chips.length - 1);
      var subText = "未来 " + rangeName(series.days) + " · 期末约 " + fmtMoney(endVal, 0);
      measure.font = "600 13px " + fontFamily;
      var subW = measure.measureText(subText).width;
      var chipRows = (pad + 14 + subW + 18 + totalChipW <= pad + W - 14) ? 1 : 2;
      var headH = chipRows === 1 ? 72 : 104;

      var cw = W + pad * 2;
      var ch = H + pad * 2 + headH;
      var canvas = document.createElement("canvas");
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      var ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);

      var paper = cssVal("--paper", "#f3efe6");
      var ink = cssVal("--ink", "#211e1a");
      var muted = cssVal("--muted", "#877f72");
      var card = cssVal("--card", "#ffffff");
      var accent = cssVal("--accent", "#e0402a");

      ctx.fillStyle = paper;
      ctx.fillRect(0, 0, cw, ch);

      var r = 16;
      var x0 = pad - 14, y0 = pad - 14, wC = cw - (pad - 14) * 2, hC = ch - (pad - 14) * 2;
      ctx.beginPath();
      ctx.moveTo(x0 + r, y0);
      ctx.arcTo(x0 + wC, y0, x0 + wC, y0 + hC, r);
      ctx.arcTo(x0 + wC, y0 + hC, x0, y0 + hC, r);
      ctx.arcTo(x0, y0 + hC, x0, y0, r);
      ctx.arcTo(x0, y0, x0 + wC, y0, r);
      ctx.closePath();
      ctx.fillStyle = card;
      ctx.fill();

      ctx.fillStyle = accent;
      ctx.fillRect(pad, pad + 2, 4, 22);

      ctx.fillStyle = ink;
      ctx.font = "800 21px " + fontFamily;
      ctx.textBaseline = "alphabetic";
      ctx.fillText("资产曲线", pad + 14, pad + 22);

      ctx.fillStyle = muted;
      ctx.font = "600 13px " + fontFamily;
      ctx.fillText(subText, pad + 14, pad + 46);

      var toneCol = perDayPng >= 0 ? cssVal("--gain", "#2f9e6b") : cssVal("--loss", "#e0402a");
      var chipBg = cssVal("--paper-2", "#faf7f0");
      var chipLine = cssVal("--line-soft", "#e8e2d5");

      var chipX = chipRows === 1 ? (pad + W - totalChipW) : (pad + 14);
      var chipY = chipRows === 1 ? (pad + 46 - chipH / 2) : (pad + 58);

      chips.forEach(function(c){
        ctx.beginPath();
        ctx.moveTo(chipX + chipR, chipY);
        ctx.arcTo(chipX + c.w, chipY, chipX + c.w, chipY + chipH, chipR);
        ctx.arcTo(chipX + c.w, chipY + chipH, chipX, chipY + chipH, chipR);
        ctx.arcTo(chipX, chipY + chipH, chipX, chipY, chipR);
        ctx.arcTo(chipX, chipY, chipX + c.w, chipY, chipR);
        ctx.closePath();
        ctx.fillStyle = chipBg;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = chipLine;
        ctx.stroke();

        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.font = "700 11.5px " + fontFamily;
        ctx.fillStyle = muted;
        ctx.fillText(c.label + " ", chipX + chipPadX, chipY + chipH / 2 + 0.5);
        ctx.font = "800 11.5px " + fontFamily;
        ctx.fillStyle = toneCol;
        ctx.fillText(c.val, chipX + chipPadX + c.labelW, chipY + chipH / 2 + 0.5);

        chipX += c.w + chipGap;
      });
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = "left";
      ctx.font = "600 13px " + fontFamily;

      ctx.drawImage(img, pad, pad + headH, W, H);

      canvas.toBlob(function(blob){
        URL.revokeObjectURL(url);
        if (!blob){ showToast("生成图片失败，请重试"); return; }
        var a = document.createElement("a");
        var d = new Date();
        var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
        a.download = "财富增长曲线_" + stamp + ".png";
        a.href = URL.createObjectURL(blob);
        document.body.appendChild(a);
        a.click();
        setTimeout(function(){ URL.revokeObjectURL(a.href); document.body.removeChild(a); }, 200);
        showToast("已下载曲线图片");
      }, "image/png");
    };
    img.onerror = function(){
      URL.revokeObjectURL(url);
      showToast("生成图片失败，请重试");
    };
    img.src = url;
  }

  document.getElementById("downloadBtn").addEventListener("click", exportChartPng);

  var toastTimer = 0;
  function showToast(msg){
    toastText.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toast.classList.remove("show"); }, 2200);
  }

  document.getElementById("applyCustom").addEventListener("click", function(){
    var m = parseInt(document.getElementById("monthsInput").value, 10);
    if (!isFinite(m) || m < 1) m = 1;
    if (m > 360) m = 360;
    closeDialog(document.getElementById("customDialog"));
    days = Math.round(m * MONTH_DAYS);
    rangeGroup.querySelectorAll("button").forEach(function(b){ b.classList.remove("active"); });
    var customBtn = rangeGroup.querySelector("[data-custom]");
    if (customBtn) customBtn.classList.add("active");
    stopGrowth();
    clearDirty();
    recompute(true);
  });

  document.querySelectorAll(".month-quick button").forEach(function(b){
    b.addEventListener("click", function(){
      document.getElementById("monthsInput").value = b.dataset.quick;
    });
  });

  document.getElementById("ownBtn").addEventListener("click", function(){
    state = clone(DEFAULT_STATE);
    shared = false;
    invalidateShareCache();
    sharedBanner.hidden = true;
    document.getElementById("brandName").textContent = "财富增长曲线";
    if (history.replaceState){
      try { history.replaceState(null, "", siteBaseUrl()); } catch (e){}
    }
    renderPanel();
    setDays(7305, true);
    showToast("已切换到你的数据");
  });

  /* Collapse / expand data panel */
  var panelTab = document.getElementById("panelTab");
  var panelCollapsed = false;
  function setCollapsed(collapsed){
    panelCollapsed = collapsed;
    appEl.classList.toggle("panel-collapsed", collapsed);
    hideTip();
    setTimeout(onResize, 360);
  }
  document.getElementById("panelClose").addEventListener("click", function(){ setCollapsed(true); });
  panelTab.addEventListener("click", function(){ setCollapsed(false); });
  if (regenBtn) regenBtn.addEventListener("click", regenerate);

  var resizeTimer = 0;
  function onResize(){
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function(){
      if (!series || series.empty) return;
      if (!growth.active) drawChart(lastProgress);
    }, 120);
  }
  if (window.ResizeObserver){
    new ResizeObserver(onResize).observe(chartBox);
  } else {
    window.addEventListener("resize", onResize);
  }

  function applyLoadedState(decoded, d){
    if (!(decoded && decoded.accounts && decoded.incomes && decoded.expenses && decoded.debts)) return false;
    if (Array.isArray(decoded.accounts)){
      decoded.accounts.forEach(function(a){
        if (typeof a.rate !== "number" || !isFinite(a.rate)) a.rate = 0;
      });
    }
    if (Array.isArray(decoded.debts)){
      decoded.debts.forEach(function(dbt){
        if (typeof dbt.months !== "number" || !isFinite(dbt.months)) dbt.months = 0;
        if (typeof dbt.payDay !== "number" || !isFinite(dbt.payDay)) dbt.payDay = 1;
      });
    }
    if (Array.isArray(decoded.incomes)){
      decoded.incomes.forEach(function(i){ delete i.day; });
    }
    state = decoded;
    shared = true;
    if (isFinite(d) && d > 0) days = d;
    return true;
  }

  /* Reads either a short backend-stored "?id=" link or a legacy fully-local
     "?s=" link. Returns a Promise that resolves once `state`/`days` are ready
     (or resolves immediately if there is nothing to load). */
  function loadFromUrl(){
    var q = new URLSearchParams(location.search);
    var n = q.get("n");
    if (n) nick = String(n).slice(0, 12);

    var id = q.get("id");
    if (id){
      return apiFetch("/share/" + encodeURIComponent(id), { method: "GET" }).then(function(data){
        var d = parseInt(q.get("d"), 10);
        var ok = applyLoadedState(data && data.state, (data && data.days) || d);
        if (!ok) showToast("分享内容已过期或不存在");
        return ok;
      }, function(){
        showToast("分享链接已过期或暂时无法访问");
        return false;
      });
    }

    var s = q.get("s");
    if (!s) return Promise.resolve(false);
    var decoded = decodeState(s);
    var d2 = parseInt(q.get("d"), 10);
    return Promise.resolve(applyLoadedState(decoded, d2));
  }

  /* ---------- Visitor counter: backend count with a local fallback ---------- */
  function initVisits(){
    var el = document.getElementById("visitNum");

    function animateTo(base){
      if (!isFinite(base)) base = 128734;
      var start = Math.max(0, base - 14);
      var t0 = performance.now();
      function roll(t){
        var p = Math.min(1, (t - t0) / 1100);
        var eased = 1 - Math.pow(1 - p, 3);
        var val = Math.round(start + (base - start) * eased);
        el.textContent = val.toLocaleString("zh-CN");
        if (p < 1) requestAnimationFrame(roll);
      }
      if (reduced){ el.textContent = base.toLocaleString("zh-CN"); }
      else requestAnimationFrame(roll);
    }

    function localFallback(){
      var base;
      try {
        var stored = localStorage.getItem("wealth_visits");
        base = stored ? (parseInt(stored, 10) || 0) + 1 : 128000 + Math.floor(Math.random() * 60000);
        localStorage.setItem("wealth_visits", String(base));
      } catch (e){ base = 128734; }
      animateTo(base);
    }

    apiFetch("/visit", { method: "POST" }).then(function(data){
      if (data && isFinite(data.total)) animateTo(data.total);
      else localFallback();
    }, localFallback);
  }

  function init(){
    renderPanel();
    loadFromUrl().then(function(){
      if (shared){
        renderPanel();
        sharedBanner.hidden = false;
        document.getElementById("brandName").textContent = nick ? (nick + " 的财富预测") : "好友的财富预测";
        var sb = sharedBanner.querySelector("span");
        if (sb && nick) sb.innerHTML = "这是 <b>" + esc(nick) + "</b> 分享的资产增长预测曲线";
      }
      rangeGroup.querySelectorAll("button").forEach(function(b){
        var bd = parseInt(b.dataset.days, 10);
        var isCustom = !!b.dataset.custom;
        if (isCustom){
          b.classList.toggle("active", ![91, 183, 365, 1096, 3650, 7305].includes(days));
        } else {
          b.classList.toggle("active", bd === days);
        }
      });
      recompute(true);
    });
    initVisits();
    requestAnimationFrame(tick);
  }

  init();
})();