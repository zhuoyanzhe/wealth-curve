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

  /* ---------- 本地记忆：账户/收入/支出/负债，刷新或关闭页面后仍保留 ---------- */
  var STATE_STORAGE_KEY = "wealth_curve_state_v1";

  /* 补全缺失的分组（比如以后新增了字段），保证不会因为存档里缺一个数组而崩掉。 */
  function normalizeState(raw){
    if (!raw || typeof raw !== "object") return null;
    var out = {};
    ["accounts", "incomes", "expenses", "debts"].forEach(function(key){
      out[key] = Array.isArray(raw[key]) ? raw[key] : clone(DEFAULT_STATE[key]);
    });
    return out;
  }

  function loadPersistedState(){
    try {
      var raw = localStorage.getItem(STATE_STORAGE_KEY);
      if (!raw) return null;
      return normalizeState(JSON.parse(raw));
    } catch (e){ return null; }
  }

  function persistState(){
    try { localStorage.setItem(STATE_STORAGE_KEY, JSON.stringify(state)); }
    catch (e){ /* 隐私模式 / 存储已满等情况下静默失败，不影响当前这次使用 */ }
  }

  /* ---------- 当前净资产快照：刷新页面后从上次离开的地方继续走，而不是跳回起点 ---------- */
  var LIVE_STORAGE_KEY = "wealth_curve_live_v1";

  function loadLiveSnapshot(){
    try {
      var raw = localStorage.getItem(LIVE_STORAGE_KEY);
      if (!raw) return null;
      var snap = JSON.parse(raw);
      if (!snap || typeof snap !== "object") return null;
      if (!Array.isArray(snap.accounts) || !isFinite(snap.savedAt)) return null;
      return snap;
    } catch (e){ return null; }
  }

  function saveLiveSnapshot(){
    if (!live.accounts) return;
    try {
      localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify({
        bal: live.bal,
        accounts: live.accounts.map(function(a){ return { bal: a.bal, rDaily: a.rDaily }; }),
        savedAt: Date.now()
      }));
    } catch (e){ /* 隐私模式 / 存储已满等情况下静默失败 */ }
  }

  /* 离线追赶：把关闭页面期间错过的利息增长和现金流一次性补上，再从这个值继续逐秒跳动。
     利息用指数公式（而不是 tick() 里逐帧的线性小步），因为一次性补的时间跨度可能是几小时甚至几天，
     线性算法在这种跨度下会明显少算复利。 */
  function applyLiveCatchup(){
    var snap = loadLiveSnapshot();
    if (!snap || !live.accounts || snap.accounts.length !== live.accounts.length) return;
    var elapsedSec = (Date.now() - snap.savedAt) / 1000;
    if (!isFinite(elapsedSec) || elapsedSec <= 0) return;
    var elapsedDays = elapsedSec / 86400;

    for (var i = 0; i < live.accounts.length; i++){
      live.accounts[i].bal = snap.accounts[i].bal * Math.pow(1 + live.accounts[i].rDaily, elapsedDays);
    }
    addToAccounts(live.accounts, live.dailyFlow * elapsedDays);

    var newTotal = 0;
    for (var j = 0; j < live.accounts.length; j++) newTotal += live.accounts[j].bal;
    live.bal = newTotal;
    live.lastTs = performance.now();
    setHeroNumber(live.bal);
  }

  var state = loadPersistedState() || clone(DEFAULT_STATE);
  var days = 7305;
  var series = null;
  var nick = "";
  var lastProgress = 1;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var growth = { raf: 0, active: false };
  var live = { bal: 0, rDaily: 0, dailyFlow: 0, lastTs: 0, perSec: 0 };

  function clone(o){ return JSON.parse(JSON.stringify(o)); }
  function num(v){ var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function numForInput(v){
    if (v == null || v === "") return "";
    var n = typeof v === "number" ? v : parseFloat(v);
    if (!isFinite(n)) return "";
    var s = String(n);
    if (s.indexOf("e") !== -1 || s.indexOf("E") !== -1){
      return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
    }
    return s;
  }
  function sum(arr, fn){ return arr.reduce(function(s, x){ return s + fn(x); }, 0); }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){ return { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]; }); }
  function addDays(d, n){ var x = new Date(d); x.setDate(x.getDate() + n); return x; }

  var BIG_NUM_THRESHOLD = 1e16;
  function fmtTier(abs, divisor, unit){
    var t = abs / divisor;
    var s = t >= 100 ? t.toFixed(0) : (t >= 10 ? t.toFixed(1) : t.toFixed(2));
    s = s.replace(/\.0$/, "").replace(/(\.\d)0$/, "$1");
    return s + unit;
  }
  function fmtAbbrevTiers(abs){
    if (abs >= BIG_NUM_THRESHOLD) return (abs / 1000000000000).toExponential(2) + "万亿";
    if (abs >= 1000000000000) return fmtTier(abs, 1000000000000, "万亿");
    if (abs >= 100000000) return fmtTier(abs, 100000000, "亿");
    return fmtTier(abs, 10000, "万");
  }
  function fmtMoney(v, dp){
    dp = dp == null ? 2 : dp;
    var abs = Math.abs(v);
    if (abs >= 10000) return "¥" + fmtAbbrevTiers(abs);
    return "¥" + abs.toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function signedMoney(v, dp){
    dp = dp == null ? 0 : dp;
    var s = v > 0 ? "+" : (v < 0 ? "-" : "");
    var abs = Math.abs(v);
    if (abs >= 10000) return s + "¥" + fmtAbbrevTiers(abs);
    return s + "¥" + abs.toLocaleString("zh-CN", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }
  function fmtShort(v){
    var abs = Math.abs(v);
    var sign = v < 0 ? "-" : "";
    if (abs >= 10000) return sign + fmtAbbrevTiers(abs);
    return sign + Math.round(abs).toLocaleString("zh-CN");
  }
  function fmtDate(dt, totalDays){
    if (totalDays > 365) return dt.getFullYear() + "/" + (dt.getMonth() + 1);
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
    if (d >= 7305) return Math.round(d / 365.25) + " 年";
    if (d >= 3650) return "10 年";
    if (d >= 1096) return "3 年";
    if (d >= 365) return "1 年";
    if (d >= 183) return "6 个月";
    if (d >= 91) return "3 个月";
    return Math.round(d / 30.44) + " 个月";
  }

  var heroInt = document.getElementById("heroInt");
  var heroFrac = document.getElementById("heroFrac");
  var heroNumberEl = document.querySelector(".hero-number");
  var heroCurEl = document.querySelector(".hero-cur");
  var heroMeasureCtx = document.createElement("canvas").getContext("2d");
  var heroMetrics = null;
  var heroMetricsDirty = true;
  function getHeroMetrics(){
    if (!heroMetricsDirty && heroMetrics) return heroMetrics;
    var cs = getComputedStyle(heroNumberEl);
    var basePx = parseFloat(cs.fontSize) || 40;
    var smallPx = basePx * 0.46;
    var fontFamily = cs.fontFamily;
    var fontWeight = cs.fontWeight;
    heroMeasureCtx.font = fontWeight + " " + smallPx + "px " + fontFamily;
    var curWidth = heroMeasureCtx.measureText(heroCurEl ? heroCurEl.textContent : "¥").width;
    heroMetrics = {
      containerWidth: heroNumberEl.parentElement.clientWidth,
      basePx: basePx, smallPx: smallPx, fontFamily: fontFamily, fontWeight: fontWeight,
      curWidth: curWidth
    };
    heroMetricsDirty = false;
    return heroMetrics;
  }
  function heroFont(m, px){ return m.fontWeight + " " + px + "px " + m.fontFamily; }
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
  var toast = document.getElementById("toast");
  var toastIconPath = document.getElementById("toastIconPath");
  var toastText = document.getElementById("toastText");
  var appEl = document.getElementById("app");

  var HERO_MAX_DECIMALS = 6;
  function heroFitWidth(m, text, px){
    heroMeasureCtx.font = heroFont(m, px);
    return heroMeasureCtx.measureText(text).width;
  }
  function setHeroNumber(v){
    var neg = v < 0;
    var abs = Math.abs(v);
    var sign = neg ? "-" : "";
    var m = getHeroMetrics();
    var budget = m.containerWidth - m.curWidth - 4;

    /* 1) 完整数字 + 3 位小数的分 —— 但 toFixed() 过了 1e21 会自己退化成
       科学计数法（和之前修过的那个 bug 一样），所以超过这个量级干脆
       不试这一步，直接跳到下面按万/亿/万亿分级，省得又把这个坑踩一遍。 */
    if (abs < 1e21){
      var rawParts = abs.toFixed(3).split(".");
      var rawIntStr = Number(rawParts[0]).toLocaleString("zh-CN");
      var rawIntW = heroFitWidth(m, sign + rawIntStr, m.basePx);
      var rawFracW = heroFitWidth(m, "." + rawParts[1], m.smallPx);
      if (rawIntW + rawFracW <= budget){
        heroInt.textContent = sign + rawIntStr;
        heroFrac.textContent = "." + rawParts[1];
        return;
      }
      // 2) 去掉小数，只留整数
      if (rawIntW <= budget){
        heroInt.textContent = sign + rawIntStr;
        heroFrac.textContent = "";
        return;
      }
    }

    // 3) 换算成 万/亿/万亿，这个单位下尽量多留小数
    var div = 10000, unit = "万";
    if (abs >= 1000000000000){ div = 1000000000000; unit = "万亿"; }
    else if (abs >= 100000000){ div = 100000000; unit = "亿"; }
    var ratio = abs / div;
    /* 2^53 之后 double 已经没法精确表示小数部分了，再多的小数位都是
       编出来的，不是真实数字，所以安全上限是先看 ratio 是不是还在
       能精确表示小数的范围内。 */
    var maxDecimals = ratio < 9007199254740992 ? HERO_MAX_DECIMALS : 0;
    var unitW = heroFitWidth(m, unit, m.smallPx);
    var tierBudget = budget - unitW;
    var chosen = null;
    for (var d = maxDecimals; d >= 0; d--){
      var grouped;
      if (d === 0){
        grouped = Math.floor(ratio).toLocaleString("zh-CN");
      } else {
        var sp = ratio.toFixed(d).split(".");
        grouped = Number(sp[0]).toLocaleString("zh-CN") + "." + sp[1];
      }
      if (heroFitWidth(m, sign + grouped, m.basePx) <= tierBudget){
        chosen = grouped;
        break;
      }
    }
    // 4) 保底：科学计数法
    if (chosen == null) chosen = ratio.toExponential(2);
    heroInt.textContent = sign + chosen;
    heroFrac.textContent = unit;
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
    var absPerSec = Math.abs(perSec);
    heroRate.textContent = sign + "¥" + (absPerSec >= 10000 ? fmtAbbrevTiers(absPerSec) : absPerSec.toFixed(4)) + " / 秒";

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
    var bigAxis = Math.max(Math.abs(lo), Math.abs(hi)) >= BIG_NUM_THRESHOLD;
    var P = { l: bigAxis ? (narrow ? 96 : 118) : (narrow ? 46 : 66), r: narrow ? 14 : 24, t: 16, b: narrow ? 28 : 34 };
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
      var gt = svgEl("text", { x: 6, y: gy + 4, "text-anchor": "start", class: "axis-label" });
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
    persistState();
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
      '<input type="number" inputmode="decimal" data-field="amount" data-group="' + group + '" data-index="' + idx + '" value="' + esc(numForInput(amount)) + '" aria-label="金额"></div>';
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
                  'value="' + esc(numForInput(item.rate == null ? 0 : item.rate)) + '" aria-label="年化收益率 百分比">' +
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
    /* 名称这类不影响曲线走势的字段不会触发 markDirty()（不需要提示“重新生成”），
       但改了之后同样要记住，所以这里单独补一次写本地存档。 */
    persistState();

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
      var nickInput = document.getElementById("nickInput");
      if (nickInput) nickInput.value = nick; /* 记住上次填过的昵称 */
      resetSharePreview();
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

  var shareNickInput = document.getElementById("nickInput");
  if (shareNickInput){
    shareNickInput.addEventListener("input", function(){
      nick = this.value.trim().slice(0, 12); /* 记在 nick 变量里，下次打开弹窗还在 */
    });
  }


  /* ---------- 分享：生成一张图片，纯本地画，不经过后端 ---------- */

  /* 文案里要用的称呼：用 nick 变量（弹窗里昵称框实时同步过来的），
     没填就是"一位理财者"。 */
  function shareDisplayName(){
    return (nick && nick.trim()) ? nick.trim().slice(0, 12) : "一位理财者";
  }

  /* 画一张竖版海报（1080×1350），返回一个 PNG Blob。
     曲线用 series.pts 里的真实数据自己画，不依赖页面上那个 SVG 的当前状态
     （这样不管曲线动画有没有播完，海报里都是完整、准确的一条线）。 */
  function buildSharePoster(callback){
    if (!series || series.empty){
      callback(null);
      return;
    }
    var dpr = 2;
    var W = 1080, H = 1350;
    var canvas = document.createElement("canvas");
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    var fontFamily = cssVal("--font-sans", "-apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif");
    var paper = cssVal("--paper", "#f3efe6");
    var ink = cssVal("--ink", "#211e1a");
    var muted = cssVal("--muted", "#877f72");
    var accent = cssVal("--accent", "#e0402a");
    var paper2 = cssVal("--paper-2", "#faf7f0");
    var lineSoft = cssVal("--line-soft", "#e8e2d5");
    var gain = series.monthlyNet >= 0;
    var toneCol = gain ? cssVal("--gain", "#0d8a63") : cssVal("--loss", "#cf3726");

    function rr(x, y, w, h, r){
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }

    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, W, H);

    rr(36, 36, W - 72, H - 72, 30);
    ctx.fillStyle = paper2;
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = ink;
    ctx.stroke();

    var pad = 60;
    var contentR = W - pad;

    /* 品牌行：图标 + 名字 */
    var markSize = 48, markX = pad, markY = pad;
    rr(markX, markY, markSize, markSize, 13);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = ink;
    ctx.stroke();
    ctx.save();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    var ix = markX + markSize * 0.22, iy = markY + markSize * 0.62;
    ctx.moveTo(ix, iy);
    ctx.lineTo(ix + markSize * 0.22, iy - markSize * 0.22);
    ctx.lineTo(ix + markSize * 0.38, iy - markSize * 0.06);
    ctx.lineTo(ix + markSize * 0.60, iy - markSize * 0.42);
    ctx.moveTo(ix + markSize * 0.48, iy - markSize * 0.42);
    ctx.lineTo(ix + markSize * 0.60, iy - markSize * 0.42);
    ctx.lineTo(ix + markSize * 0.60, iy - markSize * 0.26);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = ink;
    ctx.font = "800 28px " + fontFamily;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText("财富增长曲线", markX + markSize + 16, markY + markSize / 2 + 1);

    /* 二维码：绝对定位在右上角，不占品牌行的高度，这样下面几行的间距才紧凑 */
    var qrSize = 112, qrPad = 10, qrCapH = 26;
    var qrBoxX = contentR - qrSize, qrBoxY = pad;
    rr(qrBoxX - qrPad, qrBoxY - qrPad, qrSize + qrPad * 2, qrSize + qrPad * 2 + qrCapH, 16);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = ink;
    ctx.stroke();
    /* 二维码是一张固定的图（指向正式域名），不是现算的——这样不管在哪测试
       （本地、预发布环境……）生成的都是同一张能正常扫出来的码，不会因为
       当前页面的地址不是正式域名就变成一个扫了也打不开的二维码。 */
    if (shareQrImg && shareQrImgReady){
      ctx.drawImage(shareQrImg, qrBoxX, qrBoxY, qrSize, qrSize);
    }
    ctx.fillStyle = ink;
    ctx.font = "800 13px " + fontFamily;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("扫码测算", qrBoxX + qrSize / 2, qrBoxY + qrSize + qrCapH - 8);

    var curY = pad + markSize + 18;

    /* 标签胶囊 */
    ctx.font = "700 19px " + fontFamily;
    var tagText = "逐日复利 · 每秒滚动";
    var tagTextW = ctx.measureText(tagText).width;
    var tagH = 40;
    var tagW = tagTextW + 18 * 2 + 20;
    rr(pad, curY, tagW, tagH, tagH / 2);
    ctx.fillStyle = ink;
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(pad + 18, curY + tagH / 2, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(tagText, pad + 30, curY + tagH / 2 + 1);
    curY += tagH + 20;

    /* "我的当前净资产" + 实时数字 */
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(pad + 5, curY, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = muted;
    ctx.font = "700 19px " + fontFamily;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText("我的当前净资产", pad + 18, curY);
    curY += 40;

    var nowVal = (live && isFinite(live.bal)) ? live.bal : series.initial;
    ctx.fillStyle = ink;
    ctx.font = "800 62px " + fontFamily;
    ctx.textBaseline = "alphabetic";
    ctx.fillText((nowVal < 0 ? "-" : "") + fmtMoney(nowVal, 2), pad, curY + 56);
    curY += 56 + 26;

    /* 两个小胶囊：赚钱/亏钱状态 + 综合年化 */
    function badge(x, text, dotColor, fg, bg, border){
      ctx.font = "700 17px " + fontFamily;
      var tw = ctx.measureText(text).width;
      var h = 38, padX = 16, dot = dotColor ? 14 : 0;
      var w = padX * 2 + tw + dot;
      rr(x, curY, w, h, h / 2);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = border;
      ctx.stroke();
      var tx = x + padX;
      if (dotColor){
        ctx.fillStyle = dotColor;
        ctx.beginPath();
        ctx.arc(x + padX + 3, curY + h / 2, 3.5, 0, Math.PI * 2);
        ctx.fill();
        tx += 10;
      }
      ctx.fillStyle = fg;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, tx, curY + h / 2 + 1);
      return x + w;
    }
    var statusText = gain ? "你正在赚钱" : "你正在亏钱";
    var nx = badge(pad, statusText, toneCol, toneCol, "#ffffff", toneCol);
    var ar = series.blendedRate || 0;
    var arText = "综合年化 " + (Math.abs(ar) < 0.005 ? "0" : (Math.abs(ar) >= 100 ? ar.toFixed(0) : parseFloat(ar.toFixed(2)))) + "%";
    badge(nx + 12, arText, null, ink, "#ffffff", lineSoft);
    curY += 38 + 24;

    /* 白色图表卡片 */
    var cardY = curY;
    var cardH = 1350 - pad - 16 - 40 - cardY; /* 给底部留出页脚的空间 */
    cardH = Math.max(320, cardH);
    rr(pad, cardY, contentR - pad, cardH, 18);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = ink;
    ctx.stroke();

    var cp = 26;
    var end = series.pts.length ? series.pts[series.pts.length - 1].value : series.initial;
    ctx.fillStyle = accent;
    ctx.fillRect(pad + cp, cardY + cp, 4, 22);
    ctx.fillStyle = ink;
    ctx.font = "800 21px " + fontFamily;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillText("资产曲线", pad + cp + 14, cardY + cp + 20);
    ctx.fillStyle = muted;
    ctx.font = "600 14px " + fontFamily;
    ctx.fillText("未来 " + rangeName(series.days) + " · 期末约 " + fmtMoney(end, 0), pad + cp + 14, cardY + cp + 44);

    var plotX0 = pad + cp, plotX1 = contentR - cp;
    var plotY0 = cardY + cp + 64, plotY1 = cardY + cardH - cp - 80;
    var pts = series.pts;
    var N = pts.length - 1;
    var vals = pts.map(function(p){ return p.value; });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    if (hi - lo < 1e-6){ lo -= 100; hi += 100; }
    function px(d){ return plotX0 + (d / N) * (plotX1 - plotX0); }
    function py(v){ return plotY0 + (1 - (v - lo) / (hi - lo)) * (plotY1 - plotY0); }

    var grad = ctx.createLinearGradient(0, plotY0, 0, plotY1);
    grad.addColorStop(0, toneCol + "2e");
    grad.addColorStop(1, toneCol + "00");
    ctx.beginPath();
    ctx.moveTo(px(0), plotY1);
    var step = Math.max(1, Math.round(N / 480)); /* 点太多就跳着画，省性能，视觉上没区别 */
    for (var i = 0; i <= N; i += step){
      ctx.lineTo(px(pts[i].day), py(pts[i].value));
    }
    ctx.lineTo(px(N), py(pts[N].value));
    ctx.lineTo(px(N), plotY1);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (var j = 0; j <= N; j += step){
      var fx = px(pts[j].day), fy = py(pts[j].value);
      if (j === 0) ctx.moveTo(fx, fy); else ctx.lineTo(fx, fy);
    }
    ctx.lineTo(px(N), py(pts[N].value)); /* 确保曲线精确贴到最右侧 */
    ctx.lineWidth = 4.5;
    ctx.strokeStyle = toneCol;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();

    [0, N].forEach(function(d){
      var cx = px(d), cy = py(pts[d].value);
      ctx.beginPath();
      ctx.arc(cx, cy, 10, 0, Math.PI * 2);
      ctx.fillStyle = toneCol + "29";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, 5, 0, Math.PI * 2);
      ctx.fillStyle = toneCol;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#fff";
      ctx.stroke();
    });

    ctx.font = "800 15px " + fontFamily;
    ctx.fillStyle = ink;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(fmtShort(pts[0].value), px(0), py(pts[0].value) - 16);
    ctx.fillStyle = toneCol;
    ctx.textAlign = "right";
    ctx.fillText(fmtShort(pts[N].value), px(N), py(pts[N].value) - 16);

    /* 时间轴：图表下方均匀放几个日期刻度，和主图表一致；上面描一条横线把它和图表区分开 */
    var axisLineY = plotY1 + 10;
    ctx.beginPath();
    ctx.moveTo(plotX0, axisLineY);
    ctx.lineTo(plotX1, axisLineY);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = lineSoft;
    ctx.stroke();

    ctx.font = "600 12px " + fontFamily;
    ctx.fillStyle = muted;
    ctx.textBaseline = "alphabetic";
    var axisY = axisLineY + 18;
    var AXIS_TICKS = 4;
    for (var kx = 0; kx <= AXIS_TICKS; kx++){
      var dd = Math.round((kx / AXIS_TICKS) * N);
      ctx.textAlign = kx === 0 ? "left" : (kx === AXIS_TICKS ? "right" : "center");
      ctx.fillText(fmtDate(pts[dd].date, series.days), px(pts[dd].day), axisY);
    }

    /* 三个小统计块：每天/每月/每年 */
    var perDayC = series.days > 0 ? (end - series.initial) / series.days : 0;
    var perMonthC = perDayC * 30.44, perYearC = perDayC * 365;
    var statChips = [
      { label: "每天", val: signedMoney(perDayC, Math.abs(perDayC) < 100 ? 1 : 0) },
      { label: "每月", val: signedMoney(perMonthC, Math.abs(perMonthC) < 100 ? 1 : 0) },
      { label: "每年", val: signedMoney(perYearC, Math.abs(perYearC) < 100 ? 1 : 0) }
    ];
    var chipY = cardY + cardH - cp - 30;
    var chipW = (plotX1 - plotX0 - 16) / 3;
    statChips.forEach(function(c, idx){
      var cx = plotX0 + idx * (chipW + 8);
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.font = "700 13px " + fontFamily;
      ctx.fillStyle = muted;
      ctx.fillText(c.label + " ", cx, chipY);
      var lw = ctx.measureText(c.label + " ").width;
      ctx.font = "800 13px " + fontFamily;
      ctx.fillStyle = toneCol;
      ctx.fillText(c.val, cx + lw, chipY);
    });

    /* 页脚：昵称 + 网址胶囊 */
    var footY = cardY + cardH + 32;
    ctx.font = "600 17px " + fontFamily;
    ctx.fillStyle = muted;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText("由 " + shareDisplayName() + " 分享", pad, footY);

    var host = location.host || "wealth.zhuoyanzhe.com";
    ctx.font = "700 15px " + fontFamily;
    var hostW = ctx.measureText(host).width;
    var pillH = 32, pillW = hostW + 28;
    rr(contentR - pillW, footY - pillH / 2, pillW, pillH, pillH / 2);
    ctx.fillStyle = ink;
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.fillText(host, contentR - pillW / 2, footY + 1);

    canvas.toBlob(function(blob){ callback(blob); }, "image/png");
  }

  var sharePreviewWrap = document.getElementById("sharePreviewWrap");
  var sharePreviewImg = document.getElementById("sharePreviewImg");
  var genShareImgBtn = document.getElementById("genShareImgBtn");
  var copyShareImgBtn = document.getElementById("copyShareImgBtn");
  var lastShareBlob = null;
  var lastSharePreviewUrl = "";

  /* 海报右上角的二维码是一张固定图片（指向正式域名 wealth.zhuoyanzhe.com），
     不是用当前页面的地址现算的——这样不管在本地、预发布环境还是正式环境
     测试，生成出来的都是同一张能正常扫出来的码。提前预加载一次，真正
     生成海报的时候就不用再等图片加载了。 */
  var shareQrImg = new Image();
  var shareQrImgReady = false;
  shareQrImg.onload = function(){ shareQrImgReady = true; };
  shareQrImg.src = "share-qr.png";
  function ensureQrImage(cb){
    if (shareQrImgReady || shareQrImg.complete){ cb(); return; }
    var done = false;
    function finish(){ if (done) return; done = true; cb(); }
    shareQrImg.addEventListener("load", finish);
    shareQrImg.addEventListener("error", finish);
    setTimeout(finish, 1500); /* 保底：图片半天加载不出来也别一直卡着不生成 */
  }

  var shareStep1 = document.getElementById("shareStep1");

  /* 每次打开分享弹窗都回到"第一步"：昵称输入框 + 生成按钮，预览清空、
     复制按钮隐藏。昵称本身不清空，留着上次填的内容（nick 变量）。 */
  function resetSharePreview(){
    lastShareBlob = null;
    if (lastSharePreviewUrl){ URL.revokeObjectURL(lastSharePreviewUrl); lastSharePreviewUrl = ""; }
    if (sharePreviewImg) sharePreviewImg.src = "";
    if (sharePreviewWrap) sharePreviewWrap.hidden = true;
    if (shareStep1) shareStep1.hidden = false;
    if (genShareImgBtn) genShareImgBtn.hidden = false;
    if (copyShareImgBtn) copyShareImgBtn.hidden = true;
  }

  /* 点「生成分享图片」才画图：昵称填好之后手动点一下，不用自动生成。
     生成成功后把「生成分享图片」换成「复制图片分享」，而不是两个都留着。 */
  function generateSharePreview(){
    if (!series || series.empty){
      showToast("暂无可分享的曲线", "error");
      return;
    }
    if (genShareImgBtn) genShareImgBtn.disabled = true;
    ensureQrImage(function(){
      buildSharePoster(function(blob){
        if (genShareImgBtn) genShareImgBtn.disabled = false;
        if (!blob){
          showToast("生成图片失败，请重试", "error");
          return;
        }
        if (lastSharePreviewUrl) URL.revokeObjectURL(lastSharePreviewUrl);
        lastShareBlob = blob;
        lastSharePreviewUrl = URL.createObjectURL(blob);
        if (sharePreviewImg) sharePreviewImg.src = lastSharePreviewUrl;
        if (sharePreviewWrap) sharePreviewWrap.hidden = false;
        if (shareStep1) shareStep1.hidden = true;
        if (genShareImgBtn) genShareImgBtn.hidden = true;
        if (copyShareImgBtn) copyShareImgBtn.hidden = false;
      });
    });
  }

  function fallbackDownloadShareImg(blob){
    var a = document.createElement("a");
    a.download = "财富增长曲线.png";
    a.href = URL.createObjectURL(blob);
    document.body.appendChild(a);
    a.click();
    setTimeout(function(){ URL.revokeObjectURL(a.href); document.body.removeChild(a); }, 200);
  }

  /* 复制图片到剪贴板。这里专门用 try/catch 把整件事包起来——有些浏览器
     （比如不支持写图片到剪贴板的旧版本、或者被安全策略拦截的情况）
     对 ClipboardItem 的调用会直接同步抛错，而不是走 Promise 的 reject，
     如果不捕获，点击就会"完全没反应"，用户也看不到任何提示。
     不管是复制成功还是走了下载兜底，弹窗都会关掉；提示统一走顶部的 toast。 */
  function copySharePreview(){
    if (!lastShareBlob){
      showToast("图片还没生成好，请稍等一下再试", "error");
      return;
    }
    var shareDlg = document.getElementById("shareDialog");
    try {
      if (!(navigator.clipboard && window.ClipboardItem)){
        throw new Error("clipboard-image-unsupported");
      }
      var item = new ClipboardItem({ "image/png": Promise.resolve(lastShareBlob) });
      navigator.clipboard.write([item]).then(function(){
        closeDialog(shareDlg);
        showToast("复制成功，可以直接粘贴发送了");
      }).catch(function(err){
        console.warn("复制图片失败：", err);
        fallbackDownloadShareImg(lastShareBlob);
        closeDialog(shareDlg);
        showToast("复制失败，已为你下载图片", "error");
      });
    } catch (err){
      console.warn("复制图片失败：", err);
      fallbackDownloadShareImg(lastShareBlob);
      closeDialog(shareDlg);
      showToast("当前浏览器不支持复制图片，已为你下载", "error");
    }
  }

  if (genShareImgBtn) genShareImgBtn.addEventListener("click", generateSharePreview);
  if (copyShareImgBtn) copyShareImgBtn.addEventListener("click", copySharePreview);

  /* ---------- Download the curve as a PNG ---------- */
  function exportChartPng(){
    if (!series || series.empty || !chartFrame){
      showToast("暂无可下载的曲线", "error");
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
        if (!blob){ showToast("生成图片失败，请重试", "error"); return; }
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
      showToast("生成图片失败，请重试", "error");
    };
    img.src = url;
  }

  document.getElementById("downloadBtn").addEventListener("click", exportChartPng);

  var toastTimer = 0;
  var toastHomeParent = toast.parentNode;
  /* 原生 <dialog>.showModal() 会把弹窗放进浏览器的"顶层"，普通元素无论 z-index
     多高都盖不住它。所以弹窗开着的时候，把 toast 挪进当前这个 <dialog> 里面，
     让它也进入顶层，这样才能显示在弹窗上方；弹窗关掉之后再挪回页面原来的位置。 */
  var TOAST_ICON_CHECK = "M20 6 9 17l-5-5";
  var TOAST_ICON_CROSS = "M18 6 6 18M6 6l12 12";
  /* type: "success"（默认，绿色对勾）或 "error"（红色叉，提示/校验失败用这个，
     不然失败信息也顶着个对勾显示，容易让人误以为操作成功了）。 */
  function showToast(msg, type){
    var isError = type === "error";
    var openDlg = document.querySelector("dialog[open]");
    var targetParent = openDlg || toastHomeParent;
    if (toast.parentNode !== targetParent) targetParent.appendChild(toast);
    toastText.textContent = msg;
    toast.classList.toggle("error", isError);
    if (toastIconPath) toastIconPath.setAttribute("d", isError ? TOAST_ICON_CROSS : TOAST_ICON_CHECK);
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toast.classList.remove("show"); }, 2200);
  }

  document.getElementById("applyCustom").addEventListener("click", function(){
    var m = parseInt(document.getElementById("monthsInput").value, 10);
    if (!isFinite(m) || m < 1){
      showToast("请输入大于 0 的月数", "error");
      return;
    }
    if (m > 1200){
      showToast("最多可以预测 100 年（1200 个月）", "error");
      return;
    }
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
    heroMetricsDirty = true;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function(){
      if (!series || series.empty) return;
      /* 哪怕曲线正在“生成中”的动画过程里也要重新按新宽度画一遍——比如用户
         在动画播放时把左侧数据面板收起来，图表容器会变宽，这时必须重新
         读取容器的真实宽度重建坐标系，否则 SVG 还是按旧的、更窄的宽度画的，
         容器变宽之后多出来的右侧区域就会一直留白。drawChart 内部会立刻把
         进度条位置设置成 lastProgress，animation 的下一帧也会接着用新建好
         的 chartFrame 继续更新，不会打断或闪烁。 */
      drawChart(lastProgress);
    }, 120);
  }
  if (window.ResizeObserver){
    new ResizeObserver(onResize).observe(chartBox);
  } else {
    window.addEventListener("resize", onResize);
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
    applyLiveCatchup();
    initVisits();
    requestAnimationFrame(tick);
  }

  setInterval(saveLiveSnapshot, 12000);
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState === "hidden") saveLiveSnapshot();
  });
  window.addEventListener("pagehide", saveLiveSnapshot);

  init();
})();