'use strict';
/**
 * OPRA 耳机补偿目录（Open Portable headphone Response Archive）。
 *
 * 数据源是 OPRA 官方发布的 JSONL：
 *   https://opra.roonlabs.net/database_v1.jsonl
 * 每行一条记录，type 为 vendor / product / eq：
 *   { record: { type: 'product', data: { id, name, vendor_id } } }
 *   { record: { type: 'eq', data: { product_id, author, details, parameters: { gain_db, bands: [...] } } } }
 *
 * 补偿曲线就是一组参量均衡段：{ type: peak_dip|low_shelf|high_shelf, frequency, gain_db, q }。
 * 这里负责下载、缓存到本地、解析成扁平结构，并按名称搜索——渲染层只拿结果。
 * 抓取放在主进程（渲染层直接 fetch 会被跨域挡掉）。
 */
const fs = require('node:fs');
const path = require('node:path');

const OPRA_URL = 'https://opra.roonlabs.net/database_v1.jsonl';
const OPRA_ATTRIBUTION = 'https://github.com/opra-project/OPRA';
const CACHE_FILE = 'opra-catalog.json';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const BAND_TYPE_MAP = {
  peak_dip: 'peak',
  low_shelf: 'lowShelf',
  high_shelf: 'highShelf',
};

const str = (value) => (typeof value === 'string' ? value : '');
const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

/** 把 OPRA 的 band 列表转成引擎认识的 EqualizerBand。 */
function mapBands(rawBands) {
  if (!Array.isArray(rawBands)) return { bands: [], unsupported: [] };
  const unsupported = new Set();
  const bands = [];
  for (const raw of rawBands) {
    if (!raw || typeof raw !== 'object') continue;
    const rawType = str(raw.type);
    const filterType = BAND_TYPE_MAP[rawType];
    if (!filterType) {
      if (rawType) unsupported.add(rawType);
      continue;
    }
    const frequency = num(raw.frequency, NaN);
    const gain = num(raw.gain_db, NaN);
    const q = num(raw.q, NaN);
    if (!Number.isFinite(frequency) || !Number.isFinite(gain) || !Number.isFinite(q)) continue;
    bands.push({ frequency, gain, q, filterType });
  }
  return { bands, unsupported: [...unsupported] };
}

/** JSONL → 扁平目录。字段名以官方库为准，做防御性兼容。 */
function parseCatalog(text) {
  const vendors = new Map();
  const products = new Map();
  const eqs = new Map();

  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    // 真实格式：{ type, id, data: {...} } —— type 与 id 都在顶层。
    // 兼容旧写法 { record: { type, data } }。
    const outer = parsed && typeof parsed === 'object' && parsed.record ? parsed.record : parsed;
    const type = str(outer && outer.type);
    const data = (outer && outer.data) || {};
    const id = str((outer && outer.id) ?? data.id);
    if (!id) continue;

    if (type === 'vendor') {
      vendors.set(id, { id, name: str(data.name) || id });
    } else if (type === 'product') {
      products.set(id, {
        id,
        name: str(data.name) || id,
        vendorId: str(data.vendor_id ?? data.vendorId),
      });
    } else if (type === 'eq') {
      const parameters = data.parameters || {};
      const { bands, unsupported } = mapBands(parameters.bands);
      eqs.set(id, {
        id,
        productId: str(data.product_id ?? data.productId),
        author: str(data.author),
        details: str(data.details),
        preampDb: num(parameters.gain_db ?? parameters.gainDb, 0),
        bands,
        unsupported,
      });
    }
  }

  const list = [];
  for (const eq of eqs.values()) {
    const product = products.get(eq.productId);
    const vendor = product ? vendors.get(product.vendorId) : null;
    const productName = (product && product.name) || eq.productId;
    const vendorName = (vendor && vendor.name) || (product && product.vendorId) || '';
    list.push({
      id: eq.id,
      productId: eq.productId,
      productName,
      vendorName,
      author: eq.author,
      details: eq.details,
      preampDb: eq.preampDb,
      bands: eq.bands,
      applicable: eq.unsupported.length === 0 && eq.bands.length > 0,
      unsupported: eq.unsupported,
      label: `${vendorName} ${productName}`.trim(),
      search: `${vendorName} ${productName} ${eq.author} ${eq.details}`.toLowerCase(),
    });
  }
  list.sort((a, b) => a.label.localeCompare(b.label));
  return { entries: list, vendorCount: vendors.size, productCount: products.size };
}

function createOpraCatalog({ dataDir, log = console } = {}) {
  const cachePath = dataDir ? path.join(dataDir, CACHE_FILE) : '';
  let catalog = null;
  let fetchedAt = 0;
  let loading = null;

  const readCache = () => {
    if (!cachePath) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!raw || !Array.isArray(raw.entries)) return null;
      return raw;
    } catch { return null; }
  };

  const writeCache = (payload) => {
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(payload));
    } catch (error) {
      log.warn?.('[opra] 写缓存失败:', error.message);
    }
  };

  const download = async () => {
    const response = await fetch(OPRA_URL, {
      headers: { 'user-agent': 'Anemone-Echo', accept: 'application/jsonl,text/plain,*/*' },
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error(`OPRA 数据库返回 HTTP ${response.status}`);
    const text = await response.text();
    if (text.length < 1000) throw new Error('OPRA 数据库内容异常（过短）');
    const parsed = parseCatalog(text);
    if (!parsed.entries.length) throw new Error('OPRA 目录解析后为空');
    return parsed;
  };

  /** 取目录：优先内存 → 本地缓存 → 网络。force 时强制重下。 */
  async function ensure({ force = false } = {}) {
    if (catalog && !force) return catalog;
    if (loading && !force) return loading;
    const cached = force ? null : readCache();
    if (cached) {
      const age = Date.now() - Number(cached.fetchedAt || 0);
      const stillFresh = age < CACHE_TTL_MS;
      catalog = { entries: cached.entries, vendorCount: cached.vendorCount || 0, productCount: cached.productCount || 0 };
      fetchedAt = Number(cached.fetchedAt || 0);
      if (stillFresh) return catalog;
      // 过期就先给缓存，后台刷新
      void refresh().catch(() => {});
      return catalog;
    }
    loading = (async () => {
      try {
        const parsed = await download();
        catalog = parsed;
        fetchedAt = Date.now();
        writeCache({ fetchedAt, ...parsed });
        return catalog;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  async function refresh() {
    const parsed = await download();
    catalog = parsed;
    fetchedAt = Date.now();
    writeCache({ fetchedAt, ...parsed });
    return catalog;
  }

  async function search(query, { limit = 40 } = {}) {
    const data = await ensure();
    const needle = String(query || '').trim().toLowerCase();
    const rows = needle
      ? data.entries.filter((item) => item.search.includes(needle))
      : data.entries;
    return {
      ok: true,
      total: data.entries.length,
      vendors: data.vendorCount,
      products: data.productCount,
      updatedAt: fetchedAt,
      results: rows.slice(0, Math.max(1, Math.min(200, limit))).map((item) => ({
        id: item.id,
        label: item.label || item.productName,
        vendor: item.vendorName,
        product: item.productName,
        author: item.author,
        details: item.details,
        preampDb: item.preampDb,
        bandCount: item.bands.length,
        applicable: item.applicable,
        unsupported: item.unsupported,
      })),
    };
  }

  async function get(id) {
    const data = await ensure();
    const item = data.entries.find((entry) => entry.id === String(id || ''));
    if (!item) return null;
    return {
      id: item.id,
      label: item.label,
      preampDb: item.preampDb,
      bands: item.bands,
      applicable: item.applicable,
      unsupported: item.unsupported,
    };
  }

  return {
    search,
    get,
    refresh: async () => { await refresh(); return { ok: true, updatedAt: fetchedAt }; },
    status: () => ({
      loaded: Boolean(catalog),
      entries: catalog ? catalog.entries.length : 0,
      fetchedAt,
      source: OPRA_URL,
      attribution: OPRA_ATTRIBUTION,
      cachePath,
    }),
  };
}

module.exports = { createOpraCatalog, parseCatalog, OPRA_URL, OPRA_ATTRIBUTION };
