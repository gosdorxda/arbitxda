# CONTEXT.md — Arbit Scanner

Dokumen konteks proyek untuk agen / developer yang membuka folder ini.
Baca ini dulu sebelum mengubah kode. Jangan mengandalkan `README.md` saja (masih versi awal, hampir hanya Kraken) dan jangan menimpa `AGENTS.md` (blok aturan Next.js yang ditulis ulang otomatis oleh `next dev`).

Terakhir ditinjau: 1 Desember 2026, sekitar 08:45 (zona waktu Asia/Jakarta). Isi diselaraskan dengan kode di folder ini, bukan dari ingatan.

---

## 1. Apa aplikasi ini

Scanner arbitrase spot CEX (crypto). Aplikasi web mengambil harga ticker dari **API REST publik resmi** tiap exchange, menyimpan ke SQLite, lalu menampilkan peluang di tabel. Ada juga halaman Manifest (listing CEX vs pool DEX), Compare, Scanner, Favorit, dan halaman Pool.

- Stack: **Next.js 16.4.6** (App Router) + React 19 + TypeScript. Dev dan build memakai **Turbopack saja** (`next dev`, `next build`). Jangan pernah `next build --webpack` atau `--webpack`.
- Database: SQLite lewat modul bawaan Node (`node:sqlite`), tanpa `better-sqlite3` / native addon. File: `data/arbit.db` (path bisa diubah lewat `DATABASE_PATH`).
- Node.js **22.13+** (diuji di Node 24). Lihat `engines` di `package.json`.
- **Tidak memakai ccxt. Tidak memakai WebSocket.**
- Hanya API REST yang terdokumentasi resmi, program on-chain resmi, dan SDK resmi. DexScreener / GeckoTerminal hanya untuk diagnosis, bukan sumber data. Jupiter **bukan** sumber quote.
- Filter quote CEX: umumnya **USD dan/atau USDT**. Pengecualian di kode (percaya kode, bukan anggapan umum):
  - Hanya USDT: AsterDEX, Binance Alpha, Biconomy, CoinW, Phemex, WEEX.
  - Hanya USD (USDT sengaja dilewati): Crypto.com Exchange.
  - Kraken: quote `ZUSD` atau `USD`.
- Pair volume 0 dan bid/ask kosong **tetap diambil dan ditampilkan**.
- Tokenized stocks (xStock, rToken, Ondo, dll.) dan token leverage (3L/3S, UP/DOWN, dll.) **dibuang** di jalur fetch bersama (`src/lib/exchanges/stock-filter.ts`). Adapter baru boleh set `isStock` / `isLeveraged` di `MarketInfo` jika exchange punya flag resmi.

---

## 2. Lokasi dan alur kerja

| Tempat | Path | Peran |
|---|---|---|
| Box (salinan kerja bot) | `/workspace/arbit-scanner` | Tempat bot mengedit kode. Bukan git remote. |
| Laptop gosdorxda | `D:\AI\arbit` | Tanpa git. Sudah disinkronkan semalam (30 Nov / 1 Des 2026) dari box. Bukan tempat push. |
| **PC ini (DESKTOP-TVM8SM7)** | `C:\Users\gosdo\Desktop\AI\arbit` | **Repo git + GitHub Desktop. Satu-satunya tempat commit/push.** |
| VPS | `ubuntu@43.153.192.206` `/opt/arbit` | Produksi. Situs: https://arbitin.website. Proses PM2 bernama `arbit`. |

Alur yang benar:

1. Bot / agen mengedit di box, lalu menyalin file ke PC (staging dulu, lalu `Move-Item` ke repo; jangan menimpa `.env`, `node_modules`, `.next`, atau `data\arbit.db`).
2. User yang commit dan push dari **PC** (GitHub Desktop). Jangan ikutkan `.env` atau database.
3. User yang update VPS, dengan perintah (diperbarui 15 Des 2026 — VPS 2GB RAM, **terverifikasi jalan**):

```bash
cd /opt/arbit && git pull && npm ci && pm2 stop all && rm -rf .next && NODE_OPTIONS="--max-old-space-size=1024" npx next build --webpack && ls .next/BUILD_ID && pm2 restart arbit && pm2 save
```

   Satu baris itu ritual resmi mulai dari `git pull`. Kalau entry pm2 `arbit` belum ada (misal VPS baru), ganti `pm2 restart arbit` jadi `pm2 start npm --name arbit -- start`. Setelah selesai, browser **Ctrl+Shift+R** wajib (buang chunk/CSS lama dari cache browser). Kalau `npm ci` tidak diperlukan (tanpa dependency baru), boleh dilewati untuk mempercepat.

   **Kenapa `--webpack` (15 Des 2026):** build Turbopack di VPS 2GB selalu dibunuh OOM killer meski ada swap 5.6GB — pekerja Turbopack (Rust) tidak tunduk pada `NODE_OPTIONS --max-old-space-size` (limit itu hanya Node/V8). Build webpack dijalankan Node murni yang patuh limit; lebih lambat tapi lolos di RAM kecil. Karena CSS Tailwind v4 sebelumnya hanya diproses lewat rule `@tailwindcss/turbopack` di `next.config.ts` (build webpack lama = UI tanpa style), ditambahkan **`postcss.config.mjs` + devDependency `@tailwindcss/postcss`** — jalur webpack kini meng-compile Tailwind dengan benar (terverifikasi: build webpack PC menghasilkan CSS 78KB berisi `.app-header`/`.flex`, dan build Turbopack tetap normal). Ritual VPS: WAJIB `pm2 stop all` dulu (proses jalan memperebutkan RAM + menyebabkan ChunkLoadError kalau `.next` ditimpa saat server hidup), dan hapus entry pm2 lama kalau dobel (`pm2 delete <id>` — pernah terjadi double "arbit" gara-gara perintah `||` fallback). Jangan pakai `||` di ritual build: pm2 bisa jalan walau build gagal. Penanda build sukses: `ls .next/BUILD_ID` ada.

4. User yang restart `npm run dev` sendiri (laptop/PC). Agen jangan me-restart dev server.

Deploy ke laptop/PC: salin ke path staging di luar repo (contoh `arbit-stage-*/file`), baru `Move-Item` ke dalam folder proyek, lalu verifikasi SHA256. Copy langsung ke dalam repo bisa ditolak alatnya.

Laptop **tidak** dipakai untuk git. PC offline artinya perubahan sesi belum ada di mesin git — jangan anggap laptop dan PC otomatis sama.

---

## 3. Aturan keras (jangan dilanggar)

- Jangan pernah mencetak, men-commit, atau membagikan isi `.env`, API key, private key, atau URL RPC yang mengandung key. Kalau perlu, sebut **nama variabel** saja.
- Jangan menimpa `.env`, `node_modules`, `.next`, atau `data\arbit.db` (di box: `data/arbit.db`).
- Backup DB dulu sebelum deploy yang menyentuh data. Contoh backup yang sudah ada di PC: `data\arbit.db.bak-sync-20261201-083723`.
- User yang mengisi RPC / API key sendiri di `.env`. Jangan minta key di chat.
- Swap DEX: **wallet browser saja**. Server tidak pernah menandatangani transaksi. User mengonfirmasi setiap tx di MetaMask. Endpoint `swapquote` / `swapgas` di `/api/dex-pools` bersifat baca saja.
- Jangan pakai API tidak terdokumentasi, scraping, atau Jupiter sebagai sumber quote.
- Konfirmasi dulu sebelum langkah git yang merusak (force-push, reset --hard, amend commit yang sudah di-push, dll.).
- Jangan menimpa `AGENTS.md`.
- File yang di-ignore git (lihat `.gitignore`): `.env`, `*.env`, `/data/`, `node_modules`, `.next`, `*.tsbuildinfo`, `next-env.d.ts`. Di root PC ada sisa file `doc_2026-11-12_09-45-35.env` — jangan dibaca, jangan di-commit, jangan dicetak.

---

## 4. Variabel environment (nama saja, tanpa nilai)

Sumber nama: `.env.example`. Default jika `ENABLED_EXCHANGES` kosong: `kraken` (`src/lib/env.ts`).

**Wajib / utama**

- `ENABLED_EXCHANGES` — daftar id exchange dipisah koma. 38 id yang terdaftar di `registry.ts` (urutan di `.env.example`): `kraken,bingx,lbank,bybit,bitget,gate,poloniex,bitrue,mexc,htx,fameex,xt,bifinance,hotcoin,bigone,cryptocom,asterdex,toobit,ourbit,mgbx,btse,pionex,coinw,weex,phemex,dextrade,p2pb2b,safetrade,binance-alpha,cexio,biconomy,whitebit,kucoin,blynex,orangex,nonkyc,indodax-idr,indodax-usdt`.
- Status per 1 Des 2026: `.env` di **PC ini sudah memuat 31 nama itu**. **Audit depo/wd seluruh exchange (10 Des 2026):** Ditemukan 2 yang selama ini terlewat padahal BISA: **KuCoin** — `GET /api/v3/currencies` ternyata PUBLIK tanpa key (catatan lama "butuh key" hanya berlaku untuk endpoint v2 yang deprecated); memberi depo/wd per chain + kontrak (diimplement di `kucoin.ts`, ~2.300 koin, termasuk USDT TRC20 dsb.). **NonKYC** — `GET /api/v2/asset/getlist` publik (docs api.nonkyc.io + SDK resmi GitHub); memberi depositActive/withdrawalActive + withdrawFee per koin (diimplement di `nonkyc.ts`, 381 aset). FameEX ternyata sudah benar selama ini (pakai `/v2/public/assets`). Yang memang TIDAK menyediakan endpoint depo/wd di API resminya (tetap kosong, sudah diverifikasi docs masing-masing): Pionex, P2PB2B, MGBX, BiFinance, Dex-Trade, Binance Alpha. **MEXC** (13 Des 2026): pair `isSpotTradingAllowed=false` (fase assessment/call-auction, ~54 pair seperti PXPUSDT) TIDAK lagi dibuang — ikuti pola Ourbit: masuk DB dengan `active=false` + status "assessment (API order tutup)"; pasar web tetap jalan dan ticker/depth tersedia. **Audit kelengkapan pair semua exchange (13 Des 2026):** metode = bandingkan ticker live vs DB. HASIL: **Toobit diperbaiki** — ~560 pair web-only ada di ticker `/quote/v1/ticker/24hr` tapi TIDAK di `/api/v1/exchangeInfo` (listing API belum dibuka; sebagian book aktif di web, mis. VERSEUSDT) → sekarang ikut masuk dengan status "web_only (belum di exchangeInfo)". **Biconomy aman** (pair status=0 orderbook kosong = benar-benar nonaktif). **BingX aman** (status 0 = pre-market; ticker endpoint sendiri cuma ~618 baris). **Kraken by design** (cancel_only = delisting, didokumentasi di README). Asterdex EVENT* = prediction market (dibuang sengaja). CoinW/MGBX/Ourbit/WEEX/Biconomy saham ON/B, Bitrue 3L/3S, Pionex xStocks = saringan saham/leverage bekerja benar. Sisa selisih kecil (kraken 49, htx 46, kucoin 27, blynex 4, bifinance 39, poloniex 1, xt PIVX dll.) = mayoritas listing baru pasca fetch 10 Des → hilang sendiri setelah Fetch Semua. **KuCoin** ditambahkan 10 Des 2026 (adapter `src/lib/exchanges/kucoin.ts`, REST publik resmi `api.kucoin.com`: `/api/v2/symbols` + `/api/v1/market/allTickers` + orderbook `level2_20`/`level2_100`; quote USD/USDT; bid/ask + size langsung dari allTickers jadi tanpa enrich; depo/wd butuh key signed → kolom kosong; `~813` pair USDT/USD aktif) — **belum ada di `.env` PC/VPS, tambahkan `kucoin` sendiri**. **Blynex** ditambahkan 10 Des 2026 (adapter `blynex.ts`, docs.blynex.com; `/v1/market` + `/v1/orderbook` + `/v1/assets` depo/wd publik; 25 pair USDT, EUR/USDB dilewati; bid/ask dari market tanpa size). **OrangeX** ditambahkan 10 Des 2026 (adapter `orangex.ts`, JSON-RPC Deribit-style `api.orangex.com/api/v1/public/*`: `tickers`, `get_order_book`, `get_coin_config` depo/wd per koin+chain; 380 pair USDT; bid/ask + size dari ticker). **NonKYC** ditambahkan 10 Des 2026 (adapter `nonkyc.ts`, api.nonkyc.io docs; `/api/v2/tickers` gaya CoinGecko + `/api/v2/market/orderbook`; 231 pair USDT; bid/ask tanpa size; tanpa depo/wd publik). **ZKE (zke.com) dilewati** 10 Des 2026: tidak ada dokumentasi REST publik (sitemap/homepage/support tanpa API, harga web via JS). **Kanga (kanga.global) dilewati** 10 Des 2026: tidak ada docs REST publik market data (`kanga.exchange/api` halaman biasa + redirect EU; `api.kanga.exchange` 404 semua path umum). **IDAX (idax.exchange) dilewati** 10 Des 2026: `openapi.idax.exchange` 404, `api.idax.exchange` DNS gagal, `/open/api/tickers` balas HTML; white-label template sama seperti ZKE. **EasiCoin (easicoin.io) dilewati** 10 Des 2026: `api.easicoin.io` 503 semua path, tanpa docs, dan market yang terlihat semuanya Perp + tokenized stocks/metals — bukan spot crypto. **Digital Exchange Indonesia (digitalexchange.id) dilewati** 10 Des 2026: tanpa docs API publik + Cloudflare anti-bot 403 semua akses non-browser (`digitalexchange.id` & `api.digitalexchange.id`); kalau kelak ada API: konversi quote IDR via cross-rate pair USDT/IDR internal exchange (pola seperti konversi quote-SOL Manifest). **Indodax** ditambahkan 10 Des 2026 sebagai **DUA exchange terpisah** (permintaan user, supaya pasar Rupiah kelihatan sebagai kaki tersendiri): **indodax-idr** ("Indodax IDR", ~412 pair `*_idr`, nilai dikonversi ke USDT via rate internal `usdt_idr`) dan **indodax-usdt** ("Indodax USDT", 12 pair `*_usdt` native). Endpoint publik `indodax.com/api/summaries`, `/api/pairs` (flag depo+maintenance per pair), `/api/depth/{id}` (harga IDR dikonversi, rate `/api/ticker/usdtidr` cache 60 detik). rawSymbol ticker_id asli (`btc_idr`), quote tampil USDT, URL market id tanpa underscore (`/market/btcidr`). Tanpa API key; tanpa flag withdraw per pair; change24hPct null (API tidak menyediakan); tanpa alamat kontrak (matchKind symbol-only). Dengan `INDODAX_API_KEY`/`INDODAX_API_SECRET` (opsional, read-only): depo/wd per koin + per network + kontrak dari `/api/v2/capital/config/getall` — pola MEXC. Semua baru ini **belum ada di `.env` PC/VPS**.
- Di **VPS jangan ikutkan `safetrade`**: IP VPS kena HTTP 403 Cloudflare dari SafeTrade. Saat menambah exchange baru ke VPS, tambahkan `cexio` dan `biconomy` jika belum ada, tetap tanpa `safetrade`.
- `DATABASE_PATH` — default `./data/arbit.db`.

**RPC** (boleh beberapa URL dipisah koma: round-robin + failover 429 / 5xx / timeout). Dijelaskan di `.env.example`.

- `ETH_RPC_URL` — Uniswap V2/V3/V4, Sushi, Curve, Balancer, quote CoW on-chain via Multicall3. Kosong = kolom DEX Pools tampil `RPC?`.
- `BSC_RPC_URL` — PancakeSwap V2/V3, THENA, Biswap. Kosong = token BEP20 tampil `RPC?`.
- `POLYGON_RPC_URL` — QuickSwap V2/V3, Uniswap V3. Kosong = tab Polygon tampil `butuh POLYGON_RPC_URL`.
- `SOL_RPC_URL` — validasi mint/desimal (`getTokenSupply`), **wajib** untuk deteksi PumpSwap (`getProgramAccounts`) dan simulasi Orca. Kosong = Raydium/Orca/Meteora *listing* tetap jalan; PumpSwap dilewati dengan peringatan; sim Orca tidak jalan.

Status per 1 Des 2026 (dicek ulang ~09:00): keempat variabel RPC **sudah ada barisnya di `.env` PC, tetapi nilainya masih kosong**. User perlu mengisi sendiri di PC dan VPS. HTTP 403 pada multicall biasanya berarti RPC menolak (bukan rate limit 429): ganti/tambah URL, atau key/allowlist di provider.

**API key read-only (opsional, untuk status deposit/withdraw, kadang kontrak)**

Ada di `.env.example`: `BINGX_API_KEY` / `BINGX_API_SECRET`, `BYBIT_API_KEY` / `BYBIT_API_SECRET`, `MEXC_API_KEY` / `MEXC_API_SECRET`, `CRYPTOCOM_API_KEY` / `CRYPTOCOM_API_SECRET`, `OURBIT_API_KEY` / `OURBIT_API_SECRET`, `BTSE_API_KEY` / `BTSE_API_SECRET`, `PHEMEX_API_KEY` / `PHEMEX_API_SECRET`, `INDODAX_API_KEY` / `INDODAX_API_SECRET` (10 Des 2026; signed TAPI v2 `api.indodax.com/api/v2/capital/config/getall` header `X-APIKEY` + HMAC-SHA256 `Sign`/`signature` — memberi depo/wd per koin+network DAN alamat kontrak; berlaku untuk kedua exchange indodax-idr/indodax-usdt).

Dicontohkan dalam komentar (belum wajib): `KRAKEN_API_KEY` / `KRAKEN_API_SECRET`, `BINANCE_API_KEY` / `BINANCE_API_SECRET`, `LBANK_API_KEY` / `LBANK_API_SECRET`.

Tanpa key (endpoint publik) menurut `.env.example`: Bitget, Gate, Poloniex, Bitrue, HTX, FameEX, XT, BiFinance, Hotcoin, BigONE, AsterDEX, Toobit, MGBX, Pionex, CoinW, WEEX, Dex-Trade, P2PB2B, SafeTrade, Binance Alpha. Dex-Trade / P2PB2B / Binance Alpha: tidak ada endpoint resmi status depo/wd (kolom kosong). BTSE: ada status jaringan, tidak ada alamat kontrak di API. Crypto.com: depo/wd signed, tanpa alamat kontrak di skema resmi.

Catatan PC: `.env` di mesin ini juga punya nama `LATOKEN_API_KEY` / `LATOKEN_API_SECRET` yang **tidak** ada di `.env.example` dan **tidak** ada adapter Latoken di `registry.ts` (sisa lama). Jangan dicetak nilainya. UZX sengaja dilewati (tidak ada dokumentasi REST publik resmi) — disebut di komentar `.env.example`. Gleec (exchange.gleec.com) juga sengaja dilewati (dicek 8 Des 2026): tidak ada REST publik untuk market data — endpoint `/api/v2/*` balas 404, `/api/*` yang ada hanya auth/wallet (butuh login), ticker/orderbook hanya lewat WebSocket `wss://api.exchange.gleec.com`, dan proyek ini tidak memakai WebSocket. BitDelta (bitdelta.com) juga sengaja dilewati (dicek 10 Des 2026): tidak ada dokumentasi API publik (`bitdelta.com/api-docs` redirect ke homepage, sitemap tanpa halaman API, help center tidak menyebut API), dan `api.bitdelta.com/api/v1/market/tickers` balas 404 "API Key not provided" — artinya market data pun butuh API key; tidak ditemukan endpoint REST ticker/orderbook publik. Exchange-nya aktif (CoinGecko: ~400 pair), tapi itu hanya diagnosis, bukan sumber data.

---

## 5. Peta arsitektur

### 5.1 Inti CEX

- `src/lib/exchanges/*.ts` — satu file adapter per exchange + `registry.ts`, `stock-filter.ts`, `spot-urls.ts`.
- Interface `ExchangeAdapter` di `src/lib/types.ts`: `id`, `name`, `fetchTickers()`, `fetchOrderBook()`, opsional `spotUrl`, `buildEnrichPlan` / `enrichBidAsk` / `enrichDeposit`.
- `src/lib/db.ts` — skema dan akses SQLite. Tabel: `exchanges`, `markets`, `tickers_latest`, `ticker_history`, `orderbook_snapshots`, `asset_networks`, `fetch_logs`, `raw_responses`, `blacklist`, `favorites`.
- `src/lib/fetch-service.ts`, `enrich-service.ts`, `http.ts`, `rate-limit.ts`, `calc.ts`, `contracts.ts`, `chainstatus.ts`.
- Rute API utama: `src/app/api/fetch/route.ts` (POST `?exchange=kraken` atau `?exchange=all`), `tickers`, `status`, `orderbook`, `depth`, `enrich-status`, `blacklist`, `favorites`, `manifest`, `manifest/depth`, `dex-pools`, `pool-summary`, `scan`, `search`, `compare`.

### 5.2 Halaman UI

Nav (`AppNav.tsx`): `/` Tabel, `/compare`, `/favorites`, `/scanner`, `/manifest`, `/pool`.

**Mode harga global (10 Des 2026):** toggle **Bid/Ask / Last** di header semua halaman (`src/components/PriceMode.tsx` — context provider di layout + localStorage `arbit.price-mode`, default **bidask**). Berlaku ke: Scanner (dulu setting lokal `priceMode`, sekarang ikut global; field di `ScanSettings` tetap ada tapi ditimpa value global saat scan), popover "Ada di" Tabel utama + Favorit (`peersForRow` mode bidask = gap eksekusi nyata via `gapPctBidAsk` di `also-on.ts`), dan gap CEX Manifest (`ManifestCexGap.gapPctBidAsk` dihitung server: min(ask CEX, ask mfx) vs max(bid CEX, bid mfx) dalam USD; fallback ke `gapPct` last kalau bid/ask kurang). Compare sudah pakai bid/ask sendiri sejak awal. Gap bidask bisa negatif = book tidak overlap (tidak ada arbit eksekusi langsung).

- Tabel utama: `src/components/TickersTable.tsx` + `Dashboard.tsx`. Kolom "Ada di", pemilih visibilitas kolom, thead sticky, filter **min Ada di** (`filters.minAlsoOn`, default 0), waktu fetch relatif (`RelativeTime`, "Fetch terakhir: …"). Chip kontrak di kolom kontrak punya **ikon panah keluar ↗** di sampingnya → link ke explorer kontrak (EVM: Etherscan/BscScan/PolygonScan/Arbiscan/Basescan/OP/Snowtrace; Solana: Solscan) lewat `contractExplorerUrl()` di `contracts.ts`; hanya muncul untuk chain yang didukung (TRC20/TON dll tanpa ikon). Dashboard polling `/api/tickers` tiap 5 detik saat fetch berjalan; karena itu tabel pakai **`autoResetPageIndex: false`** (10 Des 2026) supaya halaman yang sedang dibuka tidak di-reset react-table ke halaman 1 tiap data berubah (reset saat filter ganti tetap manual via effect). Ada pengaman: kalau jumlah baris menyusut sampai halaman di luar jangkauan, pindah ke halaman terakhir yang valid. Manifest/Compare reset halaman hanya saat search/sort/filter diganti user (disengaja). Perubahan CSS sering baru kelihatan setelah user restart `npm run dev`.
- Manifest: `src/lib/manifest.ts`, `manifest-types.ts`, `also-on.ts`, `ManifestPage.tsx`, `AlsoOnCell.tsx`, `DepthBar.tsx`. Ukuran halaman default **`MANIFEST_PAGE_SIZE = 35`**. Ada di cocokkan kontrak vs simbol (`matchKind`: `contract` / `symbol` / `mismatch`). Kolom DEX Pools. Log DEX sekarang pakai pola halaman Tabel (10 Des 2026): tombol **Log DEX** + **↻ Reload DEX** (`DexPoolsLogButtons`) dengan panel log tertutup default (sebelumnya panel selalu terbuka); toast progres depth `DepthStatusToast` dengan prop `progress` dari `useManifestDepth`. Expand baris coin = mode akordeon (10 Des 2026): buka satu otomatis menutup yang lain; panel market yang terbuka punya latar tint biru + garis aksen kiri (`.manifest-markets-cell` / `.manifest-markets-panel` di globals.css). Tombol blacklist per baris = blacklist coin **langsung** tanpa menu (dipindah sejajar bintang favorit, sebelum nama token; 10 Des 2026 — `BanIcon` kini diekspor dari `BlacklistSettings.tsx`, `BlacklistRowButton` masih dipakai Compare). Blacklist koin. Favorit memakai baris DB `favorites` dengan `exchange = "manifest"` dan `raw_symbol =` base mint (favorit Manifest tidak tampil di halaman `/favorites`). Depth/orderbook **di-fetch sekali per market** (baris yang tampil / baru muncul), tanpa refresh berkala; tombol **↻ Reload depth** untuk ulang. Progres depth sekarang juga tampil sebagai toast pojok kanan atas (10 Des 2026): `useManifestDepth` menghitung `DepthProgress` sendiri, dan `DepthStatusToast` di `DepthBar.tsx` kini menerima prop `progress` opsional (tanpa prop = tetap baca DepthContext seperti tabel utama). Bid/ask/spread kontrak yang dibuka diambil live dari orderbook resmi (bukan ticker yang bisa telat ~1 menit). Modal Orderbook Manifest (10 Des 2026): `levelCount` 10 (sebelumnya 20), tiap sisi (ask/bid) scrollable dengan tinggi ±5 baris (`OrderBookModal.tsx`), level dengan harga sama digabung di `buildSide` (book Manifest kadang kirim beberapa entri per harga → dulu bikin key React duplikat), key baris pakai indeks. Tabel market dalam expand: header kolom Depth rata kiri; kolom Last/USD/Vol 24j/Bid/Ask/Spread/Liq/Depth bisa di-sort dengan klik header (terbesar → terkecil → klik ketiga balik default; Depth pakai data live bid+ask USD). Default tetap urutan volume 24 jam dari `manifest.ts`.
- Favorit CEX: `FavoritesPage.tsx` (bukan yang `exchange = "manifest"`).
- Pool: `/pool` → `PoolPage.tsx`. Ringkasan DB compact: `PoolDbSummary.tsx` (`compact`).
- Scanner: `ComparePage.tsx`, `ScannerPage.tsx` (scan dari data fetch terakhir di DB). Hasil scan dipecah **25 coin per halaman** dengan tombol Sebelumnya/Berikutnya (10 Des 2026), reset ke halaman 1 saat search/sort/setting/hasil baru berubah. Bar atas Scanner juga punya `BlacklistPopoverButton` (10 Des 2026) — pengelola daftar blacklist coin sama seperti halaman Manifest/Compare (selain tombol ban per-kaki yang sudah ada di tiap hasil). Hasil scan juga menampilkan **badge kontrak** (10 Des 2026): kalau kedua kaki punya alamat kontrak, dibandingkan — `✓ kontrak` (hijau, ada kontrak sama persis) atau `✗ kontrak beda` (merah, kemungkinan token berbeda → gap patut dicurigai palsu); kalau salah satu kaki tanpa kontrak tidak ada badge (tetap ditampilkan). Badge muncul di baris ringkasan (sebelah nama coin) dan tiap baris detail.

### 5.3 DEX Pools

File inti:

- `src/lib/dex-pools.ts` — deteksi EVM (Multicall3, factory `getPair`/`getPool` dulu).
- `src/lib/dex-pools-solana.ts` — Raydium / Orca / Meteora / hop harga.
- `src/lib/dex-pumpswap.ts` — PumpSwap.
- `src/lib/dex-pools-evm-discover.ts` — discovery `eth_getLogs`.
- `src/lib/dex-stable-tokens.ts` — stable USD tambahan sebagai quote.
- `src/lib/rpc-endpoints.ts` — parse URL koma, round-robin, concurrency per endpoint (max 2 total, max 1 low-priority), pace, backoff Retry-After, circuit breaker discovery 3 menit setelah 3× rate-limit.
- `src/lib/dex-pools-client-queue.ts` + `src/components/DexPoolsCell.tsx` + `src/app/api/dex-pools/route.ts`.
- Tipe: `dex-pools-types.ts`. Swap EVM: `dex-swap-types.ts`, `DexSwapModal.tsx` (ethers v6). Sim Orca: `dex-sim-orca.ts`.

**Stable tambahan** (`dex-stable-tokens.ts`; USDC/USDT/WETH/WBNB/WPOL/DAI ETH/BUSD sudah di config chain):

- Solana: PYUSD `2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo`, USDG, USD1, USDS, CASH, JupUSD, FDUSD.
- Ethereum: PYUSD, USDe, USDS, FDUSD, USD1, RLUSD, USDG.
- BSC: FDUSD, USD1, DAI (Binance-Peg).
- Polygon: DAI, PYUSD.

**Solana — semua pair:** lawan yang bukan stable dihargai lewat hop resmi (Raydium `mint/price` atau pool stable/SOL). Jika tidak ada harga USD, pool tetap ditampilkan berstatus **`tanpa harga USD`** dan **tidak ikut** Best DEX / gap / ref. `MAX_POOLS_PER_DEX = 16`.

**Best DEX / gap** (`summarizeMid` di `dex-pools-types.ts`): pool "dalam" = tidak `thin`, dan skor kedalaman ≥ max($10, 5% skor terdalam). Likuiditas di bawah `$1000` pada umumnya tidak menentukan Best DEX, kecuali fallback (semua pool kecil). Skor kedalaman: `activeDepthUsd`, atau 1% TVL untuk pool full-range.

**PumpSwap:** program `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`, discovery `getProgramAccounts` (discriminator + memcmp mint; fallback `dataSize` 271 / 287 / 300 / 301). Hasil kosong di-cache 10 menit. Butuh `SOL_RPC_URL`. Kalau RPC menolak GPA (403/disabled), deteksi dimatikan untuk sesi itu.

**EVM discovery:** probe pabrik (`getPair`/`getPool`) selalu di jalur utama dulu. `eth_getLogs` di-cache di `data/dex-event-cache/` (tidak menulis `arbit.db`). Di jalur request, `discoverEvmPools` dipanggil dengan `waitMs: 0` — hanya baca cache / `discover=pending`; scan jalan di latar, prioritas rendah. Algebra tidak di-scan getLogs (tidak terindeks token; tetap whitelist `poolByPair`).

**Jalur cepat vs modal:** fetch sel = lite (anggaran Solana 4 detik, PumpSwap wait max 1 detik, getLogs cache-only). Modal / refine = `detail: true` (anggaran Solana 8 detik, PumpSwap wait max 3 detik, hop lengkap). Ada cache TTL di memori (dan cache klien).

**Antrian klien** (`dex-pools-client-queue.ts`): concurrency **8** (bukan 5) + refine max 2. Hanya baris yang sedang tampil (scope "wanted"); job baris yang sudah keluar tabel di-drop dan di-abort. `IntersectionObserver` di `DexPoolsCell` untuk prioritas visibilitas. Status **macet** setelah **20 detik** (`DEX_STUCK_MS`). Tombol **↻ Reload DEX** (`fresh=1`, bypass cache server) dan reload per baris. Panel **Log DEX**. Console server: baris `[dex-pools]` per request.

**Orca 429 (penting):** limiter per-host `api.orca.so` (concurrency 1, pace 200 ms), timeout **3 detik**, circuit **60 detik** setelah 429, cache positif 3 menit / negatif 30 detik. Saat circuit terbuka, fetch Orca di-skip supaya Raydium/Meteora/PumpSwap tetap keluar. Hop harga juga `allowOrca = false` jika breaker terbuka.

**Simulasi quote Solana:**

- Raydium: API compute resmi (`transaction-v1.raydium.io` / `compute/swap-base-in`).
- PumpSwap: constant-product, 25 bps (lp 20 + protocol 5). **Creator fee belum dihitung.**
- Orca: `@orca-so/whirlpools-core` `swapQuoteByInputToken`, butuh `SOL_RPC_URL`. Paket ini ada di `next.config.ts` → `serverExternalPackages` bersama `node:sqlite`.
- Meteora: listing dari Data API resmi (DLMM + DAMM v2) sudah ada; **simulasi quote belum** (SDK resmi `@meteora-ag/dlmm` / `@meteora-ag/cp-amm-sdk` belum dipasang). Jangan pakai Jupiter sebagai pengganti quote resmi.

**Swap:** EVM saja, single pool, MetaMask, ethers v6. Server merakit calldata / estimasi gas, tidak sign. Solana (Raydium, Orca, PumpSwap, Meteora) **belum didukung** tombol Swap. CoW / beberapa DEX juga tidak swappable lewat tombol ini (`isPoolSwappable`).

`next.config.ts` juga set `typescript.ignoreBuildErrors: true` (menghemat memori/waktu build di VPS rendah RAM). Tetap jalankan `npx tsc --noEmit` secara manual saat mengubah tipe.

---

## 6. Status terkini (1 Desember 2026, ~08:40–08:45 Asia/Jakarta)

- 26 file sesi (perbaikan DEX/Orca, Manifest 35 baris, dll.) sudah di-sync box → PC. SHA file itu cocok saat sync. DB PC di-backup ke `data\arbit.db.bak-sync-20261201-083723`. `.env` dan DB live tidak disentuh.
- **Koreksi terhadap catatan "belum di-commit":** user sudah commit dan push dari PC. `main` di `origin/main`, commit `399d027` pesan `up`, waktu **2026-12-01 08:41:30 +0700 (Asia/Jakarta)**. Saat dokumen ini ditulis, working tree bersih (sebelum `CONTEXT.md` / pointer README ditambahkan).
- `package.json` menambah `@orca-so/whirlpools-core`. **Sudah terpasang** di PC: `@orca-so/whirlpools-core@3.1.1` ada di `node_modules` (tanggal 1 Des 2026 08:51:53), `package-lock.json` ikut diperbarui jam 08:51:53 dan entri Orca-nya sudah masuk commit `399d027` (working tree tidak menunjukkan perubahan `package-lock.json`). Jadi `npm install` **tidak perlu diulang** kecuali `package.json` berubah lagi.
- Catatan sebelumnya "node_modules masih 28 Nov / paket Orca belum terpasang" sudah **tidak berlaku** (diperbaiki 1 Des 2026 09:xx setelah `npm install` dijalankan).
- Orphan di DB PC: `latoken` masih punya **1.179 baris** di `tickers_latest` (dan di `markets`) padahal `latoken` tidak ada di `registry.ts` maupun `ENABLED_EXCHANGES`. Baris ini tidak akan pernah ter-prune, karena `pruneMissingPairs` hanya jalan untuk exchange yang di-fetch. Bersihkan manual (`DELETE FROM tickers_latest/markets WHERE exchange='latoken'`) **setelah** backup DB.
- Log fetch terakhir di `fetch_logs`: **25 Nov 2026 23:44 UTC** (`latoken`); exchange lain terakhir 25 Nov 23:28 UTC. Artinya tabel yang tampil sekarang berisi data 25–26 Nov, bukan hari ini.
- Pending user:
  1. Update VPS: `cd /opt/arbit && git pull && npm ci && npm run build && pm2 restart arbit --update-env` (jika belum).
  2. Isi `ETH_RPC_URL`, `BSC_RPC_URL`, `POLYGON_RPC_URL`, `SOL_RPC_URL` di `.env` PC dan VPS (boleh beberapa URL dipisah koma). Status PC 1 Des 2026: keempat baris **ada tapi nilainya kosong**.
  3. Di VPS, `ENABLED_EXCHANGES`: tambah `cexio` dan `biconomy` jika belum; **jangan** sertakan `safetrade`.
- Ide terbuka (belum dikerjakan): simulasi Meteora, creator fee PumpSwap, mungkin fetch depth sekali di tabel utama seperti Manifest.

WOO X sudah dihapus dari kode (jangan ditambah lagi tanpa keputusan user). BloFin / Tapbit / Latoken tidak ada di `registry.ts`.

---

## 7. Cara menambah exchange dan cara tes

Ikuti pola di `README.md` bagian "Cara menambah exchange baru", diselaraskan dengan kode sekarang:

1. Buat adapter baru, misalnya `src/lib/exchanges/nama.ts`.
2. Implementasikan `ExchangeAdapter` (`src/lib/types.ts`):
   - `id` dan `name`
   - `fetchTickers()` — REST resmi, rate limit exchange itu, normalisasi, saring quote USD/USDT (atau sesuai yang benar-benar disediakan API resmi; contoh Crypto.com hanya USD).
   - `fetchOrderBook(rawSymbol, count)` — depth on-demand (default 20 level).
   - Opsional: `spotUrl`, enrich depo/wd / kontrak jika ada endpoint resmi.
3. Daftarkan di `src/lib/exchanges/registry.ts`.
4. Jika API menandai saham atau leverage, set `isStock` / `isLeveraged`; filter bersama akan membuangnya.
5. Tambahkan id di `ENABLED_EXCHANGES` pada `.env` (user yang mengisi). Jangan commit `.env`. Perbarui `.env.example` (nama saja, tanpa secret). Ingat: VPS tanpa `safetrade`.
6. Tes: `npx tsc --noEmit`. Ubah CSS? Minta user restart `npm run dev` — perubahan CSS sering tidak kedeteksi hot-reload.
7. Jangan pakai ccxt, WebSocket, atau endpoint tidak resmi.

Bagian lain (database, tombol Fetch, tabel) biasanya tidak perlu diubah.

---

## 8. Perintah yang sering dipakai (user yang menjalankan)

Dev (Turbopack, port 3000):

```bash
npm run dev
```

Cek tipe:

```bash
npx tsc --noEmit
```

Produksi VPS (setelah `git pull`):

```bash
npm ci && npm run build && pm2 restart arbit --update-env
```

Jangan `next build --webpack`. Jangan restart dev server dari agen.
