// Portfolio Tracker — Cloudflare Worker（云端版 server.py）
// 部署到 Cloudflare Workers 后，给 GitHub Pages 上的网页抓数据：
//   GET /api/quotes?symbols=1155.KL,5183.KL  -> Yahoo Finance 最新价/闭市价
//   GET /api/exdividends                     -> i3investor 未来30天 ex-dividend
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const WORKER_VERSION = "v25b-portfolio"; // 每次改 worker 就改这个名字：部署后 /api/ipos 会返回它，一看就知道线上跑的是哪版
const EXDIV_URLS = [
  "https://klse.i3investor.com/web/entitlement/dividend/latestex?sort=ex&dir=asc", // 即将除息（2026-12 起不只 30 天，全部已公布的；由近到远）
  "https://klse.i3investor.com/web/entitlement/dividend/latest",                   // fallback（按公布日期）
];
const IPO_URL = "https://www.isaham.my/ipo"; // iSaham IPO 页（含 ACE / Main 即将上市的完整资料）
const KLSE_IPO_URL = "https://www.klsescreener.com/v2/ipos"; // KLSE Screener：补 Bursa 数字代码（iSaham 没有）

const KLSE_NEWS_URL = "https://www.klsescreener.com/v2/news/stock/"; // 个股完整新闻列表（找研究行目标价）
const TARGET_KW = /fair value|target price|\bTP\b|合理价|目标价|公平价值/i; // 目标价关键词（中英）
const RESEARCH_HOUSES = /PublicInvest|Public Investment Bank|RHB|Kenanga|MIDF|Hong Leong|HLIB|Maybank|CGS|TA Securities|TA Research|AmInvest(?:ment)?|Apex|BIMB|UOB|Mercury|Phillip|Inter-Pacific|Malacca Securities|Malacca|Rakuten|Tradeview|大众投资银行|大众投行|马六甲证券|兴业投资银行|丰隆投资银行|肯纳格|马银行|联昌|艾芬|达证券|大马投资银行|大马投行|乐天|丰隆|兴业/i;
const MULTI_STOCK_TITLE = /trading idea|stocks? (to|on|in) watch|stocks? on radar|market roundup|交易灵感|交易点子|焦点股|每日焦点|热门股/i; // 一次讲多只股的文章，跳过以免张冠李戴
const RESEARCHY_TITLE = /poised|prospects?|outlook|upside|undervalu|initiat|coverage|fair value|target price|合理价|目标价|看好|前景|潜在涨/i; // 研报式标题也当候选（投行名字可能藏在文章后段）
// 同一家研究行的中英文/全简称归一，避免重复（如 大众投资银行 = PublicInvest）
const HOUSE_ALIASES = [
  ["PublicInvest", "Public Investment Bank", "大众投资银行", "大众投行"],
  ["RHB", "兴业投资银行", "兴业"], ["HLIB", "Hong Leong", "丰隆投资银行", "丰隆"],
  ["Kenanga", "肯纳格"], ["Maybank", "马银行"], ["CGS", "联昌"],
  ["TA", "TA Securities", "TA Research", "达证券"], ["AmInvest", "AmInvestment", "大马投资银行", "大马投行"],
  ["Rakuten", "乐天"], ["Malacca", "Malacca Securities", "马六甲证券"], ["Affin", "艾芬"], ["Tradeview"],
];
function canonHouse(s) {
  if (!s) return "";
  const low = s.toLowerCase();
  for (const g of HOUSE_ALIASES) if (g.some(a => a.toLowerCase() === low)) return g[0];
  return s;
}

// ===== 研究行名字：认【格式】，不认名单 =====
// 上面那份 RESEARCH_HOUSES 名单是写死的，马来西亚的研究行会改名、合并、新增，追不完。
// MBSB Research 就是这样被漏掉的（名单里没有 -> 目标价只剩一个孤零零的数字）。
// 所以改成：名单命中最好（可以正规化、好去重），名单没中就认「XX Research」这种写法。
const HOUSE_UNKNOWN = "研究行未标明";
// 通用词，不是公司名 —— 防止抓到 "Market Research"、"Bursa Securities" 这种
const NOT_HOUSE = /^(?:market|industry|equity|equities|bursa|malaysia|malaysian|securities|research|capital|commission|exchange|the|this|that|its|their|our|his|her|global|regional|local|independent|company|group|berhad|sdn|bhd|ipo|ace|main|analyst|analysts|house|houses|other|another|both|all|some|many|several|one|two)$/i;
const HOUSE_SHAPE_EN = /\b([A-Z][A-Za-z&.\-]{1,25}(?:\s[A-Z][A-Za-z&.\-]{1,25})?)\s+(Research|Securities|Investment\s+Bank|Capital)\b/g;
const HOUSE_SHAPE_CN = /([一-龥]{2,8})(投行|投资银行|证券|研究)/g;
function houseByShape(text) {
  for (const re of [HOUSE_SHAPE_EN, HOUSE_SHAPE_CN]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const head = m[1].trim();
      if (NOT_HOUSE.test(head)) continue;                        // 通用词，跳过继续找
      if (/^[一-龥]/.test(head)) return head + m[2];     // 大众 + 投资银行
      return head + " " + m[2].replace(/\s+/g, " ");             // MBSB + Research
    }
  }
  return "";
}
// near = 目标价数字在正文里的位置。名字要在数字【附近】才算，不能满篇乱抓。
function houseFromBody(body, near) {
  const win = near >= 0 ? body.slice(Math.max(0, near - 400), near + 400) : body;
  let m = win.match(RESEARCH_HOUSES);          // 1) 目标价附近、名单认得的
  if (m) return canonHouse(m[0]);
  const shaped = houseByShape(win);            // 2) 目标价附近、格式认得的（名单没有的新研究行）
  if (shaped) return canonHouse(shaped);
  m = body.match(RESEARCH_HOUSES);             // 3) 全文名单命中（保住现在会动的案例，不让它退步）
  if (m) return canonHouse(m[0]);
  return HOUSE_UNKNOWN;                        // 4) 认不出就明讲，别给一个来路不明的数字
}

// 未上市的 IPO 卡没有 Board 那一栏 -> 去个股页的文字里找「ACE Market / Main Market」。
// 要求它跟 "on the" / "listing" 连在一起，避免抓到顺口提一句的段落。找不到就维持「待公布」，不猜。
const BOARD_TXT = /(?:on the|its)\s+(ACE|Main)\s+Market|(ACE|Main)\s+Market\s+listing/i;
async function boardFromStock(stockCode) {
  try {
    const html = await fetch("https://www.klsescreener.com/v2/stocks/view/" + stockCode,
      { headers: { "User-Agent": UA } }).then(r => r.text());
    const m = stripTags(html).match(BOARD_TXT);
    if (m) return (m[1] || m[2]) === "Main" ? "Main" : "ACE";
  } catch (e) {}
  return "";
}

// 个股的历史企业行动 —— 主源 Pick@Stock（持牌 Bursa 数据），i3investor 只当交叉核对。
// GET /api/corpactions?codes=0278,5102 -> { "0278": [{exDate, type, ratio, factor, autoApply, needCheck, source}] }
//
// 为什么换掉 i3investor 当主源（2026-07-24 实测，会算错客户股数的坑）：
//   i3 把「免费凭单 bonus issue of WARRANTS」也标成 BONUS_ISSUE，跟真红股一模一样，分不出来。
//   实例 EDELTEQ 0278 2026-03-10「1:2」——Bursa 公告原文是 292,894,596 free WARRANTS，
//   除权日股价只跌 10.5%（真的 1 送 2 红股要跌 33%）。照 i3 自动跑会平白多给客户 50% 股票。
//   同样中招的还有 MINOX 0288 2025-02-03、RAMSSOL 0236 2023-02-24、GCB 5102 2025-06-17 那笔 1:4。
//   Pick@Stock 明确分开写 "Bonus Issue" 和 "Bonus Issue (Warrants)"，所以拿它当主源。
//
// 比例读法（已用 Yahoo 股价交叉验证：AFFIN 1:18=19/18、VSTECS 2:1=3、GCB 4:3=7/3、PHARMA 1:5=0.2）：
//   Bonus Issue / Share Dividend   "X : Y" = 每持 Y 送 X   -> 倍数 (X+Y)/Y
//   Split / Consolidation          "X : Y" = Y 股变成 X 股 -> 倍数 X/Y
// 只有「白送、股数直接变」的才 autoApply；凭单/附加股(要出钱)/dividend in specie 一律不自动。
const PAS_ENT_URL = "https://www.pickastock.info/api/Entitlement/";
const I3_ENT_URL = "https://klse.i3investor.com/web/stock/entitlement/";
const PAS_SYMBOLS_URL = "https://www.pickastock.info/api/TimeNSales/MainAceSymbol";

// 两边写法不同（"2 : 1" / "2.0000 : 1.0000"），比对前先化成同一个样子
function normRatio(r) {
  const p = String(r || "").split(":").map(x => parseFloat(x));
  return (p.length === 2 && p[0] > 0 && p[1] > 0) ? `${p[0]}:${p[1]}` : "";
}
function ratioFactor(kind, ratio) { // kind: "bonus" | "split"
  const p = String(ratio || "").split(":").map(x => parseFloat(x));
  if (!(p.length === 2 && p[0] > 0 && p[1] > 0)) return null;
  return kind === "split" ? p[0] / p[1] : (p[0] + p[1]) / p[1];
}

// 免费凭单「X : Y」= 每持 Y 股送 X 张凭单 -> 每股几张（EDELTEQ 1:2 = 0.5，公告原文
// "1 Warrant for every 2 existing ordinary shares" 核对过）
function warrantPerShare(ratio) {
  const p = String(ratio || "").split(":").map(x => parseFloat(x));
  return (p.length === 2 && p[0] > 0 && p[1] > 0) ? p[0] / p[1] : null;
}
// 有 "warrant" 字眼 ≠ 白拿的凭单。必须看公告原文，三种都实测过：
//   白拿  Bonus Issue (Warrants) GCB 2025："ISSUANCE OF ... FREE WARRANTS ... FOR EVERY FOUR (4) EXISTING SHARES"
//   白拿  Others (Warrants)      GCB 2019："Issue of ... free warrants ... for every 3 existing ordinary shares"
//   要钱  Rights Issue (Shares & Warrants) YINSON 2022：附加股 RM1.41 一股，认购了才附送凭单
//         —— 公告里照样有 "FREE DETACHABLE WARRANTS" 字眼，只看字眼会误判，所以先挡 RIGHT
//   不算  Others (Shares & Warrants) AFFIN 2000："Existing warrantholders entitlement to the adjustment"
//         —— 那是给旧凭单持有人调行使价，不是发新凭单给股东
function isFreeWarrant(type, desc) {
  const t = String(type || "").toUpperCase();
  if (!t.includes("WARRANT")) return false;
  if (t.includes("RIGHT")) return false;                       // 要出钱认购才有 -> 不自动给
  const d = String(desc || "").trim();
  if (!d) return t.includes("BONUS");                          // 没有公告文字时只信 "Bonus Issue (Warrants)"
  if (/existing warrant\s?holders|adjustment to the/i.test(d)) return false; // 调整旧凭单，不是新发
  if (/rights issue|issue price|subscription price/i.test(d)) return false;  // 描述里透露要认购
  // 要同时是「发新凭单」和「每持 N 股送 M 张」。注意 MINOX/RAMSSOL 写 "BONUS ISSUE OF ... WARRANTS"
  // 没有 free 字眼（bonus 本身就是白送），所以不能只认 free。
  const isIssue = /bonus issue|free\s+(\w+\s+){0,2}warrants?|issuance of|issue of/i.test(d);
  const perShare = /warrants?\s+for every|for every\s+[\w()\s]{0,20}(existing\s+)?(ordinary\s+)?shares?/i.test(d);
  return isIssue && perShare;
}
// 现在还在市的全部 counter（2700+）。用途：判断凭单到期了没有。
// 不能用「KLSE Screener 抓不抓得到价格」来判断 —— 它连早就下市的凭单也照样回传旧价（GCB-WA 实测）。
let liveSymbolsCache = null;
async function liveSymbols() {
  if (liveSymbolsCache) return liveSymbolsCache;
  const r = await fetch(PAS_SYMBOLS_URL, { headers: { "User-Agent": UA, "Referer": "https://www.pickastock.info/" } });
  liveSymbolsCache = new Set(Object.keys(await r.json()));
  return liveSymbolsCache;
}
// 把 Pick@Stock 的 EntitlementType 归类。返回 null = 跟股数无关，直接跳过。
function classifyPas(type) {
  const t = String(type || "").toUpperCase();
  if (t.includes("WARRANT")) return { kind: null, auto: false };          // 免费凭单：另一种证券，股数不变
  if (t.includes("RIGHT")) return { kind: null, auto: false };            // 附加股：要出钱，用户自己决定
  if (t.includes("SPECIE")) return { kind: null, auto: false };           // dividend in specie：派别家公司的股
  if (t.includes("CONSOLIDAT") || t.includes("SPLIT") || t.includes("SUBDIVI")) return { kind: "split", auto: true };
  if (t.includes("BONUS") || t.includes("SHARE DIVIDEND")) return { kind: "bonus", auto: true };
  if (t.includes("DIVIDEND") || t.includes("DISTRIBUTION") || t.includes("CAPITAL REPAYMENT")) return null; // 现金，走另一个接口
  return { kind: null, auto: false }; // "Others" 等含糊类别 -> 交给 i3 判，判不出就人工看
}
async function pasEntitlements(code) {
  // Cloudflare 边缘快取 6 小时（只快取成功的）：每次开网页都会查顾客买过的 100 多支，不要每次都去敲 Pick@Stock
  const r = await fetch(PAS_ENT_URL + encodeURIComponent(code) + "?page=1&rows=200",
    { headers: { "User-Agent": UA, "Referer": "https://www.pickastock.info/" },
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 21600, "300-599": -1 } } });
  if (!r.ok) throw new Error("pickastock HTTP " + r.status);
  const j = await r.json();
  return Array.isArray(j.items) ? j.items : [];
}
// 个股的现金股息（2026-12-11 Dallen 定：顾客持股的股息以 Pick@Stock 为准，i3investor 当备用）
// GET /api/dividends?codes=5106,1155（一次最多 20 支，每支一个外部请求；Cloudflare 一次最多 50 个）
//   -> { version, data: { "5106": [{ exDate:"2026-11-12", annDate, payDate:"2026-12-01", dps:0.0235, text }], "9999": { error } } }
// 同一天几笔派息加成一笔（IJM 2026-06-29 = 0.05 + 0.01；拆开 / 合起来来源写法不同，分开记会记两次）。
// 金额用 Pick@Stock 的数字栏位 Dividend（RM）；百分比（DividendPerc）、外币、没有数字的 -> dps = null，网站只显示、不自动记。
const PAS_DIV_YEARS = 6;
async function pasDividends(code) {
  const items = await pasEntitlements(code);
  const from = new Date(Date.now() - PAS_DIV_YEARS * 365.25 * 86400e3).toISOString().slice(0, 10);
  const byDay = new Map();
  for (const it of items) {
    const t = String(it.EntitlementType || "").toUpperCase();
    if (!(t.includes("DIVIDEND") || t.includes("DISTRIBUTION")) || t.includes("SPECIE")) continue;
    const exDate = isoFromDMonY(String(it.ExDate || ""));
    if (!exDate || exDate < from) continue;
    const desc = String(it.EntitlementDesc || it.EntitlementType || "").trim();
    const rm = typeof it.Dividend === "number" && it.Dividend > 0 && it.DividendPerc == null
      && !/\b(USD|SGD|HKD|AUD|GBP|EUR|CNY|RMB)\b|US\$|S\$/i.test(desc) ? it.Dividend : null;
    if (!byDay.has(exDate)) byDay.set(exDate, { exDate, annDate: isoFromDMonY(String(it.AnnDate || "")), parts: [] });
    byDay.get(exDate).parts.push({ rm, pay: isoFromDMonY(String(it.TransferDate || "")), text: desc || String(it.EntitlementType || "") });
  }
  return [...byDay.values()].map(d => ({
    exDate: d.exDate, annDate: d.annDate,
    payDate: d.parts.every(x => x.pay) ? d.parts.map(x => x.pay).sort().pop() : "",   // 派息日；同一天除息有两笔、派息日不同 -> 用最迟那天；有一笔不知道 -> 空的
    dps: d.parts.every(x => x.rm !== null) ? Math.round(d.parts.reduce((a, x) => a + x.rm, 0) * 1e6) / 1e6 : null,
    text: d.parts.map(x => x.text).join("；").slice(0, 200),
  })).sort((a, b) => a.exDate.localeCompare(b.exDate));
}
async function i3Entitlements(code) {
  const html = await (await fetch(I3_ENT_URL + encodeURIComponent(code), { headers: { "User-Agent": UA } })).text();
  const m = html.match(/var dtdata = (\[.*?\]);/s);
  if (!m) return [];
  return JSON.parse(m[1]).map(r => ({
    exDate: isoFromDMY(String(r[1] || "")), annDate: isoFromDMY(String(r[0] || "")),
    type: String(r[2] || "").toUpperCase(), subject: String(r[3] || ""), ratio: String(r[4] || "").trim(),
    detail: String(r[5] || ""), // 详情页链接，里面有 Bursa 公告原文
  })).filter(x => x.exDate && x.type !== "DIVIDEND");
}
// i3 只写 BONUS_ISSUE、看不出是股票还是凭单时，去详情页读 Bursa 公告原文来断。
// EDELTEQ 实例读到："Bonus issue of up to 292,894,596 free warrants ... 1 Warrant for every 2 existing ordinary shares"
async function i3IsWarrant(detailPath) {
  if (!detailPath) return null;
  try {
    const html = await (await fetch("https://klse.i3investor.com" + detailPath,
      { headers: { "User-Agent": UA, "Referer": "https://klse.i3investor.com/" } })).text();
    const txt = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    if (/renounceable|rights issue|issue price of rm/i.test(txt)) return null; // 要认购的，不是白拿
    if (/free warrants?|bonus issue of .{0,40}warrants?|warrants? for every/i.test(txt)) return true;
    if (/bonus issue of .{0,60}(ordinary )?shares?/i.test(txt)) return false;
  } catch (e) { /* 读不到就当不确定 */ }
  return null; // 断不出来 -> 交给用户人工看
}
async function corpActions(code) {
  // 两个源同时抓；Pick@Stock 是主，i3 用来 (a) 解释 "Others" (b) 补 Pick@Stock 漏掉的
  const [pas, i3] = await Promise.all([
    pasEntitlements(code).catch(() => null),
    i3Entitlements(code).catch(() => []),
  ]);
  if (pas === null) throw new Error("pickastock entitlement failed for " + code);
  // 同一天可能有好几笔（PHARMA 2013-05-31 同时有 BONUS_ISSUE 1:10 和 STOCK_SPLIT 2:1），
  // 只按日期找会拿错笔 -> 先用「日期+比例」精确配对，配不到才退回只看日期。
  const i3ByKey = new Map(), i3ByDate = new Map();
  for (const e of i3) {
    const k = e.exDate + "|" + normRatio(e.ratio);
    if (!i3ByKey.has(k)) i3ByKey.set(k, e);
    if (!i3ByDate.has(e.exDate)) i3ByDate.set(e.exDate, e);
  }

  const out = [], seen = new Set();
  for (const it of pas) {
    const exDate = isoFromDMonY(String(it.ExDate || ""));
    if (!exDate) continue;
    const cls = classifyPas(it.EntitlementType);
    if (cls === null) continue; // 现金股息
    const ratio = String(it.Ratio || "").trim();
    let { kind, auto } = cls;
    // Pick@Stock 用 "Others" 装拆股，含糊；问 i3 同一天是什么
    if (!kind && ratio) {
      const peer = i3ByKey.get(exDate + "|" + normRatio(ratio)) || i3ByDate.get(exDate);
      const pt = peer ? peer.type : "";
      if (pt.includes("SPLIT") || pt.includes("CONSOLIDAT")) { kind = "split"; auto = true; }
    }
    const factor = kind ? ratioFactor(kind, ratio) : null;
    const isW = isFreeWarrant(it.EntitlementType, it.EntitlementDesc);
    seen.add(exDate);
    out.push({
      exDate, annDate: isoFromDMonY(String(it.AnnDate || "")),
      type: String(it.EntitlementType || ""), subject: String(it.EntitlementDesc || it.EntitlementType || ""),
      ratio, factor, source: "pickastock", ref: it.ReferenceUrl || "",
      autoApply: !!(auto && factor && factor !== 1),
      needCheck: false,
      isWarrant: isW, perShare: isW ? warrantPerShare(ratio) : null,
    });
  }
  // i3 有、Pick@Stock 没有的（例：EDELTEQ 的凭单）：去详情页读公告原文断是股票还是凭单；断不出才丢给用户
  for (const e of i3) {
    if (seen.has(e.exDate)) continue;
    const w = e.type.includes("BONUS") || e.type.includes("WARRANT") ? await i3IsWarrant(e.detail) : null;
    out.push({
      exDate: e.exDate, annDate: e.annDate, type: e.type, subject: e.subject, ratio: e.ratio,
      factor: w === false ? ratioFactor("bonus", e.ratio) : null,
      source: w === null ? "i3investor" : "i3investor+announcement", ref: "",
      autoApply: false,   // 单一来源，股数一律不自动改
      needCheck: w === null, // 公告读得出来就不用再问用户
      isWarrant: w === true, perShare: w === true ? warrantPerShare(e.ratio) : null,
    });
  }
  out.sort((a, b) => a.exDate.localeCompare(b.exDate));

  // 凭单代号：Bursa 惯例是母股代码 + WA / WB / WC…，按送出的先后顺序排。
  // 到期的凭单不能算进持仓 -> 用 Pick@Stock 的在市 symbol 表确认（不能用「有没有价格」判断，
  // KLSE Screener 连早就下市的凭单也照回旧价，GCB-WA 实测）。
  const base = (pas[0] && pas[0].Symbol) ? String(pas[0].Symbol).toUpperCase() : "";
  const wEvents = out.filter(x => x.isWarrant && x.perShare > 0);
  if (base && wEvents.length) {
    const live = await liveSymbols().catch(() => null);
    wEvents.forEach((e, i) => {
      const letter = String.fromCharCode(65 + i); // 第1次送 -> WA，第2次 -> WB…
      e.warrantSymbol = `${base}-W${letter}`;
      e.warrantCode = `${code}W${letter}`;
      e.warrantLive = live ? live.has(e.warrantSymbol) : null; // null = 查不到在市名单，前端不要自动加
    });
  }
  return out;
}
function isoFromDMY(s) { // "10-Mar-2026" -> "2026-03-10"
  const p = s.split("-");
  return (p.length === 3 && MON3[p[1]]) ? `${p[2]}-${MON3[p[1]]}-${p[0].padStart(2, "0")}` : "";
}
function isoFromDMonY(s) { // "10 Mar 2026" -> "2026-03-10"
  const p = String(s).trim().split(/\s+/);
  return (p.length === 3 && MON3[p[1]]) ? `${p[2]}-${MON3[p[1]]}-${p[0].padStart(2, "0")}` : "";
}

// 红股 / 拆股 / 送股 预告（i3investor「Bonus, Share Split & Consolidation」）
// GET /api/entitlements -> [{exDate, annDate, stock, code, type, ratio, factor, price}]
// 比例意思（已用 Yahoo 交叉验证）：
//   Bonus Issue / Share Dividend  "X : Y" = 每持 Y 送 X  -> 倍数 (X+Y)/Y
//   Share Consolidation           "X : Y" = Y 股并成 X 股 -> 倍数 X/Y
const ENT_URL = "https://klse.i3investor.com/web/entitlement/other/latest";
async function entitlements() {
  const out = [];
  for (const r of await i3TableRows(ENT_URL,
    { ann: I3_COL.ann, stock: I3_COL.stock, type: ["subject"], price: I3_COL.price, ratio: ["ratio"], ex: I3_COL.ex })) {
    const type = r.type;
    if (type === "Adjustment" || type === "Profit Payment") continue; // 窝轮调整/派息，不是股数变动
    const ratio = r.ratio;
    const p = ratio.split(":").map(x => parseFloat(x));
    let factor = null;
    if (p.length === 2 && p[0] > 0 && p[1] > 0) {
      factor = /consolidation|consolidat/i.test(type) ? p[0] / p[1] : (p[0] + p[1]) / p[1];
    }
    out.push({
      exDate: r.ex, annDate: r.ann,
      stock: r.stock, code: r.code,
      type, ratio, factor, price: r.price,
    });
  }
  return out;
}

// i3investor 2026-12 改版（V3-26）：资料不再放在 `var dtdata = [...]`，改成网页里的 <table id="dttable-...">，
// 一页 50 笔、下面有 ?page=2 的连结。照表头的栏名找每一栏（不靠第几栏）；股票代号从「Stock Name」那格的连结拿
// （/web/stock/entitlement/5080 -> 5080）。表找不到 / 表头少了要的栏 / 日期格式不对 = 页面又改了 -> 报错，
// 绝不回空列表假装没有资料。只用平常的请求（跟以前一样的 User-Agent），被挡就照实报错，不带浏览器身份绕。
const I3_MAX_PAGES = 12;
// 栏名（12/10 前後 i3 又改：「Ex Date」->「Ex-date」、「Ann. Date」->「Announcement date」、「Stock Name」->「Stock」，顺序也换了）：
// 比的时候只留英文字母、全小写；每一栏列出认得的几种写法。全部认不出 -> 照旧报错
const I3_COL = {
  ex: ["exdate"], ann: ["anndate", "announcementdate", "announced"], stock: ["stockname", "stock"],
  price: ["currentprice"], dividend: ["dividend", "amount"],
};
const I3_DATE = /^\d{2}-[A-Z][a-z]{2}-\d{4}$/;   // 25-Mar-2027（网站的 parseExDate 认这个格式）
async function i3TableRows(url, need) {
  const out = [], seenIds = new Set();
  for (let n = 1; n <= I3_MAX_PAGES; n++) {
    const u = n === 1 ? url : url + (url.includes("?") ? "&" : "?") + "page=" + n;
    const res = await fetch(u, { headers: { "User-Agent": UA } });
    if (!res.ok) throw new Error(`i3investor HTTP ${res.status} (page ${n})`);
    const html = await res.text();
    const a = html.search(/<table[^>]*id="dttable-/);
    if (a < 0) throw new Error(`i3investor table not found (page ${n}) - page changed?`);
    const b = html.indexOf("</table>", a), t = html.slice(a, b < 0 ? undefined : b);
    const th = [...((t.match(/<thead[\s\S]*?<\/thead>/) || [""])[0]).matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map(m => stripTags(m[1]).toLowerCase().replace(/[^a-z]/g, ""));
    const col = {};
    for (const [k, names] of Object.entries(need)) {
      col[k] = th.findIndex(h => names.includes(h));
      if (col[k] < 0) throw new Error(`i3investor column "${names[0]}" not found (page ${n}; header: ${th.join(",")}) - page changed?`);
    }
    const body = (t.match(/<tbody[\s\S]*?<\/tbody>/) || [""])[0];
    for (const m of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
      if (tds.length < th.length - 1) continue;   // 「没有资料」那种一格的提示行
      const id = (m[1].match(/\/web\/entitlement\/detail\/([\w-]+)/) || [])[1];
      if (id) { if (seenIds.has(id)) continue; seenIds.add(id); }   // 翻页时资料刚好更新、同一笔出现两次 -> 只算一次
      const row = {};
      for (const k of Object.keys(need)) row[k] = stripTags(tds[col[k]] || "");
      row.code = ((tds[col.stock] || "").match(/\/web\/stock\/entitlement\/([^"'/?#]+)/) || [])[1] || "";
      if (row.ex && !I3_DATE.test(row.ex)) throw new Error(`i3investor date format changed: "${row.ex}"`);
      out.push(row);
    }
    if (!new RegExp(`[?&]page=${n + 1}(?![0-9])`).test(html)) return out;   // 没有下一页
  }
  throw new Error(`i3investor has more than ${I3_MAX_PAGES} pages - not reading a partial list`);
}

// 历史股息（近5年）：给「顾客持有期间的股息」自动补记用
// GET /api/divhistory?symbols=7293.KL,5185.KL -> { "7293.KL": [{exDate:"2025-12-03", dps:0.01}, ...] }
async function divHistory(symbol) {
  const p2 = Math.floor(Date.now() / 1000);
  const p1 = p2 - 5 * 365 * 24 * 3600; // 近5年
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=div`,
    { headers: { "User-Agent": UA } });
  const res = (await r.json()).chart.result[0];
  const evs = (res && res.events && res.events.dividends) || {};
  return Object.values(evs).map(e => ({
    exDate: new Date(e.date * 1000).toISOString().slice(0, 10),
    dps: e.amount,
  })).filter(d => d.dps > 0).sort((a, b) => a.exDate.localeCompare(b.exDate));
}

// 红股/拆股（近5年）：给「持仓自动调整股数」用
// GET /api/splits?symbols=5185.KL -> { "5185.KL": [{exDate:"2025-04-30", factor:1.0556, ratio:"19:18"}] }
async function splitHistory(symbol) {
  const p2 = Math.floor(Date.now() / 1000);
  const p1 = p2 - 5 * 365 * 24 * 3600;
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=split`,
    { headers: { "User-Agent": UA } });
  const res = (await r.json()).chart.result[0];
  const evs = (res && res.events && res.events.splits) || {};
  return Object.values(evs).map(e => ({
    exDate: new Date(e.date * 1000).toISOString().slice(0, 10),
    factor: e.numerator / e.denominator, // 持股要乘的倍数（如 1送18 -> 19/18）
    ratio: e.splitRatio || `${e.numerator}:${e.denominator}`,
  })).filter(s => s.factor > 0 && s.factor !== 1).sort((a, b) => a.exDate.localeCompare(b.exDate));
}

// 每日收盘价（给投资者组合页回推历史市值用）
// GET /api/closes?symbols=1155.KL,5185.KL&from=2024-11-18 -> { "1155.KL": { d: ["2024-11-18", ...], c: [9.86, ...] } }
// ⚠️ Yahoo 的 close 是【拆股调整後】的价。实测 5185.KL 2025-04-30 送股 19:18：
//    除权前的 close 尾数是 2.5578939… = 2.70 ÷ (19/18)，除权後才是 2.65 这种正常价位。
//    回推历史时用的是「当时的股数」，所以要把除权前的价乘回去，变回当天真正的成交价。
async function dailyCloses(symbol, from) {
  const p1 = Math.floor(Date.parse(from + "T00:00:00Z") / 1000) - 7 * 86400;  // 多抓一週，第一天也有前一天的价
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=split`,
    { headers: { "User-Agent": UA } });
  const res = (await r.json()).chart.result[0];
  const myt = t => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 10);   // 马来西亚日期
  const ts = res.timestamp || [];
  const close = (((res.indicators || {}).quote || [])[0] || {}).close || [];
  const splits = Object.values((res.events && res.events.splits) || {})
    .map(e => ({ day: myt(e.date), f: e.numerator / e.denominator }))
    .filter(x => x.f > 0 && x.f !== 1);
  const d = [], c = [];
  for (let i = 0; i < ts.length; i++) {
    const px = close[i];
    if (px == null || !(px > 0)) continue;
    const day = myt(ts[i]);
    let f = 1;
    for (const sp of splits) if (sp.day > day) f *= sp.f;   // 这天之後才除权 -> 乘回去
    d.push(day);
    c.push(Math.round(px * f * 10000) / 10000);
  }
  return { d, c };
}

// 昨收（组合页的「今天涨跌」）：Yahoo 出错、没有、只有一天、或者最後一天早过 7 天前 -> 也问 KLSE Screener，哪边最後一天比较新就用哪边，一样新就用天数多的。
// Yahoo 有时只给最後一天：KLSE 还没有那一天（开市中）-> KLSE 的历史接上 Yahoo 那一天；KLSE 也问不到 -> 照传一天，网页会写「没算」
// 用到 KLSE 的答案多一个 k: 1：它的旧价已经改成合股、拆股之後的价，没有还原（Yahoo 的有还原），网页在除权那天不用它
// 两边都答了没有 -> { d: [], c: [] }；有一边问不到、又没有可以用的价 -> 出错（网页一个当没有变，一个写「没算」，不可以混）
async function closesBoth(symbol, from) {
  const n = x => x ? x.d.length : 0, last = x => n(x) ? x.d[n(x) - 1] : "", fresh = new Date(Date.now() + 8 * 3600e3 - 7 * 864e5).toISOString().slice(0, 10);
  let y = null, lost = "";
  try { y = await dailyCloses(symbol, from); } catch (e) { if (!/of null/.test(String(e))) lost = "yahoo " + e; }   // chart.result 是 null = Yahoo 没有这一支
  if (last(y) >= fresh && n(y) > 1) return y;
  let k = null;
  try { k = await klseCloses(symbol.replace(/\.KL$/, ""), from); } catch (e) { if (last(y) >= fresh) return y; throw e; }
  if (last(k) > last(y) || (last(k) === last(y) && n(k) > n(y))) return { ...k, k: 1 };
  if (n(y) === 1 && n(k) && last(k) < last(y)) return { d: [...k.d, y.d[0]], c: [...k.c, y.c[0]], k: 1 };
  if (last(y)) return y;
  if (lost) throw new Error(lost);
  return { d: [], c: [] };
}
async function klseCloses(code, from) {
  const p1 = Math.floor(Date.parse(from + "T00:00:00Z") / 1000) - 7 * 86400, p2 = Math.floor(Date.now() / 1000) + 86400;
  const r = await fetch(`https://www.klsescreener.com/v2/trading_view/history?symbol=${encodeURIComponent(code)}&resolution=D&from=${p1}&to=${p2}`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("klse HTTP " + r.status);
  const j = await r.json(), d = [], c = [];
  if (j.s === "no_data") return { d, c };
  if (j.s !== "ok" || !Array.isArray(j.t) || !Array.isArray(j.c)) throw new Error("klse " + j.s);
  j.t.forEach((t, i) => { if (j.c[i] > 0) { d.push(new Date(t * 1000).toISOString().slice(0, 10)); c.push(+j.c[i]); } });   // t 的 UTC 日期就是马来西亚日期
  return { d, c };
}

// Yahoo 抓不到时的后备：从 KLSE Screener 个股页抓现价（用数字代码）
async function klseQuote(code) {
  const html = await (await fetch("https://www.klsescreener.com/v2/stocks/view/" + encodeURIComponent(code),
    { headers: { "User-Agent": UA } })).text();
  const m = html.match(/id="price-fixed"[^>]*data-value="([\d.]+)"/i);
  if (!m) return null;
  const nm = html.match(/<title>\s*([^:<]+?)\s*:/i);
  return { price: parseFloat(m[1]), name: nm ? nm[1].trim() : undefined, source: "klse" };
}

// 从 KLSE Screener IPO 页建「短名 -> 数字代码」对照表（如 SUM -> 0459）
function parseKlseCodes(html) {
  const map = {};
  const re = /\/v2\/stocks\/view\/([0-9A-Z]+)">([^<]+)<\/a><\/h4>/gi;
  let m;
  while ((m = re.exec(html)) !== null) map[m[2].trim().toUpperCase()] = m[1];
  return map;
}

// 从「单篇文章正文」里抽目标价：要求「目标价/合理价/fair value」紧贴数字，
// 避免误抓发售价/盈利等无关数字（给顾客看的，宁可漏掉也不能错）
function targetFromBody(t) { return targetFromBodyEx(t).price; }
// 除了数字，也回报它在正文里的位置 —— 研究行名字要在这个位置附近才算数
function targetFromBodyEx(t) {
  const pats = [
    /(?:目标价|合理价|公平价值)[^0-9]{0,10}(\d+(?:\.\d+)?)\s*(仙|sen|令吉)?/i,
    /(?:fair value|target price)[^0-9]{0,10}(?:RM\s*)?(\d+(?:\.\d+)?)\s*(仙|sen|令吉)?/i,
    /(\d+(?:\.\d+)?)\s*(仙|sen)\s*(?:的)?(?:目标价|合理价|fair value|target price)/i,
  ];
  for (const p of pats) {
    const m = t.match(p);
    if (m) {
      const v = +m[1], u = (m[2] || "").toLowerCase();
      const price = (u === "仙" || u === "sen" || (u === "" && v >= 5)) ? (v / 100).toFixed(2) : v.toFixed(2);
      return { price, idx: m.index };
    }
  }
  // 「同等/相同目标价」= 跟 IPO 发售价一样
  if (/(?:同等|相同)\s*目标价|目标价[^0-9]{0,8}(?:同等|相同)|equal[^.]{0,15}(?:target|fair value)/i.test(t)) {
    const m = t.match(/(\d+(?:\.\d+)?)\s*仙\s*(?:的)?(?:发售价|新股|IPO)/) || t.match(/(?:发售价|IPO price)[^0-9]{0,8}(?:RM)?\s*(\d+(?:\.\d+)?)/i);
    if (m) { const v = +m[1]; return { price: (v >= 5 ? v / 100 : v).toFixed(2), idx: m.index }; }
  }
  return { price: "", idx: -1 };
}
// 从新闻标题抓超额认购倍数（iSaham 字段更新慢/不更新，新闻先有）
// 同一只股不同标题可能写 7.77 或圆整的 7.8 —— 取「小数位最多」那个（最精确）
function oversubFromNews(list) {
  const titles = stripTags((list.match(/<h2 class="figcaption"><a[^>]*>([^<]+)<\/a>/gi) || []).join(" || "));
  const nums = [];
  let m;
  const re1 = /(?:oversubscribed\s*(?:by\s*)?|超额认购\s*(?:近|逾|约)?\s*)(\d+(?:\.\d+)?)\s*(?:times|倍)/gi;
  while ((m = re1.exec(titles)) !== null) nums.push(m[1]);
  const re2 = /(\d+(?:\.\d+)?)\s*(?:times|倍)\s*(?:的)?(?:oversubscrib\w*|超额认购|超购)/gi;
  while ((m = re2.exec(titles)) !== null) nums.push(m[1]);
  if (!nums.length) return "";
  nums.sort((a, b) => ((b.split(".")[1] || "").length) - ((a.split(".")[1] || "").length));
  return nums[0] + "x";
}
// 超额认购统一成两位小数：7.8x -> 7.80x，26.92x -> 26.92x，空的保持空
function fmtOversub(s) {
  const m = (s || "").match(/(\d+(?:\.\d+)?)/);
  return m ? (+m[1]).toFixed(2) + "x" : "";
}
// 抓某只股的新闻：所有研究行目标价（点进正文）+ 超额认购倍数（从标题）。best-effort
async function collectNews(stockCode) {
  // 抓 2 页新闻：IPO 上市当天大量新闻会把几天前的研报挤到第 2 页
  const ua = { headers: { "User-Agent": UA } };
  const list = (await fetch(KLSE_NEWS_URL + stockCode, ua).then(r => r.text()))
    + (await fetch(KLSE_NEWS_URL + stockCode + "/2", ua).then(r => r.text()).catch(() => ""));
  const out = [], seen = new Set();
  let fetched = 0, origFetched = 0, m;
  const re = /<h2 class="figcaption"><a[^>]*href="(\/v2\/news\/view\/[^"]+)"[^>]*>([^<]+)<\/a>/gi;
  while ((m = re.exec(list)) !== null) {
    if (fetched >= 6) break;
    const title = stripTags(m[2]);
    if (MULTI_STOCK_TITLE.test(title)) continue; // 跳过一次讲多只股的文章
    const chunk = stripTags(list.slice(m.index, m.index + 500)); // 标题 + 摘要，判断要不要点进去
    if (!RESEARCH_HOUSES.test(chunk) && !TARGET_KW.test(chunk) && !RESEARCHY_TITLE.test(title)) continue;
    fetched++;
    let rawArt;
    try { rawArt = await fetch("https://www.klsescreener.com" + m[1], { headers: { "User-Agent": UA } }).then(r => r.text()); }
    catch (e) { continue; }
    let body = stripTags(rawArt);
    let { price, idx } = targetFromBodyEx(body);
    // KLSE Screener 有些文章只是节选（TheStar snapshot），数字被截掉——跟去原文抓（每股最多2次）
    // 名单没命中也可能是新的研究行 -> 格式认得出就同样值得跟去原文抢
    if (!price && origFetched < 2 && (RESEARCH_HOUSES.test(body) || houseByShape(body))) {
      const om = rawArt.match(/href="(https?:\/\/www\.thestar\.com\.my[^"]+)"/i);
      if (om) {
        origFetched++;
        const origUrl = om[1].replace(/^http:/, "https:");
        // TheStar 挡 Cloudflare 机房：先直连，不行就走 r.jina.ai 文字镜像（实测能读到全文）
        for (const u of [origUrl, "https://r.jina.ai/" + origUrl]) {
          try {
            const ot = stripTags(await fetch(u, { headers: { "User-Agent": UA } }).then(r => r.text()));
            const e2 = targetFromBodyEx(ot);
            if (e2.price) { price = e2.price; idx = e2.idx; body = ot; break; } // 投行名字也从原文认
          } catch (e) {}
        }
      }
    }
    if (!price) continue;
    const source = houseFromBody(body, idx);
    // 认不出名字的不能拿「未标明」当去重键，不然两家不同的研报会互相消掉
    const key = (source && source !== HOUSE_UNKNOWN) ? source : price;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ price, source, headline: stripTags(m[2]), url: "https://www.klsescreener.com" + m[1] });
  }
  return { targets: out, oversub: oversubFromNews(list) };
}

// 把 HTML 实体还原成普通文字（M &amp; A -> M & A，O&#039;G -> O'G）
function decodeEntities(s) {
  return (s || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&nbsp;/g, " ")
    .replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}
const stripTags = s => decodeEntities((s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// 从 iSaham IPO 页解析出 ACE / Main 即将上市公司
const MON3 = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

// 从 KLSE Screener /v2/ipos 解析即将上市的 ACE / Main 公司
// （iSaham 2026-07 起被 Cloudflare 锁死，改用这里；underwriter 字段这里没有）
// 只数「解析得出来的 IPO 卡」有几张（不管上市日期和板块）。
// 页面上有几张 IPO 卡，其中「上市日在未来」的有几张。
// ⚠️ 判断健不健康【不能只看读到卡片】。2026-08 踩过：读到 100 张、解出 0 笔，
//    系统照样回报 sourceOk:true，於是「一个即将上市的都抓不到」被当成正常状态好几个星期。
//    所以这里要另外数「未来的卡」，让端点可以比对「有未来的卡却解出 0 笔 = 解析坏了」。
function scanIpoCards(html) {
  const today = new Date().toISOString().slice(0, 10);
  let seen = 0, future = 0;
  for (const c of html.split('<div class="card mb-3').slice(1)) {
    const yr = c.match(/title="(20\d\d)"/);
    const mo = c.match(/text-uppercase">([A-Z][a-z]{2})/);
    const dy = c.match(/<h3>(\d{1,2})<\/h3>/);
    const cm = c.match(/\/v2\/stocks\/view\/([0-9A-Z]+)">([^<]+)<\/a><\/h4>/);
    if (!(yr && mo && dy && cm)) continue;   // 不要求 Board：未上市的卡本来就没有那一栏
    seen++;
    const iso = `${yr[1]}-${MON3[mo[1]] || "00"}-${dy[1].padStart(2, "0")}`;
    if (iso >= today) future++;
  }
  return { seen, future };
}

function parseIpos(html) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = [];
  for (const c of html.split('<div class="card mb-3').slice(1)) {
    const yr = c.match(/title="(20\d\d)"/);
    const mo = c.match(/text-uppercase">([A-Z][a-z]{2})/);
    const dy = c.match(/<h3>(\d{1,2})<\/h3>/);
    const cm = c.match(/\/v2\/stocks\/view\/([0-9A-Z]+)">([^<]+)<\/a><\/h4><span[^>]*>([^<]+)<\/span>/);
    const board = c.match(/Board:\s*<\/span>\s*<strong>([^<]+)/);
    // ⚠️ Board 只有【已上市】的卡才有，还没上市的没有这一栏。
    //    以前把它列为必要条件 -> 每一个「即将上市」的 IPO 都被丢掉，
    //    而这个功能唯一的用途就是提醒即将上市的。2026-08-03 实测：101 张卡里
    //    yr/mo/dy/cm 全部命中，只有唯一那个即将上市的 UNIPAC(0468) 没有 Board。
    if (!(yr && mo && dy && cm)) continue;
    const iso = `${yr[1]}-${MON3[mo[1]] || "00"}-${dy[1].padStart(2, "0")}`;
    if (iso < today) continue;                    // 只要还没上市的
    const bd = board ? board[1].trim() : "";      // 没这一栏 = 板块还没公布
    if (bd && !bd.includes("ACE") && !bd.includes("Main")) continue; // 有写才筛；没写不能当作不合格
    const close = c.match(/Close:<\/span>\s*([0-9]{1,2}\s[A-Za-z]{3})/);
    const sec = c.match(/Sector:\s*<\/span>\s*<strong>([^<]+)/);
    const sub = c.match(/Sub sector:\s*<\/span>\s*<strong>([^<]+)/);
    const price = c.slice(cm.index + cm[0].length).match(/>\s*([0-9]+\.[0-9]{1,3})\s*</);
    let biz = sec ? stripTags(sec[1]) : "";
    if (sub) biz += " · " + stripTags(sub[1]);
    rows.push({
      stockCode: cm[1],
      code: cm[2].trim(),
      name: stripTags(cm[3]),
      market: bd.includes("Main") ? "Main" : (bd.includes("ACE") ? "ACE" : "待公布"),
      price: price ? (+price[1]).toFixed(2) : "",
      listingDate: `${dy[1].padStart(2, "0")}-${mo[1]}-${yr[1]}`,
      closeDate: close ? close[1].replace(/\s/, "-") + "-" + (MON3[close[1].slice(-3)] > MON3[mo[1]] ? yr[1] - 1 : yr[1]) : "",   // 来源没有写年份：截止的月份大过上市的月份 = 上一年
      oversub: "",
      business: biz,
    });
  }
  return rows;
}

export { parseIpos }; // 便于本地测试

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors });

    try {
      if (url.pathname === "/api/quotes") {
        const symbols = (url.searchParams.get("symbols") || "").split(",").slice(0, 60);
        const out = {};
        await Promise.all(symbols.map(async raw => {
          const s = raw.trim().toUpperCase();
          if (!s) return;
          // 1) 先试 Yahoo
          try {
            const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(s),
              { headers: { "User-Agent": UA } });
            const meta = (await r.json()).chart.result[0].meta;
            if (meta && meta.regularMarketPrice > 0) {
              out[s] = {
                price: meta.regularMarketPrice,
                prevClose: meta.chartPreviousClose,
                name: meta.longName || meta.shortName,
                time: meta.regularMarketTime,
                source: "yahoo",
              };
              return;
            }
          } catch (e) {}
          // 2) Yahoo 没有 -> 自动转 KLSE Screener（窝轮/新股等）
          try {
            const q = await klseQuote(s.replace(/\.KL$/i, ""));
            if (q && q.price > 0) { out[s] = q; return; }
          } catch (e) {}
          out[s] = { error: "no price from Yahoo or KLSE" };
        }));
        return json(out);
      }

      if (url.pathname === "/api/corpactions") {
        const codes = (url.searchParams.get("codes") || "").split(",").slice(0, 60);
        const out = {};
        await Promise.all(codes.map(async raw => {
          const c = raw.trim().toUpperCase();
          if (!c) return;
          try { out[c] = await corpActions(c); } catch (e) { out[c] = { error: String(e) }; }
        }));
        return json({ version: WORKER_VERSION, data: out });
      }

      if (url.pathname === "/api/entitlements") {
        return json({ source: ENT_URL, version: WORKER_VERSION, rows: await entitlements() });
      }

      if (url.pathname === "/api/splits") {
        const symbols = (url.searchParams.get("symbols") || "").split(",").slice(0, 60);
        const out = {};
        await Promise.all(symbols.map(async raw => {
          const s = raw.trim().toUpperCase();
          if (!s) return;
          try { out[s] = await splitHistory(s); } catch (e) { out[s] = { error: String(e) }; }
        }));
        return json(out);
      }

      if (url.pathname === "/api/dividends") {
        const codes = (url.searchParams.get("codes") || "").split(",").map(c => c.trim()).filter(c => /^\d{4}$/.test(c)).slice(0, 20);
        const out = {};
        await Promise.all(codes.map(async c => {
          try { out[c] = await pasDividends(c); } catch (e) { out[c] = { error: String(e) }; }
        }));
        return json({ version: WORKER_VERSION, source: "pickastock", data: out });
      }

      if (url.pathname === "/api/divhistory") {
        const symbols = (url.searchParams.get("symbols") || "").split(",").slice(0, 60);
        const out = {};
        await Promise.all(symbols.map(async raw => {
          const s = raw.trim().toUpperCase();
          if (!s) return;
          try { out[s] = await divHistory(s); } catch (e) { out[s] = { error: String(e) }; }
        }));
        return json(out);
      }

      if (url.pathname === "/api/closes") {
        const from = url.searchParams.get("from") || "";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ error: "from=YYYY-MM-DD" }, 400);
        // klse=1：Yahoo 没有的也问 KLSE Screener（组合页用）。没有这个开关 -> 跟以前一模一样
        const klse = url.searchParams.get("klse") === "1";
        // 免费方案一次最多 50 个对外请求 -> 一次最多 40 支（klse=1 每支最多问两边，所以 20 支），网页那边会分批
        const symbols = (url.searchParams.get("symbols") || "").split(",").slice(0, klse ? 20 : 40);
        const out = {};
        await Promise.all(symbols.map(async raw => {
          const s = raw.trim().toUpperCase();
          if (!s) return;
          try { out[s] = await (klse ? closesBoth : dailyCloses)(s, from); } catch (e) { out[s] = { error: String(e) }; }
        }));
        return json(klse ? { version: WORKER_VERSION, klse: true, data: out } : { version: WORKER_VERSION, data: out });
      }

      if (url.pathname === "/api/exdividends") {
        let lastErr = "";
        for (const src of EXDIV_URLS) {
          try {
            // 两页的栏名一样（只是排的顺序不同），照栏名读（V3-26）；回传的格式跟以前一样
            const rows = (await i3TableRows(src,
              { ex: I3_COL.ex, stock: I3_COL.stock, price: I3_COL.price, dividend: I3_COL.dividend, ann: I3_COL.ann }))
              .map(r => ({ exDate: r.ex, annDate: r.ann, stock: r.stock, price: r.price, dividend: r.dividend, code: r.code }));
            if (rows.some(r => !r.exDate)) throw new Error("i3investor row without Ex Date - page changed?");
            return json({ source: src, version: WORKER_VERSION, rows });
          } catch (e) { lastErr += (lastErr ? " | " : "") + src.replace(/^https:\/\/[^/]+/, "") + " -> " + String(e); }   // 两个来源的错都报出来
        }
        return json({ error: lastErr || "all sources failed" }, 502);
      }

      if (url.pathname === "/api/ipos") {
        try {
          const page = await fetch(KLSE_IPO_URL, { headers: { "User-Agent": UA } }).then(r => r.text());
          // 分辨两件事（不能混）：
          //   a) 页面拿不到 / 结构变了 -> 真的坏了，报错
          //   b) 页面正常、卡片解析得到，只是没有「未上市的 ACE/Main」-> 正常的 0 家
          const scan = scanIpoCards(page);             // 页面上所有 IPO 卡 + 其中未来的有几张
          if (!scan.seen) return json({ error: "IPO source unavailable (blocked or structure changed)" }, 502);
          const rows = parseIpos(page);
          // 有未来的卡、却一笔都解不出来 = 解析规则跟页面对不上。
          // 这种情况必须报错，不能回报平安 —— 上次就是回报平安才让它坏了好几个星期。
          if (scan.future > 0 && rows.length === 0) {
            return json({ error: `IPO parser broken: ${scan.future} upcoming card(s) on page but 0 parsed`,
                          cardsSeen: scan.seen, futureSeen: scan.future }, 502);
          }
          // 每家抓研究行目标价 + 超额认购（并行，best-effort）
          await Promise.all(rows.map(async r => {
            try {
              const n = await collectNews(r.stockCode);
              if (n.targets.length) r.targets = n.targets;     // [{price, source, headline, url}, ...]
              if (!r.oversub && n.oversub) r.oversub = n.oversub;
            } catch (e) { /* 没有就留空 */ }
            // 板块：卡片上没写的（还没上市的都没写），去个股页补一下
            if (r.market === "待公布") {
              try { const b = await boardFromStock(r.stockCode); if (b) r.market = b; } catch (e) {}
            }
          }));
          for (const r of rows) if (r.oversub) r.oversub = fmtOversub(r.oversub); // 统一两位小数
          // futureSeen = 页面上「上市日在未来」的卡有几张。
          // 前端靠它分辨「真的没有新股在排队」(futureSeen=0) vs「有但我们解不出来」。
          return json({ source: KLSE_IPO_URL, version: WORKER_VERSION, sourceOk: true,
                        cardsSeen: scan.seen, futureSeen: scan.future, rows });
        } catch (e) {
          return json({ error: String(e) }, 502);
        }
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },
};
