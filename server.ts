import express from 'express';
import * as cheerio from 'cheerio';
import iconv from 'iconv-lite';
import { GoogleGenAI } from '@google/genai';
import {
  normalizeCrawlUrl,
  decodeHtmlBuffer,
  formatNovelText,
  extractChapterNumber,
  isCatalogUpgradeLink,
  isLikelyChapterLink,
  isSameSiteHost,
} from './lib/crawlerHelpers.ts';

const app = express();

// Simple in-memory cache for scraped API responses. Workers are stateless
// across isolates, but within one isolate repeat searches / re-opens are
// common (hot keywords, back-and-forth between detail and reader), and
// live scraping costs 4-20s per call. TTLs are short so stale catalogs
// do not linger: search 5 min, catalog 10 min, chapter text 30 min.
const apiCache = new Map<string, { ts: number; data: any }>();
function cacheGet(key: string, ttlMs: number): any | null {
  const hit = apiCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) {
    apiCache.delete(key);
    return null;
  }
  return hit.data;
}
function cacheSet(key: string, data: any) {
  if (apiCache.size > 200) {
    const oldest = apiCache.keys().next().value;
    if (oldest) apiCache.delete(oldest);
  }
  apiCache.set(key, { ts: Date.now(), data });
}

// ---- Shared chapter extraction / source-quality helpers ----
// Used by /api/book-detail (auto-scan + source replacement) and
// /api/chapter-content (per-chapter cross-source fallback).

const CHAPTER_CONTENT_CANDIDATES = [
  'article.reading-container',
  '.reading-container',
  '#nr1',
  '.showtxt',
  '#content',
  '#chaptercontent',
  '#BookText',
  '#rtext',
  '.txtnav',
  '.readmain',
  '.chapter_content',
  '.read-content',
  '.readcontent',
  '.chapter-content',
  '[itemprop="articleBody"]',
  'article',
  '.word_read',
  '#htmlContent',
  '#booktxt',
  '#txtContent',
  '.read-text',
  'div[id*="content"]',
  '.content',
];

// Resolves relative image URLs to absolute ones first, so image-based
// chapters survive formatNovelText instead of becoming empty text.
function resolveChapterImages($ctx: cheerio.CheerioAPI, scope: cheerio.Cheerio<any>, baseUrl: string) {
  scope.find('img').each((_, img) => {
    const $img = $ctx(img);
    // Lazy-loaded chapter images usually carry the real URL in a
    // data-* attribute (often relative) with a placeholder in src;
    // some sources only provide srcset. Take the first usable URL.
    const srcsetFirst = ($img.attr('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0] || '';
    const rawSrc =
      $img.attr('data-original') ||
      $img.attr('data-src') ||
      $img.attr('data-lazy-src') ||
      $img.attr('src') ||
      srcsetFirst ||
      '';
    if (!rawSrc.trim() || rawSrc.startsWith('data:')) {
      $img.remove();
      return;
    }
    // Drop 1x1 tracking pixels and obvious ad / logo images.
    const w = $img.attr('width');
    const h = $img.attr('height');
    if ((w === '1' && h === '1') || /1x1|tracking|pixel\.gif/i.test(rawSrc)) {
      $img.remove();
      return;
    }
    try {
      $img.attr('src', new URL(rawSrc, baseUrl).toString());
      // formatNovelText prefers data-* over src, so a relative lazy
      // URL left behind would shadow the resolved absolute src and
      // produce a marker the reader cannot render as an image.
      // Drop the lazy attributes so only the resolved src remains.
      $img.removeAttr('data-original');
      $img.removeAttr('data-src');
      $img.removeAttr('data-lazy-src');
      $img.removeAttr('srcset');
    } catch {
      $img.remove();
    }
  });
}

function extractChapterContentText(htmlStr: string, baseUrl: string): string {
  const $ctx = cheerio.load(htmlStr);
  let rawHtml = '';
  for (const selector of CHAPTER_CONTENT_CANDIDATES) {
    const match = $ctx(selector);
    // Accept a container that is image-only as well: text length alone
    // would reject a chapter whose "text" is scanned-page images.
    if (match.length > 0 && (match.text().trim().length > 60 || match.find('img').length > 0)) {
      match.find('script, style, iframe, button, select, noscript, .read_btn, .ad, .advertisement, .ads, .chapter-nav, .page-nav').remove();
      resolveChapterImages($ctx, match, baseUrl);
      rawHtml = match.html() || '';
      break;
    }
  }

  if (!rawHtml || (rawHtml.length < 60 && !/\[IMAGE:/.test(rawHtml) && !$ctx('body').find('img').length)) {
    $ctx('script, style, a, table, button, select, noscript, .toplink, .bottem, .read_tip, h1, h2, h3, .header, .footer, .read_btn').remove();
    resolveChapterImages($ctx, $ctx('body'), baseUrl);
    // Use HTML (not .text()) so <img> markers survive the fallback too.
    let bodyHtml = $ctx('body').html() || '';
    bodyHtml = bodyHtml.replace(/选择背景颜色[^\n]*/g, '').replace(/选择字体大小[^\n]*/g, '');
    rawHtml = bodyHtml;
  }

  return formatNovelText(rawHtml);
}

// Meaningful (non-whitespace, non-image-marker) character count of an
// extracted chapter text. Empty/junk extractions (nav + copyright
// only) land around ~100; real chapters are thousands.
function meaningfulTextLen(t: string): number {
  return t.replace(/\[IMAGE:[^\]]+\]/g, '').replace(/\s+/g, '').length;
}

function isUsableChapterText(t: string): boolean {
  return meaningfulTextLen(t) >= 300 || /\[IMAGE:/.test(t);
}

function parseChapterNoGlobal(t: string): number {
  const n = extractChapterNumber(t);
  if (n < 999999) return n;
  // Baishuwu-style titles: 【书名】（99） or combined 【书名】（45-46）
  const m = t.match(/[（(]\s*(\d{1,5})(?:\s*[-~—]\s*\d{1,5})?\s*[）)]/);
  return m ? parseInt(m[1], 10) : 999999;
}

// Fetch one chapter page and report whether its body is usable text.
// Used to scan a source's quality before trusting its catalog.
async function probeChapterText(chapterUrl: string): Promise<boolean> {
  try {
    const { html, finalUrl } = await fetchWithTranslateFallback(chapterUrl, 7000);
    return isUsableChapterText(extractChapterContentText(html, finalUrl));
  } catch {
    return false;
  }
}

// Fetch a catalog (following 下一页 up to 8 pages) and return its
// chapter links. Cached 10 min per catalog URL.
async function fetchCatalogChapterLinks(
  catalogUrl: string,
  targetNum = 999999
): Promise<{ title: string; url: string; num: number }[]> {
  const catalogCacheKey = `fbcatalog:${catalogUrl}`;
  const cachedCatalog = cacheGet(catalogCacheKey, 10 * 60 * 1000);
  if (cachedCatalog) return cachedCatalog as { title: string; url: string; num: number }[];
  const chapters: { title: string; url: string; num: number }[] = [];
  const seenPages = new Set<string>();
  let pageUrl = catalogUrl;
  for (let p = 0; p < 12 && pageUrl && !seenPages.has(pageUrl); p++) {
    seenPages.add(pageUrl);
    const { html: catHtml, finalUrl: catFinalUrl } = await fetchWithTranslateFallback(pageUrl, 8000);
    const cat$ = cheerio.load(catHtml);
    const containers = cat$(
      '#list, .listmain, .centent, .book-list, #chapters, .catalog, .chapter-list, .chapter-list-box, .book_chapter, .volume, .chapterlist, dl, .layout-col1, .section-list, .grid, .mulu, ul.chapter, #chapterlist'
    );
    const scope = containers.length > 0 ? containers : cat$('body');
    scope.find('a').each((_, el) => {
      const href = cat$(el).attr('href');
      if (!href || href.startsWith('javascript') || href === '#') return;
      let fullUrl = '';
      try {
        fullUrl = href.startsWith('http') ? href : new URL(href, catFinalUrl).toString();
      } catch {
        return;
      }
      const chTitle = cat$(el).text().replace(/\s+/g, ' ').trim();
      if (!chTitle || !isLikelyChapterLink(fullUrl, catFinalUrl, chTitle, containers.length > 0)) return;
      // Navigation links some catalogs mix into the chapter list.
      if (/^(返回详情|返回目录|返回书页|回目录|回首页)$/.test(chTitle)) return;
      // Book-info pages (e.g. baishuwu /infos/123/) are recommendations
      // for other books, never chapters of this one.
      if (/\/(infos?|bookinfo)\/\d+\/?$/i.test(new URL(fullUrl).pathname)) return;
      chapters.push({ title: chTitle, url: fullUrl, num: parseChapterNoGlobal(chTitle) });
    });
    if (targetNum < 999999 && chapters.some((c) => c.num === targetNum)) break;
    let next = '';
    cat$('a').each((_, el) => {
      if (next) return;
      const t = cat$(el).text().trim();
      const href = cat$(el).attr('href') || '';
      if (/^(下一页|下页|下一頁)$/.test(t) && href && !href.startsWith('javascript')) {
        try {
          next = new URL(href, catFinalUrl).toString();
        } catch {}
      }
    });
    pageUrl = next;
  }
  if (chapters.length > 0) cacheSet(catalogCacheKey, chapters);
  return chapters;
}

// Lightweight health endpoint for Cloudflare deployment verification.
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'NovelCraft API' });
});
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Initialize Gemini if API key is present
let ai: GoogleGenAI | null = null;
if (process.env.GEMINI_API_KEY) {
  try {
    ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  } catch (err) {
    console.error('Failed to initialize Gemini AI:', err);
  }
}

// Desktop User-Agent rotation for consistent desktop HTML scraping
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
];

function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function isBotChallengeHtml(html: string): boolean {
  if (!html) return false;
  return (
    html.includes('Just a moment...') ||
    html.includes('cf-browser-verification') ||
    html.includes('__cf_chl_') ||
    html.includes('Enable JavaScript and cookies to continue')
  );
}

// Helper: Fetch URL with automatic charset detection, Referer, age-gate bypass, and HTTP fallback
async function fetchWithEncoding(
  rawUrl: string,
  timeoutMs = 12000,
  extraInit?: { method?: string; headers?: Record<string, string>; body?: string },
  allowHttpFallback = true
): Promise<{ html: string; finalUrl: string }> {
  const url = normalizeCrawlUrl(rawUrl) || rawUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let origin = '';
  try {
    origin = new URL(url).origin + '/';
  } catch {}

  const ua = getRandomUserAgent();

  try {
    const res = await fetch(url, {
      method: extraInit?.method || 'GET',
      body: extraInit?.body,
      headers: {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
        ...(origin ? { Referer: origin } : {}),
        ...(extraInit?.headers || {}),
      },
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      if (res.status === 403 || res.status === 503 || res.status === 520) {
        const errBody = await res.text().catch(() => '');
        if (isBotChallengeHtml(errBody)) {
          throw new Error(`目标站点开启了人机验证防火墙 (HTTP ${res.status})，无法直接抓取`);
        }
      }
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || '';
    const html = decodeHtmlBuffer(buffer, contentType);

    if (isBotChallengeHtml(html)) {
      throw new Error('目标站点返回了人机验证页面，暂不支持直接抓取');
    }

    // Automatic age-verification gate bypass (e.g. age_verify.php?return=...)
    if (
      (res.url.includes('age_verify') || (html.includes('年龄确认') && html.includes('action') && html.includes('yes'))) &&
      !extraInit?.headers?.Cookie
    ) {
      try {
        const verifyRes = await fetch(res.url, {
          method: 'POST',
          headers: {
            'User-Agent': ua,
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: res.url,
          },
          body: `return=${encodeURIComponent(url)}&action=yes`,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 8000)),
        });
        const setCookie = verifyRes.headers.get('set-cookie');
        if (setCookie) {
          const cookiePair = setCookie.split(';')[0];
          return await fetchWithEncoding(
            url,
            timeoutMs,
            {
              ...extraInit,
              headers: {
                ...(extraInit?.headers || {}),
                Cookie: cookiePair,
              },
            },
            false
          );
        }
      } catch {}
    }

    return { html, finalUrl: res.url };
  } catch (err: any) {
    clearTimeout(timer);
    // Fallback from https:// to http:// if TLS certificate failed
    if (allowHttpFallback && url.startsWith('https://')) {
      const causeMsg = `${err?.message || ''} ${err?.cause?.message || ''} ${err?.cause?.code || ''}`.toLowerCase();
      if (
        causeMsg.includes('certificate') ||
        causeMsg.includes('ssl') ||
        causeMsg.includes('tls') ||
        causeMsg.includes('fetch failed')
      ) {
        try {
          return await fetchWithEncoding(url.replace(/^https:\/\//i, 'http://'), timeoutMs, extraInit, false);
        } catch {}
      }
    }
    throw err;
  }
}

// Google Translate proxy URL for a page, keeping the text in Chinese
// (_x_tr_tl=zh-CN). Used ONLY as a fallback when the source site returns
// 520/403/503/429 to Cloudflare Workers: baishuwu.com blocks Worker egress
// IPs with HTTP 520 and baishuwu.org with HTTP 429, while Google fetches
// the same pages fine (verified: translate.goog returns the full catalog).
function toTranslateUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const dashedHost = u.hostname.replace(/\./g, '-');
    const path = u.pathname + (u.search || '');
    return `https://${dashedHost}.translate.goog${path}?_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN`;
  } catch {
    return null;
  }
}

function isBotBlockError(err: any): boolean {
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`.toLowerCase();
  return (
    /http 520/.test(msg) ||
    /http 403/.test(msg) ||
    /http 503/.test(msg) ||
    /http 429/.test(msg) ||
    /人机验证/.test(msg) ||
    /fetch failed/.test(msg)
  );
}

// Fetch with a translate-proxy fallback for bot-blocked source sites.
// Direct fetch first (fast, preserves original URLs); only on a 520/403/
// 503/429 bot block do we retry via translate.goog, whose HTML keeps the
// chapter links (rewritten to translate.goog) and the Chinese text.
async function fetchWithTranslateFallback(
  rawUrl: string,
  timeoutMs = 10000,
  extraInit?: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<{ html: string; finalUrl: string }> {
  try {
    return await fetchWithEncoding(rawUrl, timeoutMs, extraInit);
  } catch (err: any) {
    if (!isBotBlockError(err)) throw err;
    const proxyUrl = toTranslateUrl(rawUrl);
    if (!proxyUrl) throw err;
    console.log(`Direct fetch blocked (${err.message}), retrying via translate proxy for ${rawUrl}`);
    // The proxy itself may also be slow; give it the same timeout.
    return await fetchWithEncoding(proxyUrl, timeoutMs, extraInit, false);
  }
}

// Helper: Convert string to GBK URL encoding (e.g. %B6%B7%C2%DE%B4%F3%C2%BD)
function encodeToGbk(str: string): string {
  try {
    const gbkBuf = iconv.encode(str, 'gbk');
    return Array.from(gbkBuf)
      .map((b) => '%' + b.toString(16).toUpperCase())
      .join('');
  } catch {
    return encodeURIComponent(str);
  }
}

// Scrape live search results from ptwxz (飘天文学)
async function searchPtwxz(keyword: string): Promise<any[]> {
  try {
    const gbkQuery = encodeToGbk(keyword);
    const searchUrl = `https://www.ptwxz.com/modules/article/search.php?searchtype=articlename&searchkey=${gbkQuery}`;
    const { html, finalUrl } = await fetchWithEncoding(searchUrl, 4000);
    const $ = cheerio.load(html);
    const results: any[] = [];

    // Case 1: Exact single match redirects directly to bookinfo
    if (finalUrl.includes('/bookinfo/')) {
      const title = $('h1').first().text().trim() || $('title').text().split(',')[0].trim();
      let author = $('td:contains("作 者"), td:contains("作者")').first().text().replace(/.*作\s*者[：:]/g, '').split(/\s+/)[0].trim() || '网络作者';
      const intro = $('td:contains("内容简介")').next().text().trim() || $('#intro').text().trim() || `飘天文学收录小说《${title}》`;
      const catalogUrl = finalUrl.replace('/bookinfo/', '/html/').replace('.html', '/index.html');
      let cover = $('img[src*="/files/article/image/"]').attr('src') || '';
      if (cover && !cover.startsWith('http')) cover = new URL(cover, finalUrl).toString();

      if (title && !title.includes('搜索结果')) {
        results.push({
          id: 'ptwxz-exact-' + Math.random().toString(36).substring(2, 9),
          title,
          author,
          category: '网络小说',
          status: '完结/连载',
          wordCount: '',
          cover: cover || '',
          intro,
          latestChapter: '',
          sourceName: '飘天文学源',
          sourceUrl: catalogUrl,
        });
        return results;
      }
    }

    // Case 2: Multi-row search results table
    $('tr').each((i, el) => {
      if (i === 0) return;
      const tds = $(el).find('td');
      if (tds.length < 4) return;

      const titleA = tds.eq(0).find('a').first();
      const title = titleA.text().trim();
      const latestA = tds.eq(1).find('a').first();
      const latest = latestA.text().trim();
      let catalogUrl = latestA.attr('href') || titleA.attr('href') || '';
      const author = tds.eq(2).text().trim() || '网络作家';
      const wordCount = tds.eq(3).text().trim();
      const status = tds.eq(5).text().trim() || '连载';

      if (title && catalogUrl && !/查看全部章节|精华书评/.test(title)) {
        if (!catalogUrl.startsWith('http')) {
          catalogUrl = new URL(catalogUrl, finalUrl).toString();
        }
        if (catalogUrl.includes('/bookinfo/')) {
          catalogUrl = catalogUrl.replace('/bookinfo/', '/html/').replace('.html', '/index.html');
        }

        results.push({
          id: 'ptwxz-' + Math.random().toString(36).substring(2, 9),
          title,
          author,
          category: '网络小说',
          status: status.includes('完') ? '完结' : '连载中',
          wordCount: normalizeWordCount(wordCount),
          cover: '',
          intro: `飘天文学实时收录《${title}》，作者：${author}，最新章节：${latest}`,
          latestChapter: cleanLatestChapter(latest),
          sourceName: '飘天文学源',
          sourceUrl: catalogUrl,
        });
      }
    });

    return results;
  } catch (err: any) {
    console.log('Search ptwxz notice:', err.message);
    return [];
  }
}

// Scrape live search results from biquge.tv (笔趣阁)
async function searchBiquge(keyword: string): Promise<any[]> {
  try {
    const gbkQuery = encodeToGbk(keyword);
    const searchUrl = `https://www.biquge.tv/modules/article/search.php?searchkey=${gbkQuery}`;
    const { html, finalUrl } = await fetchWithEncoding(searchUrl, 4000);
    const $ = cheerio.load(html);
    const results: any[] = [];

    $('tr').each((i, el) => {
      if (i === 0) return;
      const tds = $(el).find('td');
      if (tds.length < 4) return;

      const titleA = tds.eq(0).find('a').first();
      const title = titleA.text().trim();
      let catalogUrl = titleA.attr('href') || '';
      const latest = tds.eq(1).find('a').first().text().trim();
      const author = tds.eq(2).text().trim() || '网络作者';
      const wordCount = tds.eq(3).text().trim();
      const status = tds.eq(5).text().trim() || '连载';

      if (title && catalogUrl) {
        if (!catalogUrl.startsWith('http')) {
          catalogUrl = new URL(catalogUrl, finalUrl).toString();
        }

        results.push({
          id: 'bqg-' + Math.random().toString(36).substring(2, 9),
          title,
          author,
          category: '网络小说',
          status: status.includes('完') ? '完结' : '连载中',
          wordCount: normalizeWordCount(wordCount),
          cover: '',
          intro: `笔趣阁实时爬取《${title}》，作者：${author}，最新更新至：${latest}`,
          latestChapter: cleanLatestChapter(latest),
          sourceName: '笔趣阁源',
          sourceUrl: catalogUrl,
        });
      }
    });

    return results;
  } catch (err: any) {
    console.log('Search biquge notice:', err.message);
    return [];
  }
}

// Pre-seeded high quality popular books with verified live full-text web sources
const TRENDING_BOOKS = [
  {
    id: 'ptwxz-0-706',
    title: '斗破苍穹',
    author: '天蚕土豆',
    category: '东方玄幻 / 热血升级',
    status: '完结',
    wordCount: '532万字',
    cover: '',
    intro: '这里是属于斗气的世界，没有花俏艳丽的魔法，有的，仅仅是繁衍到巅峰的斗气！“三十年河东，三十年河西，莫欺少年穷！”',
    latestChapter: '第一千六百二十四章 结束，也是一种开始（大结局）',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/0/706/index.html',
  },
  {
    id: 'ptwxz-0-760',
    title: '凡人修仙传',
    author: '忘语',
    category: '古典仙侠 / 凡人修真',
    status: '完结',
    wordCount: '770万字',
    cover: 'https://www.piaotia.com/files/article/image/5/5028/5028s.jpg',
    intro: '一个普通的山村穷小子，偶然之下跨入江湖小门派，成了一名记名弟子。虽然资质平庸，但他依靠自身努力和合理算计修炼成仙。',
    latestChapter: '新书《仙者》已发布',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/0/760/index.html',
  },
  {
    id: 'ptwxz-8-8717',
    title: '剑来',
    author: '烽火戏诸侯',
    category: '古典仙侠 / 江湖庙堂',
    status: '连载中',
    wordCount: '1100万字',
    cover: '',
    intro: '大千世界，无奇不有。我陈平安，唯有一剑，可搬山，倒海，降妖，镇魔，敕神，摘星，摧城，开天！',
    latestChapter: '第1180章 归去来兮',
    sourceName: '飘天文学镜像源',
    sourceUrl: 'https://www.piaotia.com/html/8/8717/index.html',
  },
  {
    id: 'ptwxz-3-3155',
    title: '雪中悍刀行',
    author: '烽火戏诸侯',
    category: '玄幻武侠 / 江湖史诗',
    status: '完结',
    wordCount: '460万字',
    cover: '',
    intro: '有个白狐儿脸，佩双刀绣冬春雷，要做天下第一。湖底有老魁沉锁。北凉世子徐凤年，千里游历执刀北行！',
    latestChapter: '最终章 小二上酒（大结局）',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/3/3155/index.html',
  },
  {
    id: 'ptwxz-1-1272',
    title: '遮天',
    author: '辰东',
    category: '古典仙侠 / 浩瀚洪荒',
    status: '完结',
    wordCount: '630万字',
    cover: '',
    intro: '冰冷与黑暗并存的宇宙深处，九具庞大的龙尸拉着一口青铜古棺，亘古长存。登天路，踏歌行，弹指遮天！',
    latestChapter: '第1822章 遮天后记',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/1/1272/index.html',
  },
  {
    id: 'ptwxz-9-9459',
    title: '诡秘之主',
    author: '爱潜水的乌贼',
    category: '西方奇幻 / 蒸汽朋克',
    status: '完结',
    wordCount: '446万字',
    cover: '',
    intro: '伴随着蒸汽与机械的狂潮，神秘与愚弄的暗涌，周明瑞在一间满地狼藉的单身公寓中醒来，开启了愚者的序列神座...',
    latestChapter: '番外 旅者',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/9/9459/index.html',
  },
  {
    id: 'ptwxz-0-319',
    title: '极品家丁',
    author: '禹岩',
    category: '历史架空 / 幽默传奇',
    status: '完结',
    wordCount: '320万字',
    cover: '',
    intro: '醒掌天下权，醉卧美人膝！年轻的销售经理林晚荣意外穿越到大华朝，阴差阳错成为了萧家大院里一名光荣的“家丁”...',
    latestChapter: '第602章 携美泛舟（大结局）',
    sourceName: '飘天文学全本源',
    sourceUrl: 'https://www.piaotia.com/html/0/319/index.html',
  },
];

// Direct Ethical & Urban Novel Search Sources
async function searchBaishuwu(keyword: string): Promise<any[]> {
  try {
    // 百书屋 search POST sometimes drops bare requests: establish a session
    // first (GET the search page) and replay its cookies on the POST.
    let cookie = '';
    try {
      const seed = await fetch('https://www.baishuwu.com/search.html', {
        headers: { 'User-Agent': getRandomUserAgent() },
        signal: AbortSignal.timeout(8000),
      });
      const rawCookies: string[] =
        typeof (seed.headers as any).getSetCookie === 'function'
          ? (seed.headers as any).getSetCookie()
          : [seed.headers.get('set-cookie') || ''];
      cookie = rawCookies
        .filter(Boolean)
        .map((c) => c.split(';')[0].trim())
        .join('; ');
    } catch {}
    const { html, finalUrl } = await fetchWithEncoding(
      'https://www.baishuwu.com/search.html',
      10000,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: `s=${encodeURIComponent(keyword)}`,
      }
    );
    const $ = cheerio.load(html);
    const byUrl = new Map<string, any>();

    $('.txt-list li').each((_, el) => {
      const $li = $(el);
      const titleA = $li.find('.s2 a').first();
      const href = titleA.attr('href') || '';
      const title = titleA.text().trim();
      if (!title || !href.includes('/info/')) return;

      const catalogUrl = href.startsWith('http') ? href : new URL(href, finalUrl).toString();
      const rawAuthor3 = $li.find('.s3').text().trim();
      const rawAuthor5 = $li.find('.s5').text().trim();
      const author =
        (rawAuthor3 && !rawAuthor3.includes('{?') ? rawAuthor3 : '') ||
        (rawAuthor5 && !/^\d{2}-\d{2}$/.test(rawAuthor5) ? rawAuthor5 : '') ||
        '网络作家';
      const latest = $li.find('.s4 a').text().trim();

      const existing = byUrl.get(catalogUrl);
      if (!existing || (latest && !existing.latestChapter)) {
        byUrl.set(catalogUrl, {
          id: 'bsw-' + Math.random().toString(36).substring(2, 9),
          title,
          author,
          category: '网络小说',
          status: '完结/连载',
          wordCount: '',
          cover: '',
          intro: `百书屋实时收录《${title}》，作者：${author}${latest ? `，最新章节：${latest}` : ''}`,
          latestChapter: cleanLatestChapter(latest),
          sourceName: '百书屋源',
          sourceUrl: catalogUrl,
        });
      }
    });

    return Array.from(byUrl.values()).slice(0, 10);
  } catch (err: any) {
    console.log('Search baishuwu notice:', err.message);
    return [];
  }
}

async function searchYunshuzhai(keyword: string): Promise<any[]> {
  try {
    const searchUrl = `https://yunshuzhai.com/search/result.html?searchkey=${encodeURIComponent(keyword)}`;
    const { html, finalUrl } = await fetchWithEncoding(searchUrl, 4000);
    const $ = cheerio.load(html);
    const results: any[] = [];

    $('tr').each((_, el) => {
      const tds = $(el).find('td');
      if (tds.length < 4) return;
      const category = tds.eq(0).text().trim() || '都市伦理';
      const titleA = tds.eq(1).find('a').first();
      const title = titleA.text().trim();
      const href = titleA.attr('href') || '';
      const latest = tds.eq(2).find('a').first().text().trim();
      const author = tds.eq(3).text().trim() || '网络作家';

      if (!title || !href.includes('/book/')) return;
      const baseBookUrl = href.startsWith('http') ? href : new URL(href, finalUrl).toString();
      const catalogUrl = baseBookUrl.replace(/\/$/, '') + '/list/';

      results.push({
        id: 'ysz-' + Math.random().toString(36).substring(2, 9),
        title,
        author,
        category,
        status: '全本/连载',
        wordCount: '',
        cover: '',
        intro: `云书斋实时收录《${title}》，作者：${author}${latest ? `，最新：${latest}` : ''}`,
        latestChapter: cleanLatestChapter(latest),
        sourceName: '云书斋源',
        sourceUrl: catalogUrl,
      });
    });

    return results.slice(0, 10);
  } catch (err: any) {
    console.log('Search yunshuzhai notice:', err.message);
    return [];
  }
}

async function searchDiyizhan(keyword: string): Promise<any[]> {
  try {
    const { html, finalUrl } = await fetchWithEncoding(
      'https://www.diyizhan.org/search/',
      4000,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `searchtype=articlename&searchkey=${encodeURIComponent(keyword)}`,
      }
    );
    const $ = cheerio.load(html);
    const results: any[] = [];
    const seen = new Set<string>();

    $('a[href*="/book/"]').each((_, el) => {
      if (results.length >= 10) return;
      const href = $(el).attr('href') || '';
      const match = href.match(/\/book\/(\d+)\.html$/);
      if (!match) return;
      const title = $(el).text().trim();
      if (!title || title.length < 2) return;
      const catalogUrl = new URL(`/index/${match[1]}/`, finalUrl).toString();
      if (seen.has(catalogUrl)) return;
      // The search page also lists sidebar "hot books" when there is no
      // match; drop anything whose title does not contain the keyword.
      const containerTextEarly = $(el).closest('li, tr, div').text().replace(/\s+/g, ' ').trim();
      const authorEarly = containerTextEarly.match(/作者[：:]\s*([^\s/]+)/)?.[1] || '网络作家';
      if (!isRelevantToQuery(title, authorEarly, keyword)) return;
      seen.add(catalogUrl);

      const containerText = $(el).closest('li, tr, div').text().replace(/\s+/g, ' ').trim();
      const authorMatch = containerText.match(/作者[：:]\s*([^\s/]+)/);

      results.push({
        id: 'dyz-' + match[1],
        title,
        author: authorMatch?.[1] || '网络作家',
        category: '网络小说',
        status: '连载/完结',
        wordCount: '',
        cover: '',
        intro: `第一站实时收录《${title}》完整目录与原版正文`,
        latestChapter: '',
        sourceName: '第一站书源',
        sourceUrl: catalogUrl,
      });
    });

    return results;
  } catch (err: any) {
    console.log('Search diyizhan notice:', err.message);
    return [];
  }
}

async function searchKyankanshu(keyword: string): Promise<any[]> {
  try {
    const searchUrl = `https://www.kyankanshu.com/search/?keyword=${encodeURIComponent(keyword)}`;
    const { html, finalUrl } = await fetchWithEncoding(searchUrl, 4000);
    const $ = cheerio.load(html);
    const results: any[] = [];
    const seen = new Set<string>();

    $('a[href*="/info/"]').each((_, el) => {
      if (results.length >= 10) return;
      const href = $(el).attr('href') || '';
      const match = href.match(/\/info\/(\d+)\/?$/);
      if (!match) return;
      const title = $(el).text().trim();
      if (!title || title.length < 2) return;
      const catalogUrl = new URL(`/info/${match[1]}_1/`, finalUrl).toString();
      if (seen.has(catalogUrl)) return;
      if (!isRelevantToQuery(title, '网络作家', keyword)) return;
      seen.add(catalogUrl);

      results.push({
        id: 'ky-' + match[1],
        title,
        author: '网络作家',
        category: '网络小说',
        status: '全本/连载',
        wordCount: '',
        cover: '',
        intro: `快眼看书实时收录《${title}》完整目录`,
        latestChapter: '',
        sourceName: '快眼书源',
        sourceUrl: catalogUrl,
      });
    });

    return results;
  } catch (err: any) {
    console.log('Search kyankanshu notice:', err.message);
    return [];
  }
}

// Universal Web Novel Search Crawler via Search Engine (For niche or long-tail novels)
async function searchWebNovels(keyword: string): Promise<any[]> {
  try {
    const cleanQ = keyword.replace(/[《》]/g, '').trim();
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQ + ' 小说 章节列表 目录')}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': getRandomUserAgent(),
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const $ = cheerio.load(html);
    const results: any[] = [];

    // Filter out paywall / Cloudflare-Turnstile / dead domains that fail direct crawling
    const BLOCKED_DOMAINS = /google\.com|duckduckgo\.com|qidian\.com|chuangshi\.qq\.com|faloo\.com|jjwxc\.net|zongheng\.com|8xsk\.com|haijiaobook\.com|baijie\.boats|xbiquge\.la/i;

    $('.result').each((_, el) => {
      if (results.length >= 8) return;
      const titleRaw = $(el).find('.result__title').text().trim();
      const snippet = $(el).find('.result__snippet').text().trim();
      const rawHref = $(el).find('.result__title a').attr('href') || '';

      let targetUrl = '';
      const match = rawHref.match(/uddg=([^&]+)/);
      if (match) {
        try {
          targetUrl = decodeURIComponent(match[1]);
        } catch {}
      }

      if (!targetUrl || BLOCKED_DOMAINS.test(targetUrl)) return;

      let cleanTitle = titleRaw.split(/最新章节|章节列表|目录|全文免费阅读|_|--/)[0].replace(/[《》]/g, '').trim();
      // Do not fall back to the query itself as the title: that fabricates
      // a "match" for nonsense queries from generic results like "小说章节".
      if (!cleanTitle) return;
      // The web result must actually be about the queried book: require the
      // keyword in the title, snippet, or URL, not just the words 章节/小说.
      const webAuthor = snippet.match(/作\s*者[：:]\s*([^\s,，。]+)/)?.[1] || '网络作家';
      if (!isRelevantToQuery(cleanTitle, webAuthor, cleanQ) && !titleRaw.toLowerCase().includes(cleanQ.toLowerCase()) && !snippet.toLowerCase().includes(cleanQ.toLowerCase())) return;

      if (
        /baishuwu|yunshuzhai|diyizhan|kyankanshu|kkddkk|kanxiaoshuo|axikin|yzwpo|lushuwu|biquge|piaotia|ptwxz|8tsw|69shu|youziks|yushuwu|shushuwu/i.test(targetUrl) ||
        /章节|目录|全本|小说/.test(titleRaw)
      ) {
        let domain = '网络原版源';
        try {
          domain = new URL(targetUrl).hostname.replace('www.', '');
        } catch {}

        results.push({
          id: 'web-' + Math.random().toString(36).substring(2, 9),
          title: cleanTitle,
          author: snippet.match(/作\s*者[：:]\s*([^\s,，。]+)/)?.[1] || '网络作家',
          category: '网络小说',
          status: snippet.includes('完结') || snippet.includes('全本') ? '完结' : '连载中',
          wordCount: '',
          cover: '',
          intro: snippet || `全网实时爬取《${cleanTitle}》章节列表与原版正文`,
          latestChapter: '',
          sourceName: `全网嗅探 (${domain})`,
          sourceUrl: targetUrl,
        });
      }
    });

    return results;
  } catch (err: any) {
    console.log('searchWebNovels notice:', err.message);
    return [];
  }
}

// Relevance guard: a scraped result is only a match if its title/author
// actually contains the query (or vice-versa for short titles).
// Without this, sources that render sidebar "hot books" on an empty
// search page (diyizhan, kyankanshu) or a generic web search
// (searchWebNovels) return 8-10 completely unrelated books for a
// nonsense query like "zxqv123456789".
function isRelevantToQuery(title: string, author: string, query: string): boolean {
  const q = (query || '').replace(/[《》]/g, '').trim().toLowerCase();
  if (!q) return true;
  const t = (title || '').replace(/[《》]/g, '').trim().toLowerCase();
  const a = (author || '').replace(/[《》]/g, '').trim().toLowerCase();
  if (!t || t.length < 1) return false;
  if (/^(小说章节|小说最原始完整章节|章节列表|目录|小说)$/.test(t)) return false;
  if (t.includes(q) || a.includes(q) || q.includes(t)) return true;
  return false;
}

// Normalize a scraped "word count" value. Source tables often return a
// raw "48073K" (thousand chars) that is implausible as a word count
// (>2000万字) or a source label misused as a count ("第一站源").
// Return '' so the UI hides the field instead of showing a wrong number.
function normalizeWordCount(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return '';
  if (/万字/.test(t)) return t;
  const kMatch = t.match(/^(\d+(?:\.\d+)?)K$/i);
  if (kMatch) {
    const n = parseFloat(kMatch[1]);
    if (n > 20000 || n <= 0) return '';
    return `${Math.round(n / 10)}万字`;
  }
  if (/^\d+$/.test(t)) {
    const n = parseInt(t, 10);
    if (n > 20000000 || n <= 0) return '';
    return `${Math.round(n / 10000)}万字`;
  }
  return '';
}

// Clean a scraped "latest chapter" string. Drops garbled prefixes like
// "《：斗帝之路》手游·角色传记" and placeholder copy; returns '' so the
// UI hides the line instead of showing junk.
function cleanLatestChapter(raw: string): string {
  const t = (raw || '').replace(/^《[：:]/, '').replace(/^[《:：\s]+/, '').trim();
  if (!t || t.length < 2) return '';
  if (/手游|角色传记|点击查看章节目录|查看最新章节/.test(t)) return '';
  return t;
}

// Result ranking helper: exact title match ranks #1, prefix match #2, shortest title #3
function rankResults(books: any[], query: string): any[] {
  const q = query.replace(/[《》]/g, '').trim().toLowerCase();
  if (!q) return books;

  return books.sort((a, b) => {
    const aTitle = (a.title || '').replace(/[《》]/g, '').trim().toLowerCase();
    const bTitle = (b.title || '').replace(/[《》]/g, '').trim().toLowerCase();

    const aExact = aTitle === q;
    const bExact = bTitle === q;
    if (aExact && !bExact) return -1;
    if (!aExact && bExact) return 1;

    const aStarts = aTitle.startsWith(q);
    const bStarts = bTitle.startsWith(q);
    if (aStarts && !bStarts) return -1;
    if (!aStarts && bStarts) return 1;

    return aTitle.length - bTitle.length;
  });
}

// -------------------------------------------------------------
// API Endpoints
// -------------------------------------------------------------

// 1. Get List of Available Book Sources
app.get('/api/sources', (req, res) => {
  res.json({
    sources: [
      { id: 'aggregate', name: '全网聚合检索', desc: '并发检索全网各大主流小说书源与伦理典藏源', enabled: true },
      { id: 'ethic', name: '伦理/百书屋', desc: '百书屋、云书斋、第一站、快眼等伦理与都市经典全本源', enabled: true },
      { id: 'ptwxz', name: '飘天文学镜像', desc: '经典连载网络小说镜像，海量玄幻修真全本', enabled: true },
      { id: 'bqg', name: '笔趣阁节点 01', desc: '新笔趣阁在线文学解析源', enabled: true },
      { id: 'custom', name: '自定义单链爬取', desc: '支持任意小说目录或章节链接直接解析', enabled: true },
    ],
    geminiEnabled: Boolean(ai),
  });
});

// 2. Search Novels Across Web
app.get('/api/search', async (req, res) => {
  const query = (req.query.q as string || '').trim();
  const source = (req.query.source as string || 'aggregate');

  if (!query) {
    // Source filter previously did nothing on the homepage: empty query
    // always returned all 11 trending books regardless of the selected
    // source. Filter the preset list by source so the buttons work.
    // Note: no trending book is from 笔趣阁, so bqg correctly returns
    // an empty list here (frontend shows the empty state) rather than
    // pretending to filter.
    if (source === 'ptwxz') {
      return res.json({ books: TRENDING_BOOKS.filter((b) => (b.sourceName || '').includes('飘天')), isPreset: true });
    }
    if (source === 'ethic') {
      return res.json({ books: TRENDING_BOOKS.filter((b) => (b.sourceName || '').includes('百书屋')), isPreset: true });
    }
    if (source === 'bqg') {
      return res.json({ books: TRENDING_BOOKS.filter((b) => (b.sourceName || '').includes('笔趣阁')), isPreset: true });
    }
    return res.json({ books: TRENDING_BOOKS, isPreset: true });
  }

  // Direct URL support: accept http(s):// or bare domain URLs (e.g. www.baishuwu.com/info/188122/)
  let normalizedDirectUrl = '';
  if (
    /^https?:\/\//i.test(query) ||
    /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(query)
  ) {
    try {
      normalizedDirectUrl = normalizeCrawlUrl(query);
    } catch {}
  }

  if (normalizedDirectUrl) {
    try {
      const { html, finalUrl } = await fetchWithEncoding(normalizedDirectUrl, 8000);
      const $ = cheerio.load(html);
      const pageTitle = $('h1').first().text().trim() || $('title').text().split(/_|-|最新章节|章节列表/)[0].trim() || '网络小说/文章';
      const pageAuthor = $('.author, .writer').first().text().replace(/作者[：:]/g, '').trim() || '网络源';

      return res.json({
        books: [
          {
            id: 'direct-' + Math.random().toString(36).substring(2, 9),
            title: pageTitle,
            author: pageAuthor,
            category: '网络网址直转',
            status: '在线解析',
            wordCount: '网页直连',
            cover: '',
            intro: `已探测解析网络链接：${finalUrl}，点击即可立即进入纯净阅读模式或提取完整全书。`,
            latestChapter: '点击进入阅读/解析目录',
            sourceName: '单链直转阅读',
            sourceUrl: finalUrl,
            isDirectUrl: true,
          },
        ],
        count: 1,
        isPreset: false,
      });
    } catch {
      return res.json({
        books: [
          {
            id: 'direct-' + Math.random().toString(36).substring(2, 9),
            title: '自定义网络小说链接',
            author: '网络源',
            category: '网络网址直转',
            status: '待解析',
            wordCount: '点击解析',
            cover: '',
            intro: `目标网址：${normalizedDirectUrl}，点击进入阅读或提取章节。`,
            latestChapter: '点击进入',
            sourceName: '单链直转',
            sourceUrl: normalizedDirectUrl,
            isDirectUrl: true,
          },
        ],
        count: 1,
        isPreset: false,
      });
    }
  }

  const cleanQ = query.replace(/(小说|全集|最新|无删减|完结|txt|TXT|全文|目录)/g, '').replace(/[《》]/g, '').trim() || query;

  const searchCacheKey = `search:${source}:${cleanQ.toLowerCase()}`;
  const cachedSearch = cacheGet(searchCacheKey, 5 * 60 * 1000);
  if (cachedSearch) return res.json(cachedSearch);

  // Local preset exact matches
  const localMatches = TRENDING_BOOKS.filter(
    b => b.title.toLowerCase().includes(cleanQ.toLowerCase()) || 
         cleanQ.toLowerCase().includes(b.title.toLowerCase()) ||
         b.author.toLowerCase().includes(cleanQ.toLowerCase())
  );

  let crawledResults: any[] = [];

  // Concurrently scrape direct sources + web search fallback
  try {
    let promises: Promise<any[]>[] = [];
    if (source === 'ptwxz') {
      promises = [searchPtwxz(cleanQ)];
    } else if (source === 'bqg') {
      promises = [searchBiquge(cleanQ)];
    } else if (source === 'ethic') {
      promises = [
        searchBaishuwu(cleanQ),
        searchYunshuzhai(cleanQ),
        searchDiyizhan(cleanQ),
        searchKyankanshu(cleanQ),
      ];
    } else {
      promises = [
        searchBaishuwu(cleanQ),
        searchYunshuzhai(cleanQ),
        searchDiyizhan(cleanQ),
        searchKyankanshu(cleanQ),
        searchPtwxz(cleanQ),
        searchBiquge(cleanQ),
      ];
    }

    const settled = await Promise.allSettled(promises);
    for (const s of settled) {
      if (s.status === 'fulfilled' && Array.isArray(s.value)) {
        crawledResults.push(...s.value);
      }
    }

    // Invoke universal web search if direct sources returned fewer than 3 results
    if (crawledResults.length === 0) {
      const webResults = await searchWebNovels(cleanQ);
      crawledResults.push(...webResults);
    }
  } catch (err: any) {
    console.log('Search aggregation notice:', err.message);
  }

  // Combine and deduplicate by sourceUrl (so same book from different working sources remains selectable!)
  // Backstop relevance filter: even if a source scraper returns sidebar
  // recommendations, only titles/authors matching the query reach the user.
  const combined = [...localMatches, ...crawledResults].filter((b) =>
    isRelevantToQuery(b.title, b.author, cleanQ)
  );
  const uniqueMap = new Map();
  combined.forEach(b => {
    const key = `${(b.sourceUrl || '').trim() || `${b.title.trim()}-${b.author.trim()}`}`;
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, b);
    }
  });

  const ranked = rankResults(Array.from(uniqueMap.values()), cleanQ);

  const searchResult = {
    books: ranked,
    count: ranked.length,
    isPreset: false,
  };
  cacheSet(searchCacheKey, searchResult);
  res.json(searchResult);
});

// Find a validated replacement catalog for the same book on another
// source. Used both when the original source's chapter bodies are
// empty/junk and when the original source cannot be fetched at all
// (e.g. yunshuzhai.com unreachable on 2026-12-07: detail requests
// aborted after 10s and the whole book page failed, even though the
// same book was readable elsewhere). Candidates must match the title
// (and author, when both sides name one), yield a real catalog, pass
// the coverage guard when the original catalog size is known, and
// serve usable chapter text.
async function findReplacementCatalog(opts: {
  title: string;
  author?: string;
  excludeUrl: string;
  originalDistinct?: number;
}): Promise<{
  candidate: any;
  chapters: { index: number; title: string; url: string }[];
} | null> {
  const normTitle = (s: string) => (s || '').replace(/[《》\s]/g, '').toLowerCase();
  // Strip site/edition suffixes, then require an EXACT title match.
  // A prefix match is not enough: 《凡人修仙传仙界篇》 (the sequel)
  // starts with 《凡人修仙传》 but is a different book (caught live
  // 2026-12-07 when the unreachable-source fallback picked it).
  const stripSuffix = (s: string) => {
    let t = normTitle(s).replace(/[（(][^（）()]*[）)]$/, '');
    for (let i = 0; i < 4; i++) {
      const next = t.replace(
        /(最新章节列表|最新章节|章节目录|完整版|全文阅读|免费阅读|无弹窗|全集|全文|完整|章节|小说|txt)$/,
        ''
      );
      if (next === t) break;
      t = next;
    }
    return t;
  };
  const normAuthor = (s?: string) =>
    (s || '').replace(/作者[：:]/g, '').replace(/[\s《》]/g, '').toLowerCase();
  const genericAuthor = (s: string) =>
    !s || ['网络作家', '未知', '佚名', '作者'].includes(s);
  const wantedAuthor = normAuthor(opts.author);

  const settled = await Promise.allSettled([
    searchBaishuwu(opts.title),
    searchYunshuzhai(opts.title),
    searchDiyizhan(opts.title),
    searchKyankanshu(opts.title),
    searchPtwxz(opts.title),
    searchBiquge(opts.title),
    searchWebNovels(opts.title),
  ]);
  const candidates: any[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && Array.isArray(s.value)) candidates.push(...s.value);
  }

  const computeUsable = (all: any[]) => {
    const seenSourceUrls = new Set<string>();
    return all
      .filter(
        (b) =>
          b && b.sourceUrl && stripSuffix(b.title) === stripSuffix(opts.title)
      )
      .filter((b) => !isSameSiteHost(b.sourceUrl, opts.excludeUrl))
      .filter((b) => {
        if (seenSourceUrls.has(b.sourceUrl)) return false;
        seenSourceUrls.add(b.sourceUrl);
        return true;
      })
      .map((b) => {
        const candAuthor = normAuthor(b.author);
        // 0 = author matches, 1 = candidate author unknown, 2 = mismatch.
        const authorScore = genericAuthor(wantedAuthor)
          ? 1
          : genericAuthor(candAuthor)
            ? 1
            : candAuthor === wantedAuthor ||
                candAuthor.includes(wantedAuthor) ||
                wantedAuthor.includes(candAuthor)
              ? 0
              : 2;
        return { b, authorScore };
      })
      // When the author is known, never substitute a same-title book by
      // a different author.
      .filter(({ authorScore }) => genericAuthor(wantedAuthor) || authorScore < 2)
      .sort((x, y) => x.authorScore - y.authorScore)
      .map(({ b }) => b)
      .slice(0, 6);
  };

  let usable = computeUsable(candidates);
  if (usable.length === 0) {
    // Search sources rate-limit bursts (DuckDuckGo / baishuwu seen
    // flaky under rapid calls); one delayed retry of the broadest
    // sources before giving up.
    await new Promise((r) => setTimeout(r, 1500));
    const retrySettled = await Promise.allSettled([
      searchWebNovels(opts.title),
      searchBaishuwu(opts.title),
      searchDiyizhan(opts.title),
    ]);
    for (const s of retrySettled) {
      if (s.status === 'fulfilled' && Array.isArray(s.value)) candidates.push(...s.value);
    }
    usable = computeUsable(candidates);
  }

  for (const cand of usable) {
    try {
      const links = await fetchCatalogChapterLinks(cand.sourceUrl);
      if (links.length < 3) continue;
      const sorted = links
        .map((c, i) => ({ ...c, order: i }))
        .sort((a, b) => (a.num !== b.num ? a.num - b.num : a.order - b.order));
      const seen = new Set<string>();
      const deduped = sorted.filter((c) => {
        const key = `${c.num}||${c.title.replace(/\s+/g, '')}||${c.url}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // Drop promo/recommendation entries mixed into the catalog
      // (unnumbered, marketing-flavored titles) when the catalog is
      // mostly properly numbered chapters.
      const numberedRatio =
        deduped.filter((c) => c.num < 999999).length / Math.max(1, deduped.length);
      const cleaned =
        numberedRatio >= 0.7
          ? deduped.filter(
              (c) =>
                c.num < 999999 ||
                !/免费阅读|语音听书|最新章节|全文阅读|更新|通知|公告|投票|感言|求月票|请假|新书|外传|放出|上传|延迟/.test(
                  c.title
                )
            )
          : deduped;
      if (cleaned.length < 3) continue;
      // Coverage guard: a replacement catalog that only covers part
      // of the book is worse than keeping the original catalog +
      // per-chapter fallback. Only applies when the original
      // catalog was readable enough to count.
      const originalDistinct = opts.originalDistinct || 0;
      const candidateDistinct = new Set(
        cleaned.map((c) => c.num).filter((n) => n < 999999)
      ).size;
      if (originalDistinct >= 10 && candidateDistinct < originalDistinct * 0.7) {
        continue;
      }
      const probes = await Promise.all([
        probeChapterText(cleaned[0].url),
        probeChapterText(cleaned[cleaned.length - 1].url),
      ]);
      if (!probes.some(Boolean)) continue;
      // Remember the validated source so per-chapter fallback goes
      // straight to it for this book.
      cacheSet(`fbsource:${normTitle(opts.title)}`, {
        title: cand.title,
        sourceName: cand.sourceName,
        sourceUrl: cand.sourceUrl,
      });
      return {
        candidate: cand,
        chapters: cleaned.map((c, index) => ({
          index: index + 1,
          title: c.title,
          url: c.url,
        })),
      };
    } catch {}
  }
  return null;
}

// 3. Get Book Catalog & Chapters (By URL or ID) with Full Pagination & Numerical Ordering
app.get('/api/book-detail', async (req, res) => {
  const { url, id, title: queryTitle, author: queryAuthor } = req.query as {
    url?: string;
    id?: string;
    title?: string;
    author?: string;
  };

  let targetUrl = url;
  // Title/author the caller already knows (from search results). They
  // let us find the same book on another source when this source is
  // unreachable; a bare URL alone does not identify the book.
  let knownTitle = (queryTitle || '').trim();
  let knownAuthor = (queryAuthor || '').trim();

  // If no URL provided but ID is given, find corresponding sourceUrl in TRENDING_BOOKS
  if (!targetUrl && id) {
    const preset = TRENDING_BOOKS.find(b => b.id === id);
    if (preset && preset.sourceUrl) {
      targetUrl = preset.sourceUrl;
      if (!knownTitle) knownTitle = preset.title || '';
      if (!knownAuthor) knownAuthor = preset.author || '';
    }
  }

  if (!targetUrl) {
    return res.status(400).json({ error: '请提供小说目录链接或有效书籍ID' });
  }

  const detailCacheKey = `detail:${targetUrl}`;
  const cachedDetail = cacheGet(detailCacheKey, 10 * 60 * 1000);
  if (cachedDetail) return res.json(cachedDetail);

  try {
    targetUrl = normalizeCrawlUrl(targetUrl);

    // Normalization for ptwxz
    if (targetUrl.includes('/bookinfo/')) {
      targetUrl = targetUrl.replace('/bookinfo/', '/html/').replace('.html', '/index.html');
    }

    let initialRes: { html: string; finalUrl: string };
    try {
      initialRes = await fetchWithTranslateFallback(targetUrl, 10000);
    } catch (fetchErr: any) {
      // The source itself is unreachable (down, timing out, or hard
      // blocking). If the caller told us which book this is, replace
      // the whole catalog from another validated source instead of
      // failing the book page outright.
      if (!knownTitle) throw fetchErr;
      const replacement = await findReplacementCatalog({
        title: knownTitle,
        author: knownAuthor,
        excludeUrl: targetUrl,
      });
      if (!replacement) throw fetchErr;
      let replacedFromHost = '';
      try {
        replacedFromHost = new URL(targetUrl).hostname.replace(/^(www|m)\./, '');
      } catch {
        replacedFromHost = targetUrl;
      }
      const fallbackResult = {
        book: {
          title: knownTitle,
          author: replacement.candidate.author || knownAuthor || '网络作家',
          intro:
            replacement.candidate.intro ||
            `实时抓取收录《${knownTitle}》全本正文目录`,
          cover: replacement.candidate.cover || '',
          sourceUrl: replacement.candidate.sourceUrl,
          chapters: replacement.chapters,
          totalChapters: replacement.chapters.length,
          replacedFrom: replacedFromHost,
        },
      };
      cacheSet(detailCacheKey, fallbackResult);
      return res.json(fallbackResult);
    }
    const originalFinalUrl = initialRes.finalUrl;
    let { html, finalUrl } = initialRes;
    let $ = cheerio.load(html);

    // Check if current page is a book-info / single-chapter page with an explicit TOC / all-chapters link
    let catalogUpgradeUrl = '';
    $('a').each((_, el) => {
      if (catalogUpgradeUrl) return;
      const txt = $(el).text().trim();
      const href = $(el).attr('href') || '';
      if (isCatalogUpgradeLink(txt, href, finalUrl)) {
        try {
          catalogUpgradeUrl = new URL(href, finalUrl).toString();
        } catch {}
      }
    });

    if (catalogUpgradeUrl && catalogUpgradeUrl !== finalUrl) {
      try {
        const catRes = await fetchWithTranslateFallback(catalogUpgradeUrl, 10000);
        if (catRes.html && catRes.html.length > 500) {
          html = catRes.html;
          finalUrl = catRes.finalUrl;
          $ = cheerio.load(html);
        }
      } catch {}
    }

    // Extract book title
    const title = $('h1').first().text().replace(/百书屋|看小说网/g, '').replace(/作者[：:].*/g, '').replace(/[《》]/g, '').replace(/最新章节.*$/, '').replace(/全文阅读.*$/, '').replace(/章节目录\s*$/, '').replace(/\s+\/\s*[A-Za-z0-9_.\- ]+$/, '').replace(/\s+/g, ' ').trim() ||
                  $('.book-name, .info h1, .title, meta[property="og:novel:book_name"]').attr('content') ||
                  $('title').text().split(/最新章节|章节列表|章节目录|无弹窗|,|_|-/)[0].replace(/[《》]/g, '').trim() ||
                  '精选作品';

    // Extract author
    const author = $('.author, .author a, .writer, meta[property="og:novel:author"]').first().text().replace(/作者[：:]/g, '').trim() ||
                   $('p:contains("作 者"), p:contains("作者"), td:contains("作 者")').first().text().replace(/.*作\s*者[：:]/g, '').split(/\s+/)[0].trim() ||
                   '网络作家';

    // Extract intro
    const intro = $('#intro, .intro, .book-intro, meta[property="og:description"]').first().text().trim() ||
                  $('td:contains("内容简介")').next().text().trim() ||
                  `实时抓取收录《${title}》全本正文目录`;

    // Extract cover
    let cover = $('#fmimg img, .cover img, meta[property="og:image"], img[src*="/files/article/image/"]').first().attr('src') || '';
    if (cover && !cover.startsWith('http')) {
      cover = new URL(cover, finalUrl).toString();
    }

    // -------------------------------------------------------------
    // Full Catalog Discovery Across Pagination Pages
    // -------------------------------------------------------------
    const catalogPageUrls = new Set<string>();
    catalogPageUrls.add(finalUrl);

    // Follow pagination links (下一页, 更多目录, select options, .pages)
    $('a').each((_, el) => {
      const txt = $(el).text().trim();
      const href = $(el).attr('href');
      if (!href || href.startsWith('javascript') || href === '#') return;
      if (/^(查看更多章节|下一页|下页|更多目录|全部目录|完整目录|第\s*\d+\s*页)$/i.test(txt)) {
        try {
          const resolved = new URL(href, finalUrl).toString();
          if (isSameSiteHost(resolved, finalUrl)) catalogPageUrls.add(resolved);
        } catch {}
      }
    });

    $('select option').each((_, opt) => {
      const val = $(opt).attr('value');
      const txt = $(opt).text().trim();
      if (val && !val.startsWith('javascript') && (val.includes('/info/') || val.includes('/book/') || val.includes('/html/') || /\d+/.test(val) || /第\s*\d+\s*页/.test(txt))) {
        try {
          const resolved = new URL(val, finalUrl).toString();
          if (isSameSiteHost(resolved, finalUrl)) catalogPageUrls.add(resolved);
        } catch {}
      }
    });

    $('.pages a, .page a, .pagination a, #pagelist a, .listpage a, .page-box a').each((_, el) => {
      const href = $(el).attr('href');
      if (href && !href.startsWith('javascript') && href !== '#') {
        try {
          const resolved = new URL(href, finalUrl).toString();
          if (isSameSiteHost(resolved, finalUrl)) catalogPageUrls.add(resolved);
        } catch {}
      }
    });

    // Baishuwu catalog pagination: the site splits catalogs into
    // /info/<id>/, /1/, /2/ ... pages. Do not trust the page markup
    // alone: Google Translate strips or rewrites the pagination <select>
    // and resolves relative page links WITHOUT the _x_tr_* query params,
    // and translate.goog without those params answers HTTP 400 with zero
    // chapters (verified 2026-11-25: same page 400 without params, 200
    // with). So always make sure pages 1-6 are present, in the same form
    // (direct or translate-proxy) as the page we came from.
    const bswDirect = finalUrl.match(/baishuwu\.(com|org)\/info\/(\d+)/) || targetUrl.match(/baishuwu\.(com|org)\/info\/(\d+)/);
    const bswViaTr = finalUrl.match(/www-baishuwu-(com|org)\.translate\.goog\/info\/(\d+)/);
    const trQuery = (() => {
      try {
        const f = new URL(finalUrl);
        return f.search || '?_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN';
      } catch {
        return '?_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN';
      }
    })();
    if (bswViaTr) {
      const trHost = `www-baishuwu-${bswViaTr[1]}.translate.goog`;
      catalogPageUrls.add(`https://${trHost}/info/${bswViaTr[2]}/${trQuery}`);
      for (let p = 1; p <= 6; p++) {
        catalogPageUrls.add(`https://${trHost}/info/${bswViaTr[2]}/${p}/${trQuery}`);
      }
    } else if (bswDirect) {
      const bswHost = bswDirect[1] === 'org' ? 'www.baishuwu.org' : 'www.baishuwu.com';
      const bswId = bswDirect[2];
      catalogPageUrls.add(`https://${bswHost}/info/${bswId}/`);
      for (let p = 1; p <= 6; p++) {
        catalogPageUrls.add(`https://${bswHost}/info/${bswId}/${p}/`);
      }
    }

    // Re-attach the translate query params to any translate.goog catalog
    // URL that lost them during link resolution (see above): without them
    // the proxy returns HTTP 400 and that page contributes zero chapters.
    for (const u of Array.from(catalogPageUrls)) {
      try {
        const parsed = new URL(u);
        if (parsed.hostname.endsWith('.translate.goog') && !parsed.searchParams.has('_x_tr_sl')) {
          parsed.search = trQuery.startsWith('?') ? trQuery.slice(1) : trQuery;
          catalogPageUrls.delete(u);
          catalogPageUrls.add(parsed.toString());
        }
      } catch {}
    }

    // Fetch up to 10 catalog pages concurrently (respects Cloudflare Workers subrequest budget)
    const pagesToFetch = Array.from(catalogPageUrls).slice(0, 10);
    const catalogHtmlList: { html: string; pageUrl: string }[] = [{ html, pageUrl: finalUrl }];

    if (pagesToFetch.length > 1) {
      const otherPages = pagesToFetch.filter(p => p !== finalUrl);
      const settledPages = await Promise.allSettled(
        otherPages.map(pageUrl => fetchWithTranslateFallback(pageUrl, 8000))
      );
      const failedUrls: string[] = [];
      settledPages.forEach((res, i) => {
        if (res.status === 'fulfilled' && res.value.html) {
          catalogHtmlList.push({ html: res.value.html, pageUrl: res.value.finalUrl });
        } else {
          failedUrls.push(otherPages[i]);
        }
      });
      // Retry failed catalog pages once: translate-proxy fetches are flaky
      // and a dropped page silently truncates the catalog (seen live:
      // 母上攻略 returned 227/489 chapters, 金鳞 126-228 instead of 279).
      if (failedUrls.length > 0) {
        const retrySettled = await Promise.allSettled(
          failedUrls.map(pageUrl => fetchWithTranslateFallback(pageUrl, 8000))
        );
        retrySettled.forEach((res) => {
          if (res.status === 'fulfilled' && res.value.html) {
            catalogHtmlList.push({ html: res.value.html, pageUrl: res.value.finalUrl });
          }
        });
      }
    }

    // -------------------------------------------------------------
    // Extract & Merge Chapters From All Catalog Pages
    // -------------------------------------------------------------
    interface ChapterRawItem {
      title: string;
      url: string;
      chapterNumber: number;
      pageOrder: number;
    }

    const uniqueChapterMap = new Map<string, ChapterRawItem>();
    let orderCounter = 0;

    for (const { html: pageHtml, pageUrl } of catalogHtmlList) {
      const page$ = cheerio.load(pageHtml);
      const catalogContainers = page$(
        '#list, .listmain, .centent, .book-list, #chapters, .catalog, .chapter-list, .chapter-list-box, .book_chapter, .volume, .chapterlist, dl, .layout-col1, .section-list, .grid, .mulu, ul.chapter, #chapterlist'
      );
      const inContainer = catalogContainers.length > 0;
      const targetScope = inContainer ? catalogContainers : page$('body');

      targetScope.find('a').each((_, el) => {
        const $a = page$(el);
        const chHref = $a.attr('href');
        if (!chHref || chHref.startsWith('javascript') || chHref === '#') return;

        let fullUrl = '';
        try {
          fullUrl = chHref.startsWith('http') ? chHref : new URL(chHref, pageUrl).toString();
        } catch {
          return;
        }

        if (catalogPageUrls.has(fullUrl)) return;

        let chTitle = $a.text().replace(/\s+/g, ' ').trim() || ($a.attr('title') || '').trim();
        // Strip a trailing update date some sites append to the chapter
        // title, e.g. 第一站 "第一章 07-20 13:32" -> "第一章".
        chTitle = chTitle.replace(/\s+\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}\s*$/, '').trim();
        // Handle sites like yunshuzhai where chapter <a> text is empty or
        // a bare placeholder with no real title: "（）", "（1）", or "第章"
        // (the site fills the number with JS, so static HTML has none).
        if (
          !chTitle ||
          chTitle === '（）' ||
          chTitle === '()' ||
          /^（\d+）$/.test(chTitle) ||
          /^\(\d+\)$/.test(chTitle) ||
          /^第[章节回集部篇卷]$/.test(chTitle)
        ) {
          if (inContainer && /\/\d+(?:\.html)?$/i.test(fullUrl)) {
            const numMatch = fullUrl.match(/\/(\d+)(?:\.html)?$/i);
            chTitle = numMatch ? `第${numMatch[1]}章` : `第${orderCounter + 1}章`;
          } else {
            return;
          }
        }

        if (!isLikelyChapterLink(fullUrl, pageUrl, chTitle, inContainer)) return;

        // Drop catalog sort toggles some sites mix into the chapter list
        // (e.g. 百书屋 "当前正序" / "当前倒序" links back to the same list).
        if (/^当前(正序|倒序)$/.test(chTitle)) return;

        // Drop obvious non-chapter junk the source site mixes into the
        // catalog (ads, vote-begging, notices, "my new book" plugs).
        // Only applies when the title is not a real numbered chapter.
        const junkTitle = chTitle.replace(/\s+/g, '');
        if (
          !/^第/.test(chTitle) &&
          /^(广告|网站公告|本站公告|求月票|求保底月票|通知|更新通知|本月更新|第一！|月底之事.*|码字间隙.*|.*vip订阅群|.*感言|结束语.*|我的新书.*|.*新书.*已上传|.*新书.*上传|求月票.*|第七段|第九段|第一轮.*|第二轮|第一重.*|第二层|第三|第三层)$/.test(junkTitle)
        ) {
          return;
        }
        if (/^第\s*[零〇一二两三四五六七八九十百千万\d]+\s*[章回节集部篇卷]\s*广告$/.test(chTitle)) return;

        if (!uniqueChapterMap.has(fullUrl)) {
          const chNum = extractChapterNumber(chTitle);
          uniqueChapterMap.set(fullUrl, {
            title: chTitle,
            url: fullUrl,
            chapterNumber: chNum,
            pageOrder: orderCounter++,
          });
        }
      });
    }

    // Convert map to list
    const rawChapters = Array.from(uniqueChapterMap.values());

    // Sort chapters numerically if chapter numbers are present
    const hasValidNumbers = rawChapters.filter(c => c.chapterNumber < 999999).length > Math.min(rawChapters.length * 0.4, 5);

    if (hasValidNumbers) {
      rawChapters.sort((a, b) => {
        if (a.chapterNumber !== b.chapterNumber) {
          return a.chapterNumber - b.chapterNumber;
        }
        return a.pageOrder - b.pageOrder;
      });
    } else {
      rawChapters.sort((a, b) => a.pageOrder - b.pageOrder);
    }

    // Drop exact duplicates (same number + same normalized title) that
    // come from overlapping catalog pagination pages. Do NOT dedup by
    // number alone: 上/中/下 splits and per-volume restarts share a
    // number but are different content (verified: 雪中 "第一章 小二上酒"
    // vs "第一章 新的江湖" are different chapters).
    const seenChapterKeys = new Set<string>();
    const dedupedChapters = rawChapters.filter((c) => {
      const key = `${c.chapterNumber}||${c.title.replace(/\s+/g, '')}`;
      if (seenChapterKeys.has(key)) return false;
      seenChapterKeys.add(key);
      return true;
    });

    // Re-index sequentially from 1 to N
    let chapters = dedupedChapters.map((c, index) => ({
      index: index + 1,
      title: c.title,
      url: c.url,
    }));

    // Single-article / single-chapter fallback: keep user's original pasted URL
    if (chapters.length === 0 && html.length > 300) {
      chapters.push({
        index: 1,
        title: title || '第一章 正文',
        url: originalFinalUrl,
      });
    }

    // Auto-scan + source replacement: sample this source's chapters
    // (first + last, middle as tiebreak). If most sampled bodies are
    // empty/junk, the source is unsuitable for this book — search the
    // web and other sources for the same book, validate a candidate
    // source the same way, and replace the whole catalog with the
    // validated source's catalog. Per-chapter fallback in
    // /api/chapter-content remains as the second layer.
    let responseSourceUrl = finalUrl;
    let replacedFrom = '';
    if (chapters.length >= 3) {
      try {
        const firstOk = probeChapterText(chapters[0].url);
        const lastOk = probeChapterText(chapters[chapters.length - 1].url);
        const [fOk, lOk] = await Promise.all([firstOk, lastOk]);
        let failCount = (fOk ? 0 : 1) + (lOk ? 0 : 1);
        if (failCount === 1) {
          const midOk = await probeChapterText(chapters[Math.floor(chapters.length / 2)].url);
          if (!midOk) failCount++;
        }
        if (failCount >= 2) {
          const originalDistinct = new Set(
            dedupedChapters.map((c) => c.chapterNumber).filter((n) => n < 999999)
          ).size;
          const replacement = await findReplacementCatalog({
            title,
            author: knownAuthor || author,
            excludeUrl: finalUrl,
            originalDistinct,
          });
          if (replacement) {
            chapters = replacement.chapters;
            try {
              replacedFrom = new URL(finalUrl).hostname.replace(/^(www|m)\./, '');
            } catch {
              replacedFrom = finalUrl;
            }
            responseSourceUrl = replacement.candidate.sourceUrl;
          }
        }
      } catch {}
    }

    const detailResult = {
      book: {
        title,
        author,
        intro,
        cover: cover || '',
        sourceUrl: responseSourceUrl,
        chapters,
        totalChapters: chapters.length,
        ...(replacedFrom ? { replacedFrom } : {}),
      }
    };
    cacheSet(detailCacheKey, detailResult);
    res.json(detailResult);
  } catch (err: any) {
    console.error('Crawl book detail error:', err);
    res.status(500).json({ error: `抓取小说目录失败: ${err.message || '网络连接超时或目标反爬拦截'}` });
  }
});

// 4. Get Chapter Content (With Recursive Subpage Concatenation & Guaranteed Full-Text)
app.get('/api/chapter-content', async (req, res) => {
  const { url, bookId, chapterIndex, chapterTitle, bookTitle } = req.query as {
    url?: string;
    bookId?: string;
    chapterIndex?: string;
    chapterTitle?: string;
    bookTitle?: string;
  };

  let targetUrl = url;

  // If no URL but bookId is provided, look up sourceUrl from TRENDING_BOOKS
  if (!targetUrl && bookId) {
    const preset = TRENDING_BOOKS.find(b => b.id === bookId);
    if (preset && preset.sourceUrl) {
      try {
        const { html, finalUrl } = await fetchWithTranslateFallback(preset.sourceUrl, 6000);
        const $ = cheerio.load(html);
        const links: string[] = [];
        const catalogContainers = $('#list, .listmain, .centent, dl, .layout-col1');
        const targetScope = catalogContainers.length > 0 ? catalogContainers : $('body');
        targetScope.find('a').each((_, el) => {
          const href = $(el).attr('href');
          const txt = $(el).text().trim();
          if (href && !href.startsWith('javascript') && !/首页|书架|登录|当前正序|当前倒序/.test(txt)) {
            links.push(href.startsWith('http') ? href : new URL(href, finalUrl).toString());
          }
        });
        const cIdx = Math.max(1, Number(chapterIndex) || 1);
        if (links[cIdx - 1]) {
          targetUrl = links[cIdx - 1];
        }
      } catch {}
    }
  }

  if (!targetUrl) {
    return res.status(400).json({ error: '请提供章节URL链接' });
  }

  const chapterCacheKey = `chapter:${targetUrl}`;
  const cachedChapter = cacheGet(chapterCacheKey, 30 * 60 * 1000);
  if (cachedChapter) return res.json(cachedChapter);

  try {
    const initialRes = await fetchWithTranslateFallback(targetUrl, 10000);
    let currentUrl = initialRes.finalUrl;
    let currentHtml = initialRes.html;
    let current$ = cheerio.load(currentHtml);

    // Chapter Title
    let title = '';
    const h3 = current$('h3').first().text().replace(/（第\d+页）|\(\d+\/\d+\)/g, '').trim();
    const h1 = current$('h1').first().text().replace(/（第\d+页）|\(\d+\/\d+\)/g, '').trim();
    if (h3 && !/百书屋|笔趣阁|飘天文学/.test(h3)) {
      title = h3;
    } else if (h1 && !/百书屋|笔趣阁|飘天文学/.test(h1)) {
      title = h1;
    } else if (chapterTitle) {
      title = chapterTitle;
    } else {
      title = current$('title').text().split(/第\d+页|最新章节|章节列表|_|-/)[0].trim() || '章节正文';
    }
    // Strip empty trailing parentheses left by the source site, e.g.
    // "第一章 陨落的天才()" -> "第一章 陨落的天才".
    title = title.replace(/\s*\(\s*\)\s*$/, '').replace(/\s*（\s*）\s*$/, '').trim();

    let fullChapterText = extractChapterContentText(currentHtml, currentUrl);
    let subpageCount = 1;
    const visitedUrls = new Set<string>();
    visitedUrls.add(currentUrl);

    // Detect base ID of chapter URL, e.g. 40915659 in /read/188122/40915659.html or 40915659_1.html
    const baseMatch = currentUrl.match(/\/(\d+)(?:_\d+)?\.html/);
    const chapterBaseId = baseMatch ? baseMatch[1] : '';

    // Loop through subpages to stitch complete chapter (up to 15 subpages)
    while (subpageCount < 15) {
      let nextSubpageUrl = '';
      const stripHostPrefix = (h: string) => h.replace(/^(www|m)\./, '');
      let currentHost = '';
      try { currentHost = stripHostPrefix(new URL(currentUrl).hostname); } catch {}

      // Primary check: look for href with ${chapterBaseId}_\d+\.html
      current$('a').each((_, el) => {
        if (nextSubpageUrl) return;
        const text = current$(el).text().trim();
        const href = current$(el).attr('href');
        if (!href || href.startsWith('javascript') || href === '#') return;
        if (href.includes('login') || href.includes('register') || href.includes('mybook')) return;
        // Script-switcher links (繁體站/简体站) are never subpages: some
        // sources place them next to pagination with URLs that also match
        // the subpage pattern, and following one appends the traditional
        // twin of the same chapter (verified 2026-11-25 on 第一站).
        if (/繁體|繁体|簡體|简体/.test(text)) return;

        try {
          const resolved = new URL(href, currentUrl);
          const resolvedUrl = resolved.toString();
          if (visitedUrls.has(resolvedUrl)) return;
          // Subpages live on the same site; a cross-host match is the
          // other script edition (e.g. diyizhan.org vs diyizhan.net).
          if (currentHost && stripHostPrefix(resolved.hostname) !== currentHost) return;

          // Condition 1: Pathname matches ${chapterBaseId}_\d+\.html
          if (chapterBaseId && resolved.pathname.includes(chapterBaseId + '_') && resolved.pathname.endsWith('.html')) {
            nextSubpageUrl = resolvedUrl;
            return;
          }

          // Condition 2: Text is "下一页" or "下页"
          if (/下一页|下页/.test(text)) {
            if (chapterBaseId && resolved.pathname.includes(chapterBaseId)) {
              nextSubpageUrl = resolvedUrl;
              return;
            } else if (!chapterBaseId && !/index|info|catalog|list/i.test(resolved.pathname)) {
              nextSubpageUrl = resolvedUrl;
              return;
            }
          }
        } catch {}
      });

      // Secondary regex check on raw HTML if selector missed it
      if (!nextSubpageUrl && chapterBaseId) {
        const subpageRegex = new RegExp(`href=["']([^"']*${chapterBaseId}_\\d+\\.html)["']`, 'i');
        const rawMatch = currentHtml.match(subpageRegex);
        if (rawMatch && rawMatch[1]) {
          try {
            const rawUrl = new URL(rawMatch[1], currentUrl);
            const rawResolved = rawUrl.toString();
            // Same cross-host guard as above: the raw match can also hit
            // the traditional-edition switcher link.
            if (!visitedUrls.has(rawResolved) && (!currentHost || stripHostPrefix(rawUrl.hostname) === currentHost)) {
              nextSubpageUrl = rawResolved;
            }
          } catch {}
        }
      }

      if (!nextSubpageUrl || visitedUrls.has(nextSubpageUrl)) {
        break; // No further subpages
      }

      visitedUrls.add(nextSubpageUrl);

      try {
        const subRes = await fetchWithTranslateFallback(nextSubpageUrl, 6000);
        currentUrl = subRes.finalUrl;
        currentHtml = subRes.html;
        current$ = cheerio.load(currentHtml);

        const subText = extractChapterContentText(currentHtml, currentUrl);
        // Guard against sources that serve the same page for every _N
        // (clamped pagination): appending it again would duplicate the
        // chapter content.
        const probe = subText.replace(/\s+/g, '').slice(0, 120);
        const alreadyHave = probe.length >= 40 && fullChapterText.replace(/\s+/g, '').includes(probe);
        if (subText.length > 30 && !alreadyHave) {
          fullChapterText += '\n\n' + subText;
          subpageCount++;
        } else {
          break;
        }
      } catch {
        break;
      }
    }

    // Final clean up of watermarks and pagination notices
    fullChapterText = fullChapterText
      .replace(/（本章未完，请点击下一页继续阅读）/g, '')
      .replace(/本章未完，点击下一页继续阅读/g, '')
      .replace(/请点击下一页继续阅读/g, '')
      .replace(/一秒记住.*免费阅读！/g, '')
      // Strip a trailing empty "()" on the first content line, e.g.
      // "第一章 陨落的天才()" left by the source site.
      .replace(/^　　([^\n]*?)\(\)(\n|$)/, '　　$1$2')
      .trim();

    // Cross-source fallback: some sources serve an empty chapter body
    // while the catalog stays intact (verified 2026-12-06: yunshuzhai
    // book 14546 《韵母攻略》 renders an empty #novel-content on every
    // chapter page, even in a real browser). When the extracted text is
    // only page junk, find the same book + chapter on another source
    // and use its text instead.
    let fallbackSourceName = '';
    const meaningfulLen = meaningfulTextLen;
    if (meaningfulLen(fullChapterText) < 300 && !/\[IMAGE:/.test(fullChapterText)) {
      const parseChapterNo = parseChapterNoGlobal;
      const normTitle = (s: string) => (s || '').replace(/[《》\s]/g, '').toLowerCase();

      // Book title: explicit param first, else derive from og:title /
      // <title> ("第七章_韵母攻略", "韵母攻略 第七章 - 作者 - 云书斋").
      let fbBookTitle = (bookTitle || '').trim();
      if (!fbBookTitle) {
        const rawParts = [
          current$('meta[property="og:title"]').attr('content') || '',
          current$('title').text().trim(),
        ]
          .flatMap((s) => s.split(/[-_|]/))
          .map((s) => s.trim())
          .filter(Boolean);
        for (const part of rawParts) {
          const cleaned = part
            .replace(/第\s*[零〇一二两三四五六七八九十百千万\d]+\s*[章回节集部篇卷].*$/, '')
            .replace(/[（(]\s*\d{1,5}\s*[）)]\s*$/, '')
            .trim();
          if (cleaned && !/云书斋|百书屋|笔趣阁|飘天|看小说|最新章节/.test(cleaned)) {
            fbBookTitle = cleaned;
            break;
          }
        }
      }

      let targetNum = parseChapterNo(chapterTitle || title);
      if (targetNum >= 999999) {
        // The handler's `title` can be the book name (h1) rather than
        // the chapter title; og:title / <title> usually carry 第X章
        // (e.g. "第七章_韵母攻略", "韵母攻略 第七章 - 作者 - 云书斋").
        targetNum = parseChapterNo(current$('meta[property="og:title"]').attr('content') || '');
        if (targetNum >= 999999) {
          targetNum = parseChapterNo(current$('title').text());
        }
      }
      const targetTitleNorm = normTitle(chapterTitle || title);

      if (fbBookTitle && (targetNum < 999999 || targetTitleNorm)) {
        try {
          const failedUrl = initialRes.finalUrl;
          // Web-sniffed results often carry suffixes like 章节/完整
          // (e.g. "韵母攻略章节"); strip them before comparing titles.
          const stripTitleSuffix = (s: string) =>
            normTitle(s).replace(/(章节|完整|全集|全文|小说|txt)$/, '');
          const toUsable = (candidates: any[]) =>
            candidates
              .filter(
                (b) =>
                  b &&
                  b.sourceUrl &&
                  (stripTitleSuffix(b.title) === stripTitleSuffix(fbBookTitle) ||
                    stripTitleSuffix(b.title).startsWith(stripTitleSuffix(fbBookTitle)))
              )
              .filter((b) => !isSameSiteHost(b.sourceUrl, failedUrl))
              .slice(0, 6);

          // Try candidates in order, keep the longest text found: some
          // sources paginate a chapter into subpages, so a first-page
          // extract can be a few hundred chars while another source
          // serves the whole chapter on one page.
          let bestText = '';
          let bestSource = '';
          let bestCandidate: any = null;
          const attemptCandidates = async (usable: any[]) => {
            for (const cand of usable) {
              try {
                const chapters = await fetchCatalogChapterLinks(cand.sourceUrl, targetNum);
                const match =
                  (targetNum < 999999 && chapters.find((c) => c.num === targetNum)) ||
                  chapters.find((c) => normTitle(c.title) === targetTitleNorm);
                if (!match) continue;
                const { html: fbHtml, finalUrl: fbFinalUrl } = await fetchWithTranslateFallback(match.url, 8000);
                const fbText = extractChapterContentText(fbHtml, fbFinalUrl)
                  .replace(/（本章未完，请点击下一页继续阅读）/g, '')
                  .replace(/本章未完，点击下一页继续阅读/g, '')
                  .replace(/请点击下一页继续阅读/g, '')
                  .trim();
                if (meaningfulLen(fbText) > meaningfulLen(bestText)) {
                  bestText = fbText;
                  bestSource = cand.sourceName || '';
                  bestCandidate = cand;
                }
                if (meaningfulLen(bestText) >= 2000) break;
              } catch {}
            }
          };

          // A source that already served this book once is tried first:
          // repeat chapters then skip the search round entirely, which
          // avoids DuckDuckGo/baishuwu rate limits on the Worker egress
          // (the flaky part of this fallback, verified 2026-12-06).
          const fbSourceCacheKey = `fbsource:${normTitle(fbBookTitle)}`;
          const knownSource = cacheGet(fbSourceCacheKey, 6 * 60 * 60 * 1000);
          if (knownSource && knownSource.sourceUrl && !isSameSiteHost(knownSource.sourceUrl, failedUrl)) {
            await attemptCandidates([knownSource]);
          }

          if (meaningfulLen(bestText) < 300) {
            const settled = await Promise.allSettled([
              searchBaishuwu(fbBookTitle),
              searchYunshuzhai(fbBookTitle),
              searchDiyizhan(fbBookTitle),
              searchKyankanshu(fbBookTitle),
              searchPtwxz(fbBookTitle),
              searchBiquge(fbBookTitle),
              searchWebNovels(fbBookTitle),
            ]);
            const candidates: any[] = [];
            for (const s of settled) {
              if (s.status === 'fulfilled' && Array.isArray(s.value)) candidates.push(...s.value);
            }
            await attemptCandidates(toUsable(candidates));
          }

          // Web search (DuckDuckGo) and baishuwu rate-limit bursts from
          // the Worker egress, so a first round can come back empty
          // even though the book exists elsewhere (verified 2026-12-06:
          // same chapter succeeded on one request, failed on the next).
          // One delayed retry of just those two searches.
          if (meaningfulLen(bestText) < 300) {
            await new Promise((r) => setTimeout(r, 1500));
            const retry = await Promise.allSettled([
              searchWebNovels(fbBookTitle),
              searchBaishuwu(fbBookTitle),
            ]);
            const retryCandidates: any[] = [];
            for (const s of retry) {
              if (s.status === 'fulfilled' && Array.isArray(s.value)) retryCandidates.push(...s.value);
            }
            await attemptCandidates(toUsable(retryCandidates));
          }

          if (meaningfulLen(bestText) >= 300) {
            fullChapterText = bestText;
            fallbackSourceName = bestSource;
            if (bestCandidate && bestCandidate.sourceUrl) {
              cacheSet(fbSourceCacheKey, {
                title: bestCandidate.title,
                sourceName: bestCandidate.sourceName,
                sourceUrl: bestCandidate.sourceUrl,
              });
            }
          }
        } catch {}
      }
    }

    const chapterResult = {
      title,
      content: fullChapterText,
      wordCount: fullChapterText.length,
      subpageCount,
      url: initialRes.finalUrl,
      ...(fallbackSourceName ? { fallbackSource: fallbackSourceName } : {}),
    };
    // Never cache a junk/empty extraction: the cross-source fallback is
    // flaky (upstream rate limits), and caching the junk would serve it
    // for 30 minutes without retrying the fallback.
    if (meaningfulLen(fullChapterText) >= 300 || /\[IMAGE:/.test(fullChapterText)) {
      cacheSet(chapterCacheKey, chapterResult);
    }
    res.json(chapterResult);
  } catch (err: any) {
    console.error('Fetch chapter content error:', err);
    res.status(502).json({ error: `章节原版内容获取失败: ${err.message || '网络连接异常或被源站拦截'}。请尝试刷新或更换其他书源。` });
  }
});

// 5. GitHub Deployment Template & Package Data
app.get('/api/github-deploy-info', (req, res) => {
  const dockerfile = `FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY package*.json ./
RUN npm install --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/tsconfig.json ./tsconfig.json
EXPOSE 3000
CMD ["npx", "tsx", "server.ts"]`;

  const dockerCompose = `version: '3.8'
services:
  novelcraft:
    build: .
    container_name: novelcraft-app
    ports:
      - "3000:3000"
    environment:
      - PORT=3000
      - GEMINI_API_KEY=\${GEMINI_API_KEY}
    restart: unless-stopped`;

  const githubAction = `name: Build & Deploy NovelCraft

on:
  push:
    branches: [ main ]
  workflow_dispatch:

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: 'npm'
      - name: Install dependencies
        run: npm install
      - name: Build Project
        run: npm run build
      - name: Test Build Artifacts
        run: ls -la dist/`;

  const readme = `# NovelCraft - 全网小说聚合爬虫与TXT一键下载器

> 一款基于 React 19 + TypeScript + Node.js + Cheerio 的现代化网络小说爬虫与全本 TXT 下载工具。
> 支持多源并发搜索、智能去广告排版、在线无干扰阅读与一键生成标准 TXT 小说文件。

---

## 🌟 核心功能特性

- 🔍 **全网小说多源聚合搜索**：支持同时检索主流小说书源与热门镜像站点。
- ⚡ **智能正文净化排版**：自动剔除防盗链防爬虫文字、弹窗广告代码、乱码，标准全角首行缩进（　　）。
- 📥 **全本/区间批量下载为 TXT**：
  - 支持一键导出全本或自定义章节范围（例如 1~100 章）。
  - 内置目录索引生成、章节分隔线美化。
  - 支持 UTF-8 与 GBK 编码导出（完美适配 Kindle / 掌阅 / 墨水屏阅读器）。
- 📖 **沉浸式护眼阅读器**：提供羊皮纸、牛皮纸、护眼绿、深色黑曜等多种阅读主题，支持字号行距实时微调与阅读进度记忆。
- 🤖 **Gemini AI 智能探针**：当部分冷门源遭遇反爬时，可由 AI 辅助进行正文修复与语义检索。
- 🚀 **开箱即用部署**：支持 GitHub 一键托管、Docker 极速容器化、Vercel/Node VPS 部署。

---

## 🛠️ 本地运行开发

\`\`\`bash
# 1. 克隆代码仓库
git clone https://github.com/your-username/novelcraft.git
cd novelcraft

# 2. 安装依赖包
npm install

# 3. 复制环境变量
cp .env.example .env
# 可选填入 GEMINI_API_KEY

# 4. 启动开发服务器
npm run dev
# 访问 http://localhost:3000
\`\`\`

---

## 🐳 Docker 极速部署

\`\`\`bash
# 构建并运行
docker compose up -d --build
# 访问 http://localhost:3000
\`\`\`

---

## 📜 开源许可
MIT License`;

  res.json({
    dockerfile,
    dockerCompose,
    githubAction,
    readme,
  });
});

// The Express app is exported for both the local Node.js server and Cloudflare Workers.
export default app;
