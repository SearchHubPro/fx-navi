// @ts-nocheck
// =========================================================
// ドル円ナビ サーバー側 v2(Supabase Edge Function: fx)
//   ?action=candles&interval=5min  … ローソク足(GMOコインの公開APIを中継)
//   ?action=subscribe / unsubscribe … スマホの通知先
//   ?action=notices                 … 通知の履歴
//   ?action=calib                   … 信頼度・形ごとの過去の的中率
//   ?action=stats&source=live|bt    … 統計(仮の売買の成績)
//   ?action=scan   (x-cron-key)     … 5分ごとの定期実行: 判定・通知・仮の売買
//   ?action=ingest (x-cron-key)     … 過去データ検証の結果を保存
// =========================================================
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

// =========================================================
// ドル円ナビ 分析ロジック v2(画面・サーバー・検証で同じものを使う)
//   candles: [{time(秒), open, high, low, close}] 古い順・確定した足だけ
//   サインは5グループ: trend(流れ) mom(勢い) pattern(形) price(値動き) higher(上の時間足)
// =========================================================
const FXA = (() => {
  const P = {
    maFast: 5, maShort: 25, maLong: 75,
    rsi: 14, bb: 20, bbK: 2, macdFast: 12, macdSlow: 26, macdSig: 9,
    pivot: 5, crossRecent: 6, patternRecent: 12,
    groupCap: { trend: 3, mom: 3, pattern: 3, price: 3, higher: 2 },
    needGroups: 3,                  // 何グループそろったら買い寄り/売り寄りにするか
    spread: 0.002,                  // スプレッド(0.2銭)
    tp: 0.10, sl: 0.10,             // ど短期 利確・損切り(10銭)
    lot: 10000, lev: 25, capital: 200000,
  };
  const GROUPS = [
    { key: 'trend', name: '流れ' }, { key: 'mom', name: '勢い' }, { key: 'pattern', name: '形' },
    { key: 'price', name: '値動き' }, { key: 'higher', name: '上の時間足' },
  ];
  const MAJOR = ['hs', 'ihs', 'dtop', 'dbot', 'ttop', 'tbot', 'tri']; // 通知する大きな形

  // ---------- 計算の部品 ----------
  const nul = n => new Array(n).fill(null);
  function sma(v, n) {
    const out = nul(v.length); let s = 0, cnt = 0;
    for (let i = 0; i < v.length; i++) {
      if (v[i] == null) { s = 0; cnt = 0; continue; }
      s += v[i]; cnt++; if (cnt > n) { s -= v[i - n]; cnt = n; }
      if (cnt === n) out[i] = s / n;
    }
    return out;
  }
  function ema(v, n) {
    const out = nul(v.length); const k = 2 / (n + 1);
    const start = v.findIndex(x => x != null); if (start < 0) return out;
    let prev = null;
    for (let i = start; i < v.length; i++) {
      if (i - start < n - 1) continue;
      if (prev == null) { let t = 0; for (let j = i - n + 1; j <= i; j++) t += v[j]; prev = t / n; }
      else prev = v[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }
  function hh(cs, i, n) { let m = -Infinity; for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.max(m, cs[j].high); return m; }
  function ll(cs, i, n) { let m = Infinity; for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.min(m, cs[j].low); return m; }
  function rsi(c, n) {
    const out = nul(c.length); let g = 0, l = 0;
    for (let i = 1; i < c.length; i++) {
      const d = c[i] - c[i - 1]; const up = Math.max(d, 0), dn = Math.max(-d, 0);
      if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
    }
    return out;
  }
  function bollinger(c, n, k) {
    const mid = sma(c, n), up = [], lo = [];
    for (let i = 0; i < c.length; i++) {
      if (mid[i] == null) { up.push(null); lo.push(null); continue; }
      let s = 0; for (let j = i - n + 1; j <= i; j++) s += (c[j] - mid[i]) ** 2;
      const sd = Math.sqrt(s / n); up.push(mid[i] + k * sd); lo.push(mid[i] - k * sd);
    }
    return { mid, up, lo };
  }
  function macd(c) {
    const ef = ema(c, P.macdFast), es = ema(c, P.macdSlow);
    const line = c.map((_, i) => ef[i] != null && es[i] != null ? ef[i] - es[i] : null);
    const sig = ema(line, P.macdSig);
    const hist = line.map((x, i) => x != null && sig[i] != null ? x - sig[i] : null);
    return { line, sig, hist };
  }
  function atr(cs, n) {
    const tr = cs.map((k, i) => i === 0 ? k.high - k.low :
      Math.max(k.high - k.low, Math.abs(k.high - cs[i - 1].close), Math.abs(k.low - cs[i - 1].close)));
    return sma(tr, n);
  }
  function stoch(cs, n = 14, ks = 3, ds = 3) {
    const raw = cs.map((k, i) => { if (i < n - 1) return null; const h = hh(cs, i, n), l = ll(cs, i, n); return h === l ? 50 : (k.close - l) / (h - l) * 100; });
    const k = sma(raw, ks); return { k, d: sma(k, ds) };
  }
  function rci(c, n = 9) {
    const out = nul(c.length);
    for (let i = n - 1; i < c.length; i++) {
      const w = c.slice(i - n + 1, i + 1);
      const order = w.map((v, j) => ({ v, t: n - j })).sort((a, b) => b.v - a.v); // 高い順に1位
      let d2 = 0; order.forEach((o, r) => { d2 += (o.t - (r + 1)) ** 2; });
      out[i] = (1 - 6 * d2 / (n * (n * n - 1))) * 100;
    }
    return out;
  }
  function cci(cs, n = 20) {
    const tp = cs.map(k => (k.high + k.low + k.close) / 3), m = sma(tp, n), out = nul(cs.length);
    for (let i = n - 1; i < cs.length; i++) {
      let md = 0; for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - m[i]); md /= n;
      out[i] = md === 0 ? 0 : (tp[i] - m[i]) / (0.015 * md);
    }
    return out;
  }
  function ichimoku(cs) {
    const n = cs.length, ten = nul(n), kij = nul(n), sa = nul(n), sb = nul(n);
    for (let i = 0; i < n; i++) {
      if (i >= 8) ten[i] = (hh(cs, i, 9) + ll(cs, i, 9)) / 2;
      if (i >= 25) kij[i] = (hh(cs, i, 26) + ll(cs, i, 26)) / 2;
    }
    // 先行スパンは26本先に描く → 今の足の雲は26本前に計算した値
    for (let i = 26; i < n; i++) {
      const j = i - 26;
      if (ten[j] != null && kij[j] != null) sa[i] = (ten[j] + kij[j]) / 2;
      if (j >= 51) sb[i] = (hh(cs, j, 52) + ll(cs, j, 52)) / 2;
    }
    return { ten, kij, sa, sb };
  }
  function psar(cs, step = 0.02, max = 0.2) {
    const n = cs.length, out = nul(n), dirs = nul(n); if (n < 3) return { sar: out, dir: dirs };
    let up = cs[1].close >= cs[0].close, af = step, ep = up ? cs[0].high : cs[0].low, sar = up ? cs[0].low : cs[0].high;
    for (let i = 1; i < n; i++) {
      sar = sar + af * (ep - sar);
      if (up) {
        sar = Math.min(sar, cs[i - 1].low, cs[Math.max(0, i - 2)].low);
        if (cs[i].low < sar) { up = false; sar = ep; ep = cs[i].low; af = step; }
        else if (cs[i].high > ep) { ep = cs[i].high; af = Math.min(max, af + step); }
      } else {
        sar = Math.max(sar, cs[i - 1].high, cs[Math.max(0, i - 2)].high);
        if (cs[i].high > sar) { up = true; sar = ep; ep = cs[i].high; af = step; }
        else if (cs[i].low < ep) { ep = cs[i].low; af = Math.min(max, af + step); }
      }
      out[i] = sar; dirs[i] = up ? 1 : -1;
    }
    return { sar: out, dir: dirs };
  }
  function adx(cs, n = 14) {
    const len = cs.length, adxO = nul(len), pdi = nul(len), mdi = nul(len);
    let tr = 0, pdm = 0, mdm = 0, dxs = [], ad = null;
    for (let i = 1; i < len; i++) {
      const up = cs[i].high - cs[i - 1].high, dn = cs[i - 1].low - cs[i].low;
      const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
      const t = Math.max(cs[i].high - cs[i].low, Math.abs(cs[i].high - cs[i - 1].close), Math.abs(cs[i].low - cs[i - 1].close));
      if (i <= n) { tr += t; pdm += p; mdm += m; if (i < n) continue; }
      else { tr = tr - tr / n + t; pdm = pdm - pdm / n + p; mdm = mdm - mdm / n + m; }
      const P_ = tr ? 100 * pdm / tr : 0, M_ = tr ? 100 * mdm / tr : 0; pdi[i] = P_; mdi[i] = M_;
      const dx = P_ + M_ ? 100 * Math.abs(P_ - M_) / (P_ + M_) : 0;
      if (ad == null) { dxs.push(dx); if (dxs.length === n) ad = dxs.reduce((a, b) => a + b) / n; }
      else ad = (ad * (n - 1) + dx) / n;
      adxO[i] = ad;
    }
    return { adx: adxO, pdi, mdi };
  }
  function lastCross(a, b, lookback) {
    const n = a.length;
    for (let i = n - 1; i >= Math.max(1, n - lookback); i--) {
      if (a[i] == null || b[i] == null || a[i - 1] == null || b[i - 1] == null) continue;
      if (a[i - 1] <= b[i - 1] && a[i] > b[i]) return { i, dir: 1 };
      if (a[i - 1] >= b[i - 1] && a[i] < b[i]) return { i, dir: -1 };
    }
    return null;
  }
  function pivots(cs, w) {
    const out = [];
    for (let i = w; i < cs.length - w; i++) {
      let hi = true, lo = true;
      for (let j = i - w; j <= i + w; j++) {
        if (j === i) continue;
        if (cs[j].high > cs[i].high) hi = false;
        if (cs[j].low < cs[i].low) lo = false;
      }
      if (hi) out.push({ i, type: 'H', p: cs[i].high });
      if (lo) out.push({ i, type: 'L', p: cs[i].low });
    }
    const alt = [];
    for (const pv of out) {
      const last = alt[alt.length - 1];
      if (last && last.type === pv.type) {
        if ((pv.type === 'H' && pv.p >= last.p) || (pv.type === 'L' && pv.p <= last.p)) alt[alt.length - 1] = pv;
      } else alt.push(pv);
    }
    return alt;
  }

  // ---------- チャートの形 ----------
  function findBreak(cs, from, lineAt, sgn, stopAt) {
    for (let i = from; i < cs.length; i++) {
      if (sgn * (cs[i].close - lineAt(i)) < 0) return i;
      if (stopAt && stopAt(i)) return -1;
    }
    return null;
  }
  function headShoulders(cs, piv, a, top) {
    const n = cs.length, want = top ? 'HLHLH' : 'LHLHL', sgn = top ? 1 : -1; let best = null;
    for (let s = piv.length - 5; s >= 0 && s >= piv.length - 9; s--) {
      const q = piv.slice(s, s + 5); if (q.map(x => x.type).join('') !== want) continue;
      const [ls, t1, hd, t2, rs] = q; const unit = a[hd.i] || Math.abs(hd.p - t1.p) / 3;
      if (sgn * (hd.p - ls.p) < 0.5 * unit || sgn * (hd.p - rs.p) < 0.5 * unit) continue;
      const headH = Math.abs(hd.p - (t1.p + t2.p) / 2); if (Math.abs(ls.p - rs.p) > 0.5 * headH) continue;
      const neckAt = i => t1.p + (t2.p - t1.p) * (i - t1.i) / (t2.i - t1.i);
      if (sgn * (ls.p - neckAt(ls.i)) <= 0 || sgn * (rs.p - neckAt(rs.i)) <= 0) continue;
      const wl = hd.i - ls.i, wr = rs.i - hd.i; if (wl > 3 * wr || wr > 3 * wl) continue;
      const brk = findBreak(cs, rs.i + 1, neckAt, sgn, i => sgn * ((top ? cs[i].high : cs[i].low) - hd.p) > 0);
      if (brk === -1) continue;
      const res = { key: top ? 'hs' : 'ihs', name: top ? '三尊' : '逆三尊', dir: -sgn, anchor: hd.i, breakIndex: brk,
        points: [ls, t1, hd, t2, rs], lines: [[{ i: t1.i, p: t1.p }, { i: n - 1, p: neckAt(n - 1) }]],
        neckNow: neckAt(n - 1), target: brk != null ? neckAt(brk) - sgn * headH : null };
      if (brk != null && n - 1 - brk <= P.patternRecent) return { ...res, state: 'confirmed' };
      if (brk == null && n - 1 - rs.i <= P.patternRecent * 2) best = best || { ...res, state: 'forming' };
    }
    return best;
  }
  // ダブル(k=2) / トリプル(k=3) トップ・ボトム
  function multiTop(cs, piv, a, top, k) {
    const n = cs.length, sgn = top ? 1 : -1, len = 2 * k - 1;
    const want = (top ? 'HL' : 'LH').repeat(k).slice(0, len);
    for (let s = piv.length - len; s >= 0 && s >= piv.length - len - 3; s--) {
      const q = piv.slice(s, s + len); if (q.map(x => x.type).join('') !== want) continue;
      const peaks = q.filter((_, j) => j % 2 === 0), troughs = q.filter((_, j) => j % 2 === 1);
      const unit = a[peaks[peaks.length - 1].i] || 0.02, tol = Math.max(0.35 * unit, 0.01);
      const pmax = Math.max(...peaks.map(x => x.p)), pmin = Math.min(...peaks.map(x => x.p));
      if (pmax - pmin > tol) continue;
      const neck = top ? Math.min(...troughs.map(x => x.p)) : Math.max(...troughs.map(x => x.p));
      const depth = Math.abs((top ? pmax : pmin) - neck); if (depth < 1.5 * unit) continue;
      if (peaks[peaks.length - 1].i - peaks[0].i < 8 * (k - 1)) continue;
      const last = peaks[peaks.length - 1], extreme = top ? pmax : pmin;
      const brk = findBreak(cs, last.i + 1, () => neck, sgn, i => sgn * ((top ? cs[i].high : cs[i].low) - extreme) > tol);
      if (brk == null || brk === -1 || n - 1 - brk > P.patternRecent) continue;
      const names = { 2: top ? 'ダブルトップ' : 'ダブルボトム', 3: top ? 'トリプルトップ' : 'トリプルボトム' };
      const keys = { 2: top ? 'dtop' : 'dbot', 3: top ? 'ttop' : 'tbot' };
      return { key: keys[k], name: names[k], dir: -sgn, state: 'confirmed', anchor: last.i, breakIndex: brk,
        points: q, lines: [[{ i: q[0].i, p: neck }, { i: n - 1, p: neck }]], target: neck - sgn * depth };
    }
    return null;
  }
  function triangle(cs, piv, a) {
    const n = cs.length, H = piv.filter(x => x.type === 'H').slice(-2), L = piv.filter(x => x.type === 'L').slice(-2);
    if (H.length < 2 || L.length < 2) return null;
    const start = Math.min(H[0].i, L[0].i), end = Math.max(H[1].i, L[1].i);
    if (end - start < 20) return null;
    const up = i => H[0].p + (H[1].p - H[0].p) * (i - H[0].i) / (H[1].i - H[0].i);
    const lo = i => L[0].p + (L[1].p - L[0].p) * (i - L[0].i) / (L[1].i - L[0].i);
    const unit = a[end] || 0.02, flat = 0.3 * unit;
    const su = H[1].p - H[0].p, sl = L[1].p - L[0].p;
    if (su > flat || sl < -flat) return null;
    if (Math.abs(su) <= flat && Math.abs(sl) <= flat) return null;
    const w0 = up(start) - lo(start), w1 = up(end) - lo(end);
    if (w0 <= 0 || w1 <= 0 || w1 > 0.7 * w0) return null;
    for (let i = end + 1; i < n; i++) {
      if (cs[i].close > up(i)) return mk(i, 1);
      if (cs[i].close < lo(i)) return mk(i, -1);
    }
    return null;
    function mk(i, d) {
      if (n - 1 - i > P.patternRecent) return null;
      return { key: 'tri', name: d > 0 ? '三角持ち合い上抜け' : '三角持ち合い下抜け', dir: d, state: 'confirmed', anchor: end, breakIndex: i,
        points: [], lines: [[{ i: H[0].i, p: H[0].p }, { i: n - 1, p: up(n - 1) }], [{ i: L[0].i, p: L[0].p }, { i: n - 1, p: lo(n - 1) }]],
        target: d > 0 ? up(i) + w0 : lo(i) - w0 };
    }
  }

  const ago = k => k === 0 ? '最新の足で' : `${k}本前に`;
  const S = (group, key, name, score, text, help) => ({ group, key, name, score, text, help });

  // ---------- まとめて分析 ----------
  function analyze(cs) {
    const c = cs.map(k => k.close), n = cs.length, L = n - 1;
    const ind = {
      maF: sma(c, P.maFast), maS: sma(c, P.maShort), maL: sma(c, P.maLong),
      rsi: rsi(c, P.rsi), bb: bollinger(c, P.bb, P.bbK), macd: macd(c), atr: atr(cs, 14),
    };
    const signs = [], markers = [], patterns = [];
    if (n < 120) return { ind, signs, markers, patterns, groups: emptyGroups(), last: cs[L] };
    const unit = ind.atr[L] || 0.02;

    // ===== 流れ =====
    const gc = lastCross(ind.maS, ind.maL, P.crossRecent);
    if (gc) signs.push(gc.dir > 0
      ? S('trend', 'gc', 'ゴールデンクロス', 2, ago(L - gc.i) + '発生', '短い平均線(25本)が長い平均線(75本)を下から上に抜けた。上がり始めの合図')
      : S('trend', 'dc', 'デッドクロス', -2, ago(L - gc.i) + '発生', '短い平均線(25本)が長い平均線(75本)を上から下に抜けた。下がり始めの合図'));
    else {
      const up = ind.maS[L] > ind.maL[L];
      signs.push(S('trend', 'ma', up ? '平均線は上向きの並び' : '平均線は下向きの並び', up ? 1 : -1, up ? '25本線が75本線の上' : '25本線が75本線の下', '短い平均線が長い平均線より上なら上昇の流れ、下なら下降の流れ'));
    }
    for (let i = 1; i < n; i++) {
      const a0 = ind.maS[i - 1], b0 = ind.maL[i - 1], a1 = ind.maS[i], b1 = ind.maL[i];
      if (a0 == null || b0 == null) continue;
      if (a0 <= b0 && a1 > b1) markers.push({ i, dir: 1, text: 'GC' });
      if (a0 >= b0 && a1 < b1) markers.push({ i, dir: -1, text: 'DC' });
    }
    const f = ind.maF, s_ = ind.maS, l_ = ind.maL, k5 = Math.max(0, L - 3);
    if (f[L] > s_[L] && s_[L] > l_[L] && f[L] > f[k5] && s_[L] > s_[k5] && l_[L] > l_[k5])
      signs.push(S('trend', 'po', 'パーフェクトオーダー(上)', 1, '5本>25本>75本で全部上向き', '3本の平均線がきれいに上から順に並んで上向き。強い上昇の流れ'));
    else if (f[L] < s_[L] && s_[L] < l_[L] && f[L] < f[k5] && s_[L] < s_[k5] && l_[L] < l_[k5])
      signs.push(S('trend', 'po', 'パーフェクトオーダー(下)', -1, '5本<25本<75本で全部下向き', '3本の平均線がきれいに下から順に並んで下向き。強い下降の流れ'));

    const ich = ichimoku(cs); ind.ich = ich;
    const ctop = Math.max(ich.sa[L] ?? -Infinity, ich.sb[L] ?? -Infinity), cbot = Math.min(ich.sa[L] ?? Infinity, ich.sb[L] ?? Infinity);
    if (isFinite(ctop) && isFinite(cbot)) {
      const above = c[L] > ctop, below = c[L] < cbot;
      if (above) signs.push(S('trend', 'cloud', '一目 雲の上', 1, '値段が雲より上', '一目均衡表の雲より上にいる間は上昇の流れとされる'));
      if (below) signs.push(S('trend', 'cloud', '一目 雲の下', -1, '値段が雲より下', '一目均衡表の雲より下にいる間は下降の流れとされる'));
      const tk = lastCross(ich.ten, ich.kij, P.crossRecent);
      if (tk) signs.push(tk.dir > 0 ? S('trend', 'tk', '一目 転換線が基準線を上抜け', 1, ago(L - tk.i) + '発生', '一目均衡表の好転。上向きに変わった合図')
                                    : S('trend', 'tk', '一目 転換線が基準線を下抜け', -1, ago(L - tk.i) + '発生', '一目均衡表の逆転。下向きに変わった合図'));
      const chUp = c[L] > c[L - 26], chDn = c[L] < c[L - 26];
      if (ich.ten[L] > ich.kij[L] && above && chUp) signs.push(S('trend', 'sanyaku', '三役好転', 1, '一目の3条件がそろった', '転換線>基準線、雲の上、遅行スパンが値段の上。一目均衡表で最も強い買いの形'));
      if (ich.ten[L] < ich.kij[L] && below && chDn) signs.push(S('trend', 'sanyaku', '三役逆転', -1, '一目の3条件がそろった', '転換線<基準線、雲の下、遅行スパンが値段の下。一目均衡表で最も強い売りの形'));
    }
    const ps = psar(cs); ind.psar = ps.sar;
    if (ps.dir[L] === 1) signs.push(S('trend', 'psar', 'パラボリック 上昇中', 1, ps.dir[L - 1] === -1 ? '最新の足で上向きに転換' : '点が値段の下', 'パラボリックSARの点が値段の下にある間は上昇の流れ'));
    else if (ps.dir[L] === -1) signs.push(S('trend', 'psar', 'パラボリック 下降中', -1, ps.dir[L - 1] === 1 ? '最新の足で下向きに転換' : '点が値段の上', 'パラボリックSARの点が値段の上にある間は下降の流れ'));
    const dmi = adx(cs);
    if (dmi.adx[L] != null) {
      const a_ = dmi.adx[L];
      if (a_ >= 25) signs.push(dmi.pdi[L] > dmi.mdi[L]
        ? S('trend', 'adx', '強い上昇トレンド(ADX)', 1, `ADX ${a_.toFixed(0)}`, 'ADXが25以上で流れが強く、+DIが上なので上向きの勢いが強い')
        : S('trend', 'adx', '強い下降トレンド(ADX)', -1, `ADX ${a_.toFixed(0)}`, 'ADXが25以上で流れが強く、-DIが上なので下向きの勢いが強い'));
      else if (a_ < 20) signs.push(S('trend', 'adx', 'レンジ相場(ADX)', 0, `ADX ${a_.toFixed(0)}`, 'ADXが20未満は方向感のない もみ合い。流れに乗る売買は苦手な場面'));
    }
    const piv = pivots(cs, P.pivot);
    const Hs = piv.filter(x => x.type === 'H').slice(-2), Ls = piv.filter(x => x.type === 'L').slice(-2);
    if (Hs.length === 2 && Ls.length === 2) {
      if (Hs[1].p > Hs[0].p && Ls[1].p > Ls[0].p) signs.push(S('trend', 'dow', 'ダウ理論 上昇', 1, '高値も安値も切り上げ', '直近の山も谷も前より高い。上昇トレンドが続いている形'));
      else if (Hs[1].p < Hs[0].p && Ls[1].p < Ls[0].p) signs.push(S('trend', 'dow', 'ダウ理論 下降', -1, '高値も安値も切り下げ', '直近の山も谷も前より低い。下降トレンドが続いている形'));
    }

    // ===== 勢い =====
    const mc = lastCross(ind.macd.line, ind.macd.sig, 3);
    if (mc) signs.push(mc.dir > 0 ? S('mom', 'macd', 'MACD 買いクロス', 1, ago(L - mc.i) + '発生', 'MACDがシグナル線を上に抜けた。上向きの勢いが出てきた')
                                  : S('mom', 'macd', 'MACD 売りクロス', -1, ago(L - mc.i) + '発生', 'MACDがシグナル線を下に抜けた。下向きの勢いが出てきた'));
    const r = ind.rsi[L];
    if (r >= 70) signs.push(S('mom', 'rsi', 'RSI 買われすぎ', -1, `RSI ${r.toFixed(0)}`, '70以上は上がりすぎ。反落(下げ)に注意'));
    else if (r <= 30) signs.push(S('mom', 'rsi', 'RSI 売られすぎ', 1, `RSI ${r.toFixed(0)}`, '30以下は下がりすぎ。反発(上げ)に注意'));
    const st = stoch(cs); ind.stoch = st;
    const sc = lastCross(st.k, st.d, 2);
    if (sc && sc.dir > 0 && st.d[sc.i] < 25) signs.push(S('mom', 'stoch', 'ストキャス 底から上向き', 1, `%K ${st.k[L].toFixed(0)}`, '下がりすぎの所(20付近)で%Kが%Dを上抜けた。反発の合図'));
    if (sc && sc.dir < 0 && st.d[sc.i] > 75) signs.push(S('mom', 'stoch', 'ストキャス 天井から下向き', -1, `%K ${st.k[L].toFixed(0)}`, '上がりすぎの所(80付近)で%Kが%Dを下抜けた。反落の合図'));
    const rc = rci(c, 9);
    if (rc[L] <= -80 && rc[L] > rc[L - 1]) signs.push(S('mom', 'rci', 'RCI 底から反転', 1, `RCI ${rc[L].toFixed(0)}`, 'RCIが-80以下の底から上を向いた。売られすぎからの戻り'));
    if (rc[L] >= 80 && rc[L] < rc[L - 1]) signs.push(S('mom', 'rci', 'RCI 天井から反転', -1, `RCI ${rc[L].toFixed(0)}`, 'RCIが+80以上の天井から下を向いた。買われすぎからの下げ'));
    const cc = cci(cs, 20);
    for (let i = L; i >= L - 2; i--) {
      if (cc[i - 1] < -100 && cc[i] >= -100) { signs.push(S('mom', 'cci', 'CCI -100から復帰', 1, ago(L - i) + '発生', 'CCIが売られすぎの-100から戻ってきた。反発の合図')); break; }
      if (cc[i - 1] > 100 && cc[i] <= 100) { signs.push(S('mom', 'cci', 'CCI +100から下落', -1, ago(L - i) + '発生', 'CCIが買われすぎの+100から落ちてきた。反落の合図')); break; }
    }
    const dev = c.map((x, i) => ind.maS[i] == null ? null : (x - ind.maS[i]) / ind.maS[i] * 100);
    const dw = dev.slice(Math.max(0, L - 200), L).filter(x => x != null);
    if (dw.length > 50) {
      const mu = dw.reduce((a, b) => a + b) / dw.length, sd = Math.sqrt(dw.reduce((a, b) => a + (b - mu) ** 2, 0) / dw.length);
      if (sd > 0 && dev[L] > mu + 2.5 * sd) signs.push(S('mom', 'kairi', '平均線から上に離れすぎ', -1, `乖離 ${dev[L].toFixed(2)}%`, '25本平均線から普段より大きく上に離れた。戻りやすい'));
      if (sd > 0 && dev[L] < mu - 2.5 * sd) signs.push(S('mom', 'kairi', '平均線から下に離れすぎ', 1, `乖離 ${dev[L].toFixed(2)}%`, '25本平均線から普段より大きく下に離れた。戻りやすい'));
    }
    if (Hs.length === 2 && L - Hs[1].i <= 15 && Hs[1].p > Hs[0].p && ind.rsi[Hs[1].i] < ind.rsi[Hs[0].i] - 3)
      signs.push(S('mom', 'div', '弱気ダイバージェンス', -1, '高値更新でもRSIは下がった', '値段は高値を更新したのに勢い(RSI)は前より弱い。上げの力が尽きかけている'));
    if (Ls.length === 2 && L - Ls[1].i <= 15 && Ls[1].p < Ls[0].p && ind.rsi[Ls[1].i] > ind.rsi[Ls[0].i] + 3)
      signs.push(S('mom', 'div', '強気ダイバージェンス', 1, '安値更新でもRSIは上がった', '値段は安値を更新したのに勢い(RSI)は前より強い。下げの力が尽きかけている'));
    const bu = ind.bb.up[L], bl = ind.bb.lo[L];
    if (c[L] > bu) signs.push(S('mom', 'bb', 'バンド上抜け(行き過ぎ)', -1, '+2σより上', '普段の値動きの範囲を上に飛び出した。戻りやすいが、強い上昇の始まりのこともある'));
    else if (c[L] < bl) signs.push(S('mom', 'bb', 'バンド下抜け(行き過ぎ)', 1, '-2σより下', '普段の値動きの範囲を下に飛び出した。戻りやすいが、強い下落の始まりのこともある'));

    // ===== 形 =====
    for (const top of [true, false]) { const p = headShoulders(cs, piv, ind.atr, top); if (p) patterns.push(p); }
    for (const k of [3, 2]) for (const top of [true, false]) {
      const p = multiTop(cs, piv, ind.atr, top, k);
      if (p && !patterns.some(x => x.state === 'confirmed' && x.dir === p.dir)) patterns.push(p);
    }
    const tri = triangle(cs, piv, ind.atr); if (tri) patterns.push(tri);
    const HELP = {
      hs: '山が3つ(真ん中が一番高い)できて、谷を結んだ線(ネックライン)を下に割った。天井の形',
      ihs: '谷が3つ(真ん中が一番低い)できて、山を結んだ線(ネックライン)を上に抜けた。底の形',
      dtop: '同じくらいの高さの山が2つできて、間の谷を下に割った。天井の形', dbot: '同じくらいの深さの谷が2つできて、間の山を上に抜けた。底の形',
      ttop: '同じくらいの高さの山が3つできて、谷を下に割った。天井の形', tbot: '同じくらいの深さの谷が3つできて、山を上に抜けた。底の形',
      tri: '値動きがだんだん狭くなった三角形から飛び出した。抜けた方向に動きやすい',
    };
    for (const p of patterns) {
      if (p.state === 'confirmed') {
        signs.push(S('pattern', p.key, p.key === 'tri' ? p.name : `${p.name} 完成`, p.key === 'hs' || p.key === 'ihs' ? 3 * p.dir : 2 * p.dir, `${ago(L - p.breakIndex)}${p.dir < 0 ? '割れた' : '抜けた'}`, HELP[p.key]));
        markers.push({ i: p.breakIndex, dir: p.dir, text: p.name.replace('持ち合い', '') });
      } else {
        signs.push(S('pattern', p.key, `${p.name} できかけ`, p.dir, `ネックライン ${p.neckNow.toFixed(3)} が分かれ目`, (p.key === 'hs' ? '三尊' : '逆三尊') + 'の形ができつつある。ネックラインを抜けたら完成(まだ確定ではない)'));
      }
    }

    // ===== 値動き =====
    const N = 36; let rh = -Infinity, rl = Infinity; for (let i = L - N; i < L - 1; i++) { rh = Math.max(rh, cs[i].high); rl = Math.min(rl, cs[i].low); }
    for (let i = L; i >= L - 1; i--) {
      if (c[i] > rh && c[i - 1] <= rh) { const tight = rh - rl < 6 * unit; signs.push(S('price', 'range', tight ? 'もみ合い(箱)を上抜け' : '直近3時間の高値を上抜け', tight ? 2 : 1, ago(L - i) + '発生', '直近の値動きの上限を超えた。上に走りやすい')); break; }
      if (c[i] < rl && c[i - 1] >= rl) { const tight = rh - rl < 6 * unit; signs.push(S('price', 'range', tight ? 'もみ合い(箱)を下抜け' : '直近3時間の安値を下抜け', tight ? -2 : -1, ago(L - i) + '発生', '直近の値動きの下限を割った。下に走りやすい')); break; }
    }
    const old = piv.filter(x => x.i < L - 3 && x.i > L - 300), tolH = 0.5 * unit; let lvl = null;
    for (const a of old) {
      const touches = old.filter(b => Math.abs(b.p - a.p) <= tolH).length;
      if (touches >= 2) for (let i = L; i >= L - 2; i--) {
        if (c[i - 1] <= a.p && c[i] > a.p + 0.1 * unit) { lvl = { dir: 1, p: a.p, i, t: touches }; break; }
        if (c[i - 1] >= a.p && c[i] < a.p - 0.1 * unit) { lvl = { dir: -1, p: a.p, i, t: touches }; break; }
      }
      if (lvl) break;
    }
    if (lvl) signs.push(S('price', 'level', lvl.dir > 0 ? '水平線を上抜け' : '水平線を下抜け', lvl.dir, `${lvl.p.toFixed(3)}(${lvl.t}回止められた所)`, lvl.dir > 0 ? '何度も上値を止めていた価格を超えた。そこが今度は支えになりやすい' : '何度も下値を支えていた価格を割った。そこが今度は重しになりやすい'));
    const day = t => Math.floor((t + 3 * 3600) / 86400);
    const today = day(cs[L].time); let ph = -Infinity, pl = Infinity, pd = null;
    for (let i = L; i >= 0; i--) { const d = day(cs[i].time); if (d === today) continue; if (pd == null) pd = d; if (d !== pd) break; ph = Math.max(ph, cs[i].high); pl = Math.min(pl, cs[i].low); }
    if (pd != null) for (let i = L; i >= L - 2; i--) {
      if (c[i] > ph && c[i - 1] <= ph) { signs.push(S('price', 'pday', '前日の高値を上抜け', 1, ph.toFixed(3), '前の日の一番高い値段を超えた。多くの人が意識する節目')); break; }
      if (c[i] < pl && c[i - 1] >= pl) { signs.push(S('price', 'pday', '前日の安値を下抜け', -1, pl.toFixed(3), '前の日の一番安い値段を割った。多くの人が意識する節目')); break; }
    }
    const k0 = cs[L], k1 = cs[L - 1], k2 = cs[L - 2], body = k => Math.abs(k.close - k.open), bull = k => k.close > k.open;
    if (!bull(k1) && bull(k0) && k0.open <= k1.close && k0.close >= k1.open && body(k0) > body(k1) && body(k0) > 0.3 * unit)
      signs.push(S('price', 'candle', '陽の包み足', 1, '最新の足', '前の陰線をまるごと包む陽線。下げから上げへの切り替わり'));
    if (bull(k1) && !bull(k0) && k0.open >= k1.close && k0.close <= k1.open && body(k0) > body(k1) && body(k0) > 0.3 * unit)
      signs.push(S('price', 'candle', '陰の包み足', -1, '最新の足', '前の陽線をまるごと包む陰線。上げから下げへの切り替わり'));
    const rng = k0.high - k0.low, lw = Math.min(k0.open, k0.close) - k0.low, uw = k0.high - Math.max(k0.open, k0.close);
    if (rng > 0.6 * unit && lw >= 2 * body(k0) && lw >= 0.6 * rng && k0.low <= ll(cs, L - 1, 10))
      signs.push(S('price', 'candle', '長い下ヒゲ', 1, '最新の足', '安値を付けたあと大きく押し戻された。下で買いが強い'));
    if (rng > 0.6 * unit && uw >= 2 * body(k0) && uw >= 0.6 * rng && k0.high >= hh(cs, L - 1, 10))
      signs.push(S('price', 'candle', '長い上ヒゲ', -1, '最新の足', '高値を付けたあと大きく押し戻された。上で売りが強い'));
    if (!bull(k2) && body(k2) > 0.6 * unit && body(k1) < 0.3 * body(k2) && bull(k0) && k0.close > (k2.open + k2.close) / 2)
      signs.push(S('price', 'candle', '明けの明星', 1, '直近3本', '大きな陰線→小さな足→大きな陽線。底打ちの形'));
    if (bull(k2) && body(k2) > 0.6 * unit && body(k1) < 0.3 * body(k2) && !bull(k0) && k0.close < (k2.open + k2.close) / 2)
      signs.push(S('price', 'candle', '宵の明星', -1, '直近3本', '大きな陽線→小さな足→大きな陰線。天井の形'));
    if ([k2, k1, k0].every(k => bull(k) && body(k) > 0.4 * unit) && k0.close > k1.close && k1.close > k2.close)
      signs.push(S('price', 'candle', '赤三兵', 1, '直近3本', 'しっかりした陽線が3本続けて上がった。上昇の始まり'));
    if ([k2, k1, k0].every(k => !bull(k) && body(k) > 0.4 * unit) && k0.close < k1.close && k1.close < k2.close)
      signs.push(S('price', 'candle', '黒三兵', -1, '直近3本', 'しっかりした陰線が3本続けて下がった。下落の始まり'));

    return { ind, signs, markers, patterns, groups: groupScore(signs), last: cs[L] };
  }

  function emptyGroups() { const g = {}; for (const x of GROUPS) g[x.key] = 0; return g; }
  function groupScore(signs) {
    const g = emptyGroups();
    for (const s of signs) g[s.group] += s.score;
    for (const k in g) g[k] = Math.max(-P.groupCap[k], Math.min(P.groupCap[k], g[k]));
    return g;
  }

  function trendOf(cs) {
    const c = cs.map(k => k.close), L = c.length - 1;
    const s = sma(c, P.maShort), l = sma(c, P.maLong);
    if (s[L] == null || l[L] == null) return { dir: 0, text: 'データ不足' };
    const slope = s[L] - s[Math.max(0, L - 5)];
    if (s[L] > l[L] && slope > 0) return { dir: 1, text: '上昇' };
    if (s[L] < l[L] && slope < 0) return { dir: -1, text: '下降' };
    return { dir: 0, text: 'もみ合い' };
  }

  // 5分足の分析 + 上の時間足 → 判定と信頼度
  function overall(a5, t15, t60) {
    const g = { ...a5.groups, higher: Math.max(-P.groupCap.higher, Math.min(P.groupCap.higher, (t15?.dir || 0) + (t60?.dir || 0))) };
    let bull = 0, bear = 0, sum = 0;
    for (const x of GROUPS) { const v = g[x.key], cap = P.groupCap[x.key]; if (v >= 1) bull++; if (v <= -1) bear++; sum += v / cap; }
    const lean = sum > 0 ? 1 : sum < 0 ? -1 : 0;
    const conf = Math.round(Math.max(0, lean * sum) / GROUPS.length * 100);
    let judge = 'wait';
    if (bull >= P.needGroups && bear <= 1 && lean > 0) judge = 'buy';
    if (bear >= P.needGroups && bull <= 1 && lean < 0) judge = 'sell';
    const total = Object.values(g).reduce((a, b) => a + b, 0);
    return { groups: g, bull, bear, lean, conf, judge, total };
  }

  function closedOnly(cs, sec, nowSec) {
    return cs.length && cs[cs.length - 1].time + sec > nowSec ? cs.slice(0, -1) : cs;
  }

  // =========================================================
  // 通知を決める(サーバーと検証で共通)
  // =========================================================
  const JP = { buy: '買い寄り', sell: '売り寄り', wait: '様子見' };
  function decide(st, ctx) {
    st = { judge: 'wait', notifiedJudge: null, notifiedAt: 0, seen: [], ...(st || {}) };
    const notes = [], { ov, time } = ctx;
    const recentSame = st.notifiedJudge === ov.judge && time - st.notifiedAt < 30 * 60;
    if (ov.judge !== 'wait' && ov.judge !== st.judge && !recentSame) {
      const d = ov.judge === 'buy' ? 1 : -1;
      const top = ctx.a5.signs.filter(s => Math.sign(s.score) === d).sort((a, b) => Math.abs(b.score) - Math.abs(a.score)).map(s => s.name).slice(0, 3);
      notes.push({ kind: ov.judge, dir: d, conf: ov.conf, title: `ドル円 ${JP[ov.judge]}`, body: top.join('・') });
      st.notifiedJudge = ov.judge; st.notifiedAt = time;
    }
    const nowIds = [];
    for (const [tf, a, cs] of [[ctx.tf5 || '5分足', ctx.a5, ctx.cs5], ['15分足', ctx.a15, ctx.cs15]]) {
      if (!a || !cs) continue;
      for (const p of a.patterns.filter(p => p.state === 'confirmed' && MAJOR.includes(p.key))) {
        const id = `${tf}-${p.key}-${cs[p.anchor].time}`; nowIds.push(id);
        if (!st.seen.includes(id)) notes.push({ kind: p.key, dir: p.dir, conf: ov.conf, title: `ドル円 ${tf}で${p.name}${p.key === 'tri' ? '' : '完成'}`, body: p.target ? `目安 ${p.target.toFixed(3)}` : '' });
      }
    }
    st.seen = [...new Set([...nowIds, ...st.seen])].slice(0, 40);
    st.judge = ov.judge;
    return { st, notes };
  }

  // =========================================================
  // 仮の売買(1万通貨・スプレッド込み)
  //   scalp=ど短期(±10銭)  swing=短期(逆の通知でドテン)
  //   probes=通知ごとの当たり外れ(±10銭のどちらに先に届いたか。持ち玉と関係なく全部)
  // =========================================================
  function newBook() { return { scalp: null, swing: null, probes: [], realized: 0, skipped: 0 }; }
  const yen = (dir, entry, exitBid) => {
    const pnl = dir > 0 ? exitBid - (entry + P.spread) : entry - (exitBid + P.spread);
    return Math.round(pnl * P.lot);
  };
  function hitTPSL(pos, bar) {
    const d = pos.dir, e = pos.entry, s = P.spread;
    if (d > 0) { const tp = e + s + P.tp, sl = e + s - P.sl; if (bar.low <= sl) return { exit: sl, res: 'sl' }; if (bar.high >= tp) return { exit: tp, res: 'tp' }; }
    else { const tp = e - P.tp - s, sl = e + P.sl - s; if (bar.high >= sl) return { exit: sl, res: 'sl' }; if (bar.low <= tp) return { exit: tp, res: 'tp' }; }
    return null;
  }
  function onBar(book, bar) {
    const closed = [], resolved = [];
    if (book.scalp && bar.time > book.scalp.time) {
      const h = hitTPSL(book.scalp, bar);
      if (h) { const p = book.scalp; const pnl = yen(p.dir, p.entry, h.exit); book.realized += pnl;
        closed.push({ strategy: 'scalp', dir: p.dir, kind: p.kind, conf: p.conf, entry_time: p.time + 300, entry: p.entry, exit_time: bar.time + 300, exit: h.exit, pnl, reason: h.res }); book.scalp = null; }
    }
    book.probes = book.probes.filter(pr => {
      if (bar.time <= pr.time) return true;
      const h = hitTPSL(pr, bar); if (!h) return true;
      resolved.push({ ...pr, win: h.res === 'tp', exit_time: bar.time + 300 }); return false;
    });
    return { closed, resolved };
  }
  function equity(book, bid) {
    let open = 0; for (const p of [book.scalp, book.swing]) if (p) open += yen(p.dir, p.entry, bid);
    return P.capital + book.realized + open;
  }
  function usedMargin(book, bid) { return [book.scalp, book.swing].filter(Boolean).length * bid * P.lot / P.lev; }
  // time = 判定した足が閉じた時刻、bid = その時の値段
  function onNotes(book, notes, time, bid) {
    const closed = [];
    for (const n of notes) {
      book.probes.push({ id: n.id, kind: n.kind, dir: n.dir, conf: n.conf, entry: bid, time: time - 300 });
      const canOpen = () => equity(book, bid) - usedMargin(book, bid) >= bid * P.lot / P.lev;
      if (!book.scalp) { if (canOpen()) book.scalp = { dir: n.dir, entry: bid, time: time - 300, kind: n.kind, conf: n.conf }; else book.skipped++; }
      if (book.swing && book.swing.dir !== n.dir) {
        const p = book.swing, pnl = yen(p.dir, p.entry, bid); book.realized += pnl;
        closed.push({ strategy: 'swing', dir: p.dir, kind: p.kind, conf: p.conf, entry_time: p.time + 300, entry: p.entry, exit_time: time, exit: bid, pnl, reason: 'reverse' });
        book.swing = null;
      }
      if (!book.swing) { if (canOpen()) book.swing = { dir: n.dir, entry: bid, time: time - 300, kind: n.kind, conf: n.conf }; else book.skipped++; }
    }
    return { closed };
  }

  return { P, GROUPS, MAJOR, JP, sma, ema, rsi, macd, pivots, analyze, trendOf, overall, closedOnly, decide, newBook, onBar, onNotes, equity };
})();


// =========================================================
// ドル円ナビ 過去データ検証(サーバーの定期実行と同じ手順を5分ごとに再現する)
// =========================================================
const FXBT = (() => {
  function lastClosedIdx(cs, sec, T, from) {
    let j = from; while (j + 1 < cs.length && cs[j + 1].time + sec <= T) j++;
    return j;
  }
  // c5,c15,c60: 古い順の足(全部確定済み)
  async function run(c5, c15, c60, onProgress) {
    const W = 400, book = FXA.newBook(), trades = [], notes = [], eq = [];
    let st = null, j15 = -1, j60 = -1, a15 = null, t15 = null, t60 = null, w15 = null, nid = 0;
    const counts = { buy: 0, sell: 0, wait: 0 };
    const start = 300;
    for (let i = start; i < c5.length; i++) {
      const bar = c5[i], T = bar.time + 300;
      const r = FXA.onBar(book, bar);
      trades.push(...r.closed);
      for (const p of r.resolved) { const n = notes[p.id]; if (n) { n.win = p.win; n.exit_time = p.exit_time; } }
      const w5 = c5.slice(Math.max(0, i - W + 1), i + 1);
      const a5 = FXA.analyze(w5);
      const n15 = lastClosedIdx(c15, 900, T, Math.max(j15, 0));
      if (n15 !== j15 && n15 >= 0 && c15[n15].time + 900 <= T) { j15 = n15; w15 = c15.slice(Math.max(0, j15 - W + 1), j15 + 1); a15 = FXA.analyze(w15); t15 = FXA.trendOf(w15); }
      const n60 = lastClosedIdx(c60, 3600, T, Math.max(j60, 0));
      if (n60 !== j60 && n60 >= 0 && c60[n60].time + 3600 <= T) { j60 = n60; t60 = FXA.trendOf(c60.slice(Math.max(0, j60 - 200), j60 + 1)); }
      const ov = FXA.overall(a5, t15, t60);
      counts[ov.judge]++;
      const d = FXA.decide(st, { time: T, a5, a15, cs5: w5, cs15: w15, ov });
      st = d.st;
      for (const n of d.notes) { n.id = nid++; n.time = T; n.price = bar.close; n.conf = ov.conf; notes.push(n); }
      const o = FXA.onNotes(book, d.notes, T, bar.close);
      trades.push(...o.closed);
      if (i % 12 === 0) eq.push({ t: T, e: FXA.equity(book, bar.close), s: book.realized });
      if (onProgress && i % 500 === 0) { onProgress(i, c5.length); await new Promise(r => setTimeout(r, 0)); }
    }
    return { trades, notes, eq, counts, skipped: book.skipped, from: c5[start]?.time, to: c5[c5.length - 1]?.time };
  }

  // 集計(画面の統計と同じ形)
  function summarize(trades, notes, capital = FXA.P.capital) {
    const strat = {};
    for (const k of ['scalp', 'swing']) {
      const t = trades.filter(x => x.strategy === k).sort((a, b) => a.exit_time - b.exit_time);
      let eqv = 0, peak = 0, dd = 0;
      for (const x of t) { eqv += x.pnl; peak = Math.max(peak, eqv); dd = Math.max(dd, peak - eqv); }
      const wins = t.filter(x => x.pnl > 0).length;
      strat[k] = { n: t.length, wins, rate: t.length ? wins / t.length : null, pnl: eqv, maxdd: dd,
        avgWin: wins ? t.filter(x => x.pnl > 0).reduce((a, b) => a + b.pnl, 0) / wins : 0,
        avgLoss: t.length - wins ? t.filter(x => x.pnl <= 0).reduce((a, b) => a + b.pnl, 0) / (t.length - wins) : 0 };
    }
    const done = notes.filter(n => n.win != null);
    const byConf = [];
    for (let b = 0; b < 100; b += 10) {
      const x = done.filter(n => (n.kind === 'buy' || n.kind === 'sell') && n.conf >= b && n.conf < b + 10);
      if (x.length) byConf.push({ from: b, to: b + 9, n: x.length, wins: x.filter(n => n.win).length });
    }
    const byKind = {};
    for (const n of done) { const k = byKind[n.kind] || (byKind[n.kind] = { n: 0, wins: 0 }); k.n++; if (n.win) k.wins++; }
    return { strat, byConf, byKind, total: strat.scalp.pnl + strat.swing.pnl, capital, notes: notes.length };
  }

  return { run, summarize };
})();


const GMO = "https://forex-api.coin.z.com/public/v1";
const SYMBOL = "USD_JPY";
const SEC: Record<string, number> = { "1min": 60, "5min": 300, "15min": 900, "30min": 1800, "1hour": 3600, "4hour": 14400, "1day": 86400 };
const NEED: Record<string, number> = { "1min": 300, "5min": 450, "15min": 450, "30min": 300, "1hour": 300, "4hour": 300, "1day": 300 };
const APP_URL = Deno.env.get("APP_URL") ?? "";
const SERVER_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (Object.values(JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"))[0] as string);
const sb = createClient(Deno.env.get("SUPABASE_URL")!, SERVER_KEY);
webpush.setVapidDetails("mailto:fx-navi@example.com", Deno.env.get("VAPID_PUBLIC_KEY")!, Deno.env.get("VAPID_PRIVATE_KEY")!);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

function bizDate(ms: number) {
  const d = new Date(ms + 9 * 3600e3 - 6 * 3600e3);
  return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCDate()).padStart(2, "0");
}
const cache = new Map<string, { at: number; data: any[] }>();
async function candles(interval: string) {
  const hit = cache.get(interval);
  if (hit && Date.now() - hit.at < 20e3) return hit.data;
  let rows: any[] = [];
  const conv = (k: any) => ({ time: Math.floor(+k.openTime / 1000), open: +k.open, high: +k.high, low: +k.low, close: +k.close });
  if (SEC[interval] >= 14400) {
    const y = new Date(Date.now() + 9 * 3600e3).getUTCFullYear();
    for (const yy of [y - 1, y]) {
      const j = await fetch(`${GMO}/klines?symbol=${SYMBOL}&priceType=BID&interval=${interval}&date=${yy}`).then(r => r.json());
      rows.push(...(j.data ?? []).map(conv));
    }
  } else {
    for (let back = 0; back < 25 && rows.length < NEED[interval]; back++) {
      const j = await fetch(`${GMO}/klines?symbol=${SYMBOL}&priceType=BID&interval=${interval}&date=${bizDate(Date.now() - back * 86400e3)}`).then(r => r.json());
      rows = [...(j.data ?? []).map(conv), ...rows];
    }
  }
  rows.sort((a, b) => a.time - b.time);
  const uniq = rows.filter((k, i) => i === 0 || k.time !== rows[i - 1].time).slice(-NEED[interval] - 50);
  cache.set(interval, { at: Date.now(), data: uniq });
  return uniq;
}

// 1時間足B: 新しく入らない時間(日本時間)。20時〜24時、FOMC声明の日の0〜6時、日銀会合の結果の日の11〜14時
const FOMC_JST = ["2026-01-29","2026-03-19","2026-04-30","2026-06-18","2026-07-30","2026-09-17","2026-10-29","2026-12-10",
  "2027-01-28","2027-03-18","2027-04-29","2027-06-10","2027-07-29","2027-09-16","2027-10-28","2027-12-09"];
const BOJ_JST = ["2026-01-23","2026-03-19","2026-04-28","2026-06-16","2026-07-31","2026-09-18","2026-10-30","2026-12-18"]; // 2027年分は発表されたら足す
function blockedB(t: number) {
  const d = new Date((t + 9 * 3600) * 1000), date = d.toISOString().slice(0, 10), h = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (h >= 20) return true;
  if (FOMC_JST.includes(date) && h < 6) return true;
  if (BOJ_JST.includes(date) && h >= 11 && h < 14) return true;
  return false;
}

// 過去の的中率(検証の結果から)
async function calibMap() {
  const { data } = await sb.from("fx_calib").select("*");
  const m: Record<string, { n: number; wins: number }> = {};
  for (const r of data ?? []) m[r.key] = { n: r.n, wins: r.wins };
  return m;
}
function calibText(m: any, note: any) {
  const key = (note.kind === "buy" || note.kind === "sell") ? `conf:${Math.min(90, Math.floor(note.conf / 10) * 10)}` : `kind:${note.kind}`;
  const c = m[key]; if (!c || c.n < 10) return "過去データ少なめ";
  return `過去の的中率${Math.round(c.wins / c.n * 100)}%(${c.n}回)`;
}

async function scan() {
  const st = await fetch(`${GMO}/status`).then(r => r.json()).catch(() => null);
  if (st?.data?.status !== "OPEN") return { skipped: st?.data?.status ?? "unknown" };
  const now = Math.floor(Date.now() / 1000);
  const [c5, c15, c60] = await Promise.all(["5min", "15min", "1hour"].map(candles));
  const cs5 = FXA.closedOnly(c5, 300, now), cs15 = FXA.closedOnly(c15, 900, now), cs60 = FXA.closedOnly(c60, 3600, now);
  const last = cs5[cs5.length - 1], T = last.time + 300, price = last.close;

  const { data: row } = await sb.from("fx_state").select("*").eq("id", 1).maybeSingle();
  const book = row?.book ?? FXA.newBook();
  const bookH = row?.book_h1 ?? FXA.newBook();
  const bookHB = row?.book_h1b ?? { ...FXA.newBook(), startedAt: new Date().toISOString() };
  let lastBar = row?.last_bar ?? last.time;

  // ① 前回から確定した足で、持ち玉の決済と通知の当たり外れを確かめる
  const closedTrades: any[] = [];
  const closedH: any[] = [], closedHB: any[] = [];
  for (const bar of cs5.filter((k: any) => k.time > lastBar)) {
    const r = FXA.onBar(book, bar), r2 = FXA.onBar(bookH, bar), r3 = FXA.onBar(bookHB, bar);
    closedTrades.push(...r.closed); closedH.push(...r2.closed); closedHB.push(...r3.closed);
    for (const p of [...r.resolved, ...r2.resolved]) if (p.id) await sb.from("fx_notices").update({ win: p.win, exit_time: new Date(p.exit_time * 1000).toISOString() }).eq("id", p.id);
  }
  lastBar = last.time;

  // ② 判定
  const w5 = cs5.slice(-400), w15 = cs15.slice(-400);
  const a5 = FXA.analyze(w5), a15 = FXA.analyze(w15);
  const t15 = FXA.trendOf(cs15), t60 = FXA.trendOf(cs60);
  const ov = FXA.overall(a5, t15, t60);
  const d = FXA.decide(row?.eng ?? null, { time: T, a5, a15, cs5: w5, cs15: w15, ov });

  // ③ 通知を記録 → 仮の売買
  const calib = d.notes.length ? await calibMap() : {};
  for (const n of d.notes) {
    n.calib = calibText(calib, n);
    const { data: ins } = await sb.from("fx_notices").insert({ kind: n.kind, dir: n.dir, conf: n.conf, title: n.title, body: n.body, price, source: "live", calib: n.calib }).select("id").single();
    n.id = ins?.id;
  }
  const o = FXA.onNotes(book, d.notes, T, price);
  closedTrades.push(...o.closed);

  // ④ 1時間足: 足が確定したときだけ判定する(通知はこちらだけ)
  const lastH = cs60[cs60.length - 1];
  let engH = row?.eng_h1 ?? null, judgeH = row?.judge_h1 ?? "wait", confH = row?.conf_h1 ?? 0, h1Bar = row?.h1_last_bar ?? 0;
  let notesH: any[] = [], t4: any = null, t1d: any = null;
  if (lastH && lastH.time > h1Bar) {
    const [c4, c1d] = await Promise.all([candles("4hour"), candles("1day")]);
    t4 = FXA.trendOf(FXA.closedOnly(c4, 14400, now)); t1d = FXA.trendOf(FXA.closedOnly(c1d, 86400, now));
    const wH = cs60.slice(-400), aH = FXA.analyze(wH), ovH = FXA.overall(aH, t4, t1d);
    const dH = FXA.decide(engH, { time: lastH.time + 3600, a5: aH, a15: null, cs5: wH, cs15: null, ov: ovH, tf5: "1時間足" });
    engH = dH.st; notesH = dH.notes; judgeH = ovH.judge; confH = ovH.conf; h1Bar = lastH.time;
    for (const n of notesH) {
      const { data: ins } = await sb.from("fx_notices").insert({ kind: n.kind, dir: n.dir, conf: n.conf, title: n.title + (n.kind === "buy" || n.kind === "sell" ? "(1時間足)" : ""), body: n.body, price: lastH.close, source: "live_h1" }).select("id").single();
      n.id = ins?.id;
    }
    closedH.push(...FXA.onNotes(bookH, notesH, lastH.time + 3600, lastH.close).closed);
    // B: 入らない時間の通知は見送る(持ち玉はそのまま)
    if (!blockedB(lastH.time + 3600 - 1)) closedHB.push(...FXA.onNotes(bookHB, notesH.map((n: any) => ({ ...n, id: null })), lastH.time + 3600, lastH.close).closed);
  }
  const ins = (src: string, list: any[]) => list.length ? sb.from("fx_trades").insert(list.map((t: any) => ({
    source: src, strategy: t.strategy, dir: t.dir, kind: t.kind, conf: t.conf, entry: t.entry, exit: t.exit, pnl: t.pnl, reason: t.reason,
    entry_time: new Date(t.entry_time * 1000).toISOString(), exit_time: new Date(t.exit_time * 1000).toISOString(),
  }))) : null;
  await ins("live", closedTrades); await ins("live_h1", closedH); await ins("live_h1b", closedHB);

  await sb.from("fx_state").upsert({ id: 1, judge: ov.judge, total: ov.total, conf: ov.conf, price, eng: d.st, book, last_bar: lastBar,
    book_h1: bookH, book_h1b: bookHB, eng_h1: engH, judge_h1: judgeH, conf_h1: confH, h1_last_bar: h1Bar, updated_at: new Date().toISOString() });

  // ⑤ スマホへ(1時間足の通知だけ)
  let sent = 0;
  if (notesH.length) {
    const { data: subs } = await sb.from("fx_push_subs").select("endpoint, sub");
    for (const s of subs ?? []) for (const n of notesH) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ kind: n.kind, url: APP_URL,
          title: `${n.title}${n.kind === "buy" || n.kind === "sell" ? "(1時間足)" : ""} 信頼度${n.conf}%`, body: `${lastH.close.toFixed(3)}${n.body ? " / " + n.body : ""} / 4時間足:${t4?.text ?? "-"} 日足:${t1d?.text ?? "-"}` }), { TTL: 1800, urgency: "high" });
        sent++;
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("fx_push_subs").delete().eq("endpoint", s.endpoint);
      }
    }
  }
  return { judge: ov.judge, conf: ov.conf, notes5: d.notes.length, judgeH, confH, notesH: notesH.length, trades: closedTrades.length + closedH.length, sent };
}

async function liveStats(src: string) {
  const { data: trades } = await sb.from("fx_trades").select("*").eq("source", src).order("exit_time");
  const nsrc = src === "live_h1b" ? "live_h1" : src;
  const { data: notes } = await sb.from("fx_notices").select("kind, conf, win").eq("source", nsrc);
  const tr = (trades ?? []).map((t: any) => ({ ...t, exit_time: Date.parse(t.exit_time) / 1000 }));
  const sum = FXBT.summarize(tr, notes ?? []);
  let e = FXA.P.capital; const eq = [{ t: tr[0]?.exit_time ?? Math.floor(Date.now() / 1000), e }];
  for (const t of tr) { e += t.pnl; eq.push({ t: t.exit_time, e }); }
  const { data: row } = await sb.from("fx_state").select("book, book_h1, book_h1b, price, updated_at").eq("id", 1).maybeSingle();
  const bk = src === "live_h1" ? row?.book_h1 : src === "live_h1b" ? row?.book_h1b : row?.book;
  const open = bk ? { scalp: bk.scalp, swing: bk.swing, equity: FXA.equity(bk, +row.price), price: +row.price } : null;
  const since = src === "live_h1b" ? (bk?.startedAt ?? null) : (await sb.from("fx_notices").select("at").eq("source", nsrc).order("id").limit(1)).data?.[0]?.at ?? null;
  return { summary: sum, eq, open, since, recent: tr.slice(-20).reverse() };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const u = new URL(req.url); const action = u.searchParams.get("action");
  const authed = req.headers.get("x-cron-key") === Deno.env.get("CRON_KEY");
  try {
    if (action === "candles") {
      const iv = u.searchParams.get("interval") ?? "5min";
      if (!SEC[iv]) return json({ error: "interval" }, 400);
      return json({ interval: iv, candles: await candles(iv) });
    }
    if (action === "subscribe" && req.method === "POST") {
      const { sub } = await req.json();
      if (!sub?.endpoint) return json({ error: "sub" }, 400);
      await sb.from("fx_push_subs").upsert({ endpoint: sub.endpoint, sub });
      return json({ ok: true });
    }
    if (action === "unsubscribe" && req.method === "POST") {
      const { endpoint } = await req.json();
      await sb.from("fx_push_subs").delete().eq("endpoint", endpoint);
      return json({ ok: true });
    }
    if (action === "notices") {
      const { data } = await sb.from("fx_notices").select("*").eq("source", u.searchParams.get("source") === "live" ? "live" : "live_h1").order("id", { ascending: false }).limit(30);
      return json({ notices: data ?? [] });
    }
    if (action === "calib") return json({ calib: await calibMap() });
    if (action === "state") {
      const { data } = await sb.from("fx_state").select("judge_h1, conf_h1, h1_last_bar, updated_at").eq("id", 1).maybeSingle();
      return json({ state: data ?? null });
    }
    if (action === "klines") {
      const iv = u.searchParams.get("interval") ?? "5min", date = u.searchParams.get("date") ?? "";
      if (!SEC[iv] || !/^\d{4}(\d{4})?$/.test(date)) return json({ error: "param" }, 400);
      const j = await fetch(`${GMO}/klines?symbol=${SYMBOL}&priceType=BID&interval=${iv}&date=${date}`).then(r => r.json());
      return json(j);
    }
    if (action === "stats") {
      if (u.searchParams.get("source") === "bt") {
        const { data } = await sb.from("fx_bt").select("*").order("id", { ascending: false }).limit(1).maybeSingle();
        return json({ bt: data ?? null });
      }
      const sq = u.searchParams.get("source");
      return json(await liveStats(sq === "live" ? "live" : sq === "live_h1b" ? "live_h1b" : "live_h1"));
    }
    if (action === "scan") {
      if (!authed) return json({ error: "forbidden" }, 403);
      return json(await scan());
    }
    if (action === "ingest" && req.method === "POST") {
      if (!authed) return json({ error: "forbidden" }, 403);
      const b = await req.json();
      await sb.from("fx_bt").insert({ summary: b.summary, eq: b.eq, meta: b.meta, recent: b.recent });
      if (b.calib?.length) { await sb.from("fx_calib").delete().neq("key", ""); await sb.from("fx_calib").insert(b.calib); }
      return json({ ok: true });
    }
    if (action === "testpush" && req.method === "POST") {
      const { sub } = await req.json();
      await webpush.sendNotification(sub, JSON.stringify({ title: "ドル円ナビ", body: "通知のテストです。届いていればOK", kind: "test", url: APP_URL }));
      return json({ ok: true });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
