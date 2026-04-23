// server.js
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const cors = require('cors');

const API_KEY = process.env.BINANCE_API_KEY;
const API_SECRET = process.env.BINANCE_API_SECRET;
const BASE_URL = process.env.BINANCE_BASE_URL || 'https://fapi.binance.com';
const PORT = process.env.PORT || 3000;

if (!API_KEY || !API_SECRET) {
  console.error('❌ Thiếu BINANCE_API_KEY hoặc BINANCE_API_SECRET trong .env');
  process.exit(1);
}

const app = express();
app.use(cors());

// ====== KÝ REQUEST & SỬA LỆCH THỜI GIAN ======
let timeOffsetMs = 0; // serverTime - localNow
async function syncServerTime() {
  const { data } = await axios.get(`${BASE_URL}/fapi/v1/time`, { timeout: 10000 });
  timeOffsetMs = Number(data.serverTime) - Date.now();
}

function sign(queryString, secret) {
  return crypto.createHmac('sha256', secret).update(queryString).digest('hex');
}

async function signedGet(path, qs = {}, { recvWindow = 10000, retryOnTimeErr = true } = {}) {
  const headers = { 'X-MBX-APIKEY': API_KEY };

  if (timeOffsetMs === 0) {
    await syncServerTime();
  }
  const buildParams = () => {
    const params = new URLSearchParams({
      ...Object.fromEntries(Object.entries(qs).map(([k, v]) => [k, String(v)])),
      timestamp: String(Date.now() + timeOffsetMs),
      recvWindow: String(recvWindow),
    });
    params.append('signature', sign(params.toString(), API_SECRET));
    return params.toString();
  };

  try {
    const { data } = await axios.get(`${BASE_URL}${path}?${buildParams()}`, {
      headers, timeout: 15000,
    });
    return data;
  } catch (err) {
    const code = err?.response?.data?.code;
    if (retryOnTimeErr && (code === -1021 || code === -1022)) {
      await syncServerTime();
      const { data } = await axios.get(`${BASE_URL}${path}?${buildParams()}`, {
        headers, timeout: 15000,
      });
      return data;
    }
    throw err;
  }
}

// ====== API BACKEND ======
// /api/account: trả về tổng và liệt kê assets đáng kể
app.get('/api/account', async (req, res) => {
  try {
    const acc = await signedGet('/fapi/v2/account');

    const totals = {
      walletBalance: acc.totalWalletBalance,
      unrealizedPnL: acc.totalUnrealizedProfit,
      marginBalance: acc.totalMarginBalance,
    };

    const assets = (acc.assets || [])
      .filter(a => Number(a.walletBalance) !== 0 || Number(a.unrealizedProfit) !== 0)
      .sort((a, b) => Number(b.marginBalance) - Number(a.marginBalance))
      .map(a => ({
        asset: a.asset,
        walletBalance: a.walletBalance,
        unrealizedProfit: a.unrealizedProfit,
        marginBalance: a.marginBalance,
        crossUnPnl: a.crossUnPnl,
      }));

    res.json({ ok: true, totals, assets });
  } catch (err) {
    const status = err?.response?.status || 500;
    const data = err?.response?.data || { message: err.message };
    res.status(status).json({ ok: false, error: data });
  }
});

// /api/positions: (tuỳ chọn) PnL theo từng vị thế
app.get('/api/positions', async (req, res) => {
  try {
    const rows = await signedGet('/fapi/v2/positionRisk');
    const positions = rows
      .filter(r => Number(r.positionAmt) !== 0 || Number(r.unRealizedProfit) !== 0)
      .map(r => ({
        symbol: r.symbol,
        positionAmt: r.positionAmt,
        entryPrice: r.entryPrice,
        unRealizedProfit: r.unRealizedProfit,
        leverage: r.leverage,
        marginType: r.marginType,
      }));
    res.json({ ok: true, positions });
  } catch (err) {
    const status = err?.response?.status || 500;
    const data = err?.response?.data || { message: err.message };
    res.status(status).json({ ok: false, error: data });
  }
});

// ====== UI WEB (HTML + Tailwind qua CDN) ======
app.get('/', (_req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Anmivn Dashboard</title>
<script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-50">
  <div class="max-w-5xl mx-auto p-6 space-y-6">
    <header class="flex items-center justify-between">
      <h1 class="text-2xl font-bold">Quản lý hệ thống</h1>
      <div class="flex items-center gap-3">
        <button id="refreshBtn" class="px-4 py-2 rounded-2xl bg-black text-white hover:opacity-90">Làm mới</button>
      </div>
    </header>

    <!-- Totals -->
    <section id="totals" class="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div class="rounded-2xl bg-white p-5 shadow-sm">
        <div class="text-sm text-slate-500">Tổng</div>
        <div id="walletBalance" class="text-2xl font-semibold mt-1">—</div>
      </div>
      <div class="rounded-2xl bg-white p-5 shadow-sm">
        <div class="text-sm text-slate-500">Chưa duyệt</div>
        <div id="unrealizedPnL" class="text-2xl font-semibold mt-1">—</div>
      </div>
      <div class="rounded-2xl bg-white p-5 shadow-sm">
        <div class="text-sm text-slate-500">Đang có</div>
        <div id="marginBalance" class="text-2xl font-semibold mt-1">—</div>
      </div>
    </section>

    <!-- Positions quick view -->
    <section class="rounded-2xl bg-white p-5 shadow-sm">
      <div class="flex items-center justify-between mb-3">
        <h2 class="font-semibold">Đang mở</h2>
        <button id="togglePositions" class="text-sm underline">Hiện/Ẩn</button>
      </div>
      <div id="positionsWrap" class="overflow-x-auto hidden">
        <table class="min-w-full text-sm">
          <thead>
            <tr class="text-left text-slate-500 border-b">
              <th class="py-2 pr-4">Symbol</th>
              <th class="py-2 pr-4">Qty</th>
              <th class="py-2 pr-4">Entry</th>
              <th class="py-2 pr-4">Unrealized PnL</th>
              <th class="py-2 pr-4">Lev</th>
              <th class="py-2 pr-4">Margin</th>
            </tr>
          </thead>
          <tbody id="positionsBody"></tbody>
        </table>
      </div>
    </section>

    <!-- Assets -->
    <section class="rounded-2xl bg-white p-5 shadow-sm">
      <h2 class="font-semibold mb-3">Tổng</h2>
      <div class="overflow-x-auto">
        <table class="min-w-full text-sm">
          <thead>
            <tr class="text-left text-slate-500 border-b">
              <th class="py-2 pr-4">Asset</th>
              <th class="py-2 pr-4">Wallet</th>
              <th class="py-2 pr-4">Unrealized</th>
              <th class="py-2 pr-4">Balance</th>
            </tr>
          </thead>
          <tbody id="assetsBody"></tbody>
        </table>
      </div>
    </section>

    <footer class="text-xs text-slate-400">
      API key được giữ ở server. Trang này chỉ gọi /api/* nội bộ.
    </footer>
  </div>

<script>
  const fmt = n => {
    const num = Number(n);
    return Number.isFinite(num) ? num.toLocaleString('en-US', { maximumFractionDigits: 8 }) : n;
  };

  async function fetchJSON(url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err && (err.error?.msg || err.error?.message)) || res.statusText);
    }
    return res.json();
  }

  async function loadAccount() {
    try {
      document.getElementById('refreshBtn').disabled = true;

      const acc = await fetchJSON('/api/account');
      const t = acc.totals || {};
      document.getElementById('walletBalance').textContent = fmt(t.walletBalance) + '';
      document.getElementById('unrealizedPnL').textContent = fmt(t.unrealizedPnL) + '';
      document.getElementById('marginBalance').textContent = fmt(t.marginBalance) + '';

      // assets
      const tbody = document.getElementById('assetsBody');
      tbody.innerHTML = '';
      (acc.assets || []).forEach(a => {
        const tr = document.createElement('tr');
        tr.className = 'border-b last:border-b-0';
        tr.innerHTML = \`
          <td class="py-2 pr-4 font-medium">\</td>
          <td class="py-2 pr-4">\${fmt(a.walletBalance)}</td>
          <td class="py-2 pr-4">\${fmt(a.unrealizedProfit)}</td>
          <td class="py-2 pr-4">\${fmt(a.marginBalance)}</td>
        \`;
        tbody.appendChild(tr);
      });

    } catch (e) {
      alert('Lỗi tải dữ liệu: ' + e.message);
    } finally {
      document.getElementById('refreshBtn').disabled = false;
    }
  }

  async function loadPositions() {
    try {
      const data = await fetchJSON('/api/positions');
      const body = document.getElementById('positionsBody');
      body.innerHTML = '';
      (data.positions || []).forEach(p => {
        const tr = document.createElement('tr');
        tr.className = 'border-b last:border-b-0';
        tr.innerHTML = \`
          <td class="py-2 pr-4 font-medium">\${p.symbol}</td>
          <td class="py-2 pr-4">\${fmt(p.positionAmt)}</td>
          <td class="py-2 pr-4">\${fmt(p.entryPrice)}</td>
          <td class="py-2 pr-4">\${fmt(p.unRealizedProfit)}</td>
          <td class="py-2 pr-4">\${p.leverage}x</td>
          <td class="py-2 pr-4">\${p.marginType}</td>
        \`;
        body.appendChild(tr);
      });
    } catch (e) {
      const body = document.getElementById('positionsBody');
      body.innerHTML = '<tr><td colspan="6" class="py-3 text-red-500">Lỗi: ' + e.message + '</td></tr>';
    }
  }

  document.getElementById('refreshBtn').addEventListener('click', () => {
    loadAccount();
    const wrap = document.getElementById('positionsWrap');
    if (!wrap.classList.contains('hidden')) loadPositions();
  });

  document.getElementById('togglePositions').addEventListener('click', () => {
    const wrap = document.getElementById('positionsWrap');
    wrap.classList.toggle('hidden');
    if (!wrap.classList.contains('hidden')) loadPositions();
  });

  // initial
  loadAccount();
</script>
</body>
</html>`);
});

// ====== START ======
app.listen(PORT, () => {
  console.log(`✅ Server chạy tại http://localhost:${PORT}`);
});
