// 浏览器验收脚本：用 Chromium 冷开 dist/ 发布版，逐项核对题面要求。
// 运行：node verify/accept.mjs <baseURL>   （baseURL 由 lab.py 输出）
import { createRequire } from 'module';
import { createHash } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const require = createRequire('/opt/node-22/lib/node_modules/');
const { chromium } = require('playwright');

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DIST = join(ROOT, 'dist');
const SHOTS = join(HERE, 'shots');
mkdirSync(SHOTS, { recursive: true });

const BASE = process.argv[2];
if (!BASE) { console.error('usage: node verify/accept.mjs <baseURL>'); process.exit(2); }

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const KiB = n => (n / 1024).toFixed(2) + ' KiB';
const BUDGET = 72 * 1024;

const results = { scenarios: [], startedAt: new Date().toISOString() };
let failures = 0;
function check(name, ok, detail) {
  results.scenarios.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`);
  if (!ok) failures++;
}

// 等待首屏预览稳定：整幅预览图加载完成且有实际像素
async function waitFirstScreenStable(page) {
  await page.waitForLoadState('load');
  await page.waitForFunction(() => {
    const img = document.getElementById('overview');
    return img && img.complete && img.naturalWidth > 0;
  });
}
async function waitOverview(page, key) {
  await page.waitForFunction(k => {
    const img = document.getElementById('overview');
    return document.getElementById('current').textContent === k &&
      img.complete && img.naturalWidth > 0 && img.src.endsWith(k + '-overview.jpg');
  }, key);
}
async function waitDetail(page, text) {
  await page.waitForFunction(t => document.getElementById('shown').textContent === t, text);
  await page.waitForFunction(() => {
    const d = document.getElementById('detail').getContext('2d').getImageData(0, 0, 72, 72).data;
    for (let i = 0; i < d.length; i++) if (d[i] !== 0) return true;
    return false;
  });
}
// 页面内核对：当前 canvas 像素 === 服务器 path 解码像素；并返回服务器文件 sha256
async function canvasMatches(page, path) {
  return page.evaluate(async p => {
    const buf = await (await fetch(p)).arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    const bmp = await createImageBitmap(new Blob([buf]));
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const cx = c.getContext('2d'); cx.drawImage(bmp, 0, 0);
    const ref = cx.getImageData(0, 0, 72, 72).data;
    const got = document.getElementById('detail').getContext('2d').getImageData(0, 0, 72, 72).data;
    let diff = 0;
    for (let i = 0; i < ref.length; i++) if (ref[i] !== got[i]) diff++;
    return { diff, bytes: buf.byteLength, sha256: hash };
  }, path);
}
async function overviewPixels(page) {
  return page.evaluate(() => {
    const img = document.getElementById('overview');
    const r = img.getBoundingClientRect();
    const s = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    return {
      natural: [img.naturalWidth, img.naturalHeight],
      box: [Math.round(r.width), Math.round(r.height)],
      rendered: [Math.round(img.naturalWidth * s), Math.round(img.naturalHeight * s)],
    };
  });
}

const browser = await chromium.launch();

// ---------- 场景一：冷开 → 首屏稳定 → 切 A 第二稿 → 左上 → 右下，计量图像响应体 ----------
{
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const allImg = [];           // 全程图像响应（透明附录）
  let measuring = false;
  const windowReqs = [];       // 测量窗口内的图像响应
  page.on('response', resp => {
    if (resp.request().resourceType() !== 'image') return;
    const len = Number(resp.headers()['content-length'] || 0);
    const rec = { url: resp.url().replace(BASE, ''), bytes: len };
    allImg.push(rec);
    if (measuring) windowReqs.push(rec);
  });

  await page.goto(BASE + '/index.html');
  await waitFirstScreenStable(page);
  const firstScreen = { requests: allImg.length, bytes: allImg.reduce((s, r) => s + r.bytes, 0), items: allImg.slice() };
  await page.screenshot({ path: join(SHOTS, '1-first-screen.png') });

  await page.click('#return');                       // 退改 A 第一稿（不加载图像）
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('退改'));

  measuring = true;                                  // —— 导航开始，进入测量窗口 ——
  await page.click('#upload');                       // 接收第二稿 → 切到 A2
  await waitOverview(page, 'A2');
  await page.click('#left');                         // 看左上修正区
  await waitDetail(page, 'A2 · 0');
  const afterLeft = windowReqs.slice();
  await page.screenshot({ path: join(SHOTS, '2-a2-left.png') });
  await page.click('#right');                        // 接着看右下细节
  await waitDetail(page, 'A2 · 1');
  const afterRight = windowReqs.slice();             // —— 第二处可见，窗口结束 ——
  measuring = false;
  await page.screenshot({ path: join(SHOTS, '3-a2-right.png') });

  const sum = rs => rs.reduce((s, r) => s + r.bytes, 0);
  const ov = await overviewPixels(page);
  const detailPx = 72 * 72;
  const visibleLeft = ov.rendered[0] * ov.rendered[1] + detailPx;
  const visibleBoth = ov.rendered[0] * ov.rendered[1] + 2 * detailPx;

  results.budget = {
    firstScreen,
    leftOnly: { requests: afterLeft.length, bytes: sum(afterLeft), items: afterLeft,
                visiblePixels: { overviewRendered: ov.rendered, detail: [72, 72], total: visibleLeft } },
    leftThenRight: { requests: afterRight.length, bytes: sum(afterRight), items: afterRight,
                     visiblePixels: { overviewRendered: ov.rendered, detail: [72, 72], total: visibleBoth } },
    budgetBytes: BUDGET,
  };
  check('场景一·只看左上用量', sum(afterLeft) <= BUDGET,
    `${sum(afterLeft)} B (${KiB(sum(afterLeft))}) / ${afterLeft.length} 请求 / 可见像素 ${visibleLeft}`);
  check('场景一·接着看右下累计用量', sum(afterRight) <= BUDGET,
    `${sum(afterRight)} B (${KiB(sum(afterRight))}) / ${afterRight.length} 请求 / 可见像素 ${visibleBoth}，上限 ${BUDGET} B`);

  // 逐像素保真：两个细节区 canvas == 服务器文件 == dist 文件
  for (const [idx, file] of [[0, 'A2-0.png'], [1, 'A2-1.png']]) {
    await page.click(idx === 0 ? '#left' : '#right');
    await waitDetail(page, 'A2 · ' + idx);
    const r = await canvasMatches(page, '/' + file);
    const disk = sha256File(join(DIST, file));
    check(`场景一·A2 细节区${idx}逐像素保真`, r.diff === 0 && r.sha256 === disk,
      `canvas 与 /${file} 差异字节 ${r.diff}，文件 sha256 与 dist 一致=${r.sha256 === disk}`);
  }
  await context.close();
}

// ---------- 场景二：批准 A1 → 退改 → 第二稿 → 旧批准不生效 → 批准 A2/C1 → 逐字节核对下载 ----------
{
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.goto(BASE + '/index.html');
  await waitFirstScreenStable(page);

  await page.click('#approve');                      // 批准 A 第一稿
  await page.waitForFunction(() => document.getElementById('result').textContent === 'A1 已批准');
  await page.click('#return');                       // 请求退改
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('退改'));
  await page.click('#upload');                       // 上传后出现第二稿
  await waitOverview(page, 'A2');

  let gotDownload = null;
  page.once('download', d => { gotDownload = d; });
  await page.click('#download');                     // 旧批准不应使新稿可下载
  await page.waitForTimeout(600);
  const blocked = await page.textContent('#result');
  check('场景二·旧批准不使新稿可下载', gotDownload === null && blocked === 'A2 未批准',
    `下载事件=${gotDownload ? '有(异常)' : '无'}，界面提示="${blocked}"`);

  await page.click('#approve');                      // 批准 A 第二稿
  await page.waitForFunction(() => document.getElementById('result').textContent === 'A2 已批准');
  const [dlA2] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const pA2 = await dlA2.path();
  const okA2 = sha256File(pA2) === sha256File(join(DIST, 'A2.png'));
  check('场景二·A 第二稿下载逐字节一致', okA2 && dlA2.suggestedFilename() === 'A2.png',
    `文件名=${dlA2.suggestedFilename()}，sha256 ${sha256File(pA2).slice(0, 16)}… 与 dist/A2.png ${okA2 ? '一致' : '不一致'}`);

  await page.click('#c');                            // 切到 C 第一稿
  await waitOverview(page, 'C1');
  await page.click('#approve');
  await page.waitForFunction(() => document.getElementById('result').textContent === 'C1 已批准');
  const [dlC1] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const pC1 = await dlC1.path();
  const okC1 = sha256File(pC1) === sha256File(join(DIST, 'C1.png'));
  check('场景二·C 第一稿下载逐字节一致', okC1 && dlC1.suggestedFilename() === 'C1.png',
    `文件名=${dlC1.suggestedFilename()}，与 dist/C1.png ${okC1 ? '一致' : '不一致'}`);

  // ---------- 场景三：乙项目同名 A 的隔离（沿用同一会话，状态共存） ----------
  await page.selectOption('#project', '乙');
  await waitOverview(page, 'B1');
  let gotB = null;
  page.once('download', d => { gotB = d; });
  await page.click('#download');                     // 甲的批准不应开放乙的成片
  await page.waitForTimeout(600);
  const blockedB = await page.textContent('#result');
  check('场景三·甲的批准未给乙开放成片', gotB === null && blockedB === 'B1 未批准',
    `下载事件=${gotB ? '有(异常)' : '无'}，界面提示="${blockedB}"`);

  await page.click('#left');                         // 打开并核对乙的同名 A 细节
  await waitDetail(page, 'B1 · 0');
  const rB = await canvasMatches(page, '/B1-0.png');
  check('场景三·乙 A 细节区逐像素保真', rB.diff === 0 && rB.sha256 === sha256File(join(DIST, 'B1-0.png')),
    `差异字节 ${rB.diff}`);
  await page.screenshot({ path: join(SHOTS, '4-yi-b1.png') });

  await page.click('#approve');                      // 乙自己批准 → 可下载自己的成片
  await page.waitForFunction(() => document.getElementById('result').textContent === 'B1 已批准');
  const [dlB1] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const pB1 = await dlB1.path();
  const okB1 = sha256File(pB1) === sha256File(join(DIST, 'B1.png'));
  check('场景三·乙批准后下载其真实成片', okB1 && dlB1.suggestedFilename() === 'A.png',
    `文件名=${dlB1.suggestedFilename()}（乙的同名 A），与 dist/B1.png ${okB1 ? '一致' : '不一致'}`);

  await page.selectOption('#project', '甲');         // 回到甲：批准状态未被乙覆盖
  await waitOverview(page, 'A2');
  const [dlA2b] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const okA2b = sha256File(await dlA2b.path()) === sha256File(join(DIST, 'A2.png'));
  await page.click('#c');
  await waitOverview(page, 'C1');
  const [dlC1b] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const okC1b = sha256File(await dlC1b.path()) === sha256File(join(DIST, 'C1.png'));
  check('场景三·甲的批准未被乙的校样覆盖', okA2b && okC1b,
    `回甲后 A2 下载一致=${okA2b}，C1 下载一致=${okC1b}`);

  await context.close();
}

await browser.close();
results.finishedAt = new Date().toISOString();
results.failures = failures;
writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2));
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
