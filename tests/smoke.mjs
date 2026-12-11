import { chromium } from 'playwright';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TMP_DIR = path.join(__dirname, 'tmp');
const APP_URL = process.env.APP_URL || 'http://localhost:3000/';

const MM_TO_PT = 72 / 25.4;
const mmToPt = (mm) => mm * MM_TO_PT;

const results = [];
function record(name, passed, details = '') {
  results.push({ name, passed, details });
  const tag = passed ? 'PASS' : 'FAIL';
  console.log(`${tag}: ${name}${details ? ` (${details})` : ''}`);
}

async function createSyntheticPdf(filePath, specs) {
  const doc = await PDFDocument.create();
  for (const spec of specs) {
    const page = doc.addPage([mmToPt(spec.rawW), mmToPt(spec.rawH)]);
    if (spec.trimBox) {
      page.setTrimBox(
        mmToPt(spec.trimBox.x),
        mmToPt(spec.trimBox.y),
        mmToPt(spec.trimBox.w),
        mmToPt(spec.trimBox.h)
      );
    }
    if (spec.rotate) {
      page.setRotation(degrees(spec.rotate));
    }
    page.drawRectangle({
      x: 4,
      y: 4,
      width: Math.max(4, mmToPt(spec.rawW) - 8),
      height: Math.max(4, mmToPt(spec.rawH) - 8),
      borderColor: rgb(0.2, 0.4, 0.8),
      borderWidth: 1,
    });
    page.drawText(spec.label || 'TEST', {
      x: 10,
      y: 12,
      size: 10,
      color: rgb(0.1, 0.1, 0.1),
    });
  }
  const bytes = await doc.save();
  await fs.writeFile(filePath, bytes);
}

async function generateStressPdfs() {
  await fs.mkdir(TMP_DIR, { recursive: true });

  const defs = [
    {
      name: 'mixed_90x50.pdf',
      pages: [
        { rawW: 110, rawH: 70, trimBox: { x: 10, y: 10, w: 90, h: 50 }, rotate: 0, label: '90x50 Trim #1' },
        { rawW: 110, rawH: 70, trimBox: { x: 10, y: 10, w: 90, h: 50 }, rotate: 0, label: '90x50 Trim #2' },
      ],
    },
    {
      name: 'mixed_148x210.pdf',
      pages: Array.from({ length: 16 }, (_, idx) => ({
        rawW: 148,
        rawH: 210,
        rotate: 0,
        label: `A5 #${idx + 1}`,
      })),
    },
    {
      name: 'mixed_60x120.pdf',
      pages: [
        { rawW: 60, rawH: 120, rotate: 0, label: '60x120 #1' },
        { rawW: 60, rawH: 120, rotate: 0, label: '60x120 #2' },
      ],
    },
    {
      name: 'rotated_90_80x50.pdf',
      pages: [
        { rawW: 50, rawH: 80, rotate: 90, label: 'Rot90 #1' },
        { rawW: 50, rawH: 80, rotate: 90, label: 'Rot90 #2' },
      ],
    },
    {
      name: 'rotated_270_100x70.pdf',
      pages: [
        { rawW: 70, rawH: 100, rotate: 270, label: 'Rot270 #1' },
        { rawW: 70, rawH: 100, rotate: 270, label: 'Rot270 #2' },
      ],
    },
  ];

  const filePaths = [];
  let totalPages = 0;
  for (const def of defs) {
    const fp = path.join(TMP_DIR, def.name);
    await createSyntheticPdf(fp, def.pages);
    filePaths.push(fp);
    totalPages += def.pages.length;
  }
  return { filePaths, totalPages };
}

async function run() {
  let browser;
  const pageErrors = [];
  const consoleErrors = [];
  const dialogs = [];

  try {
    const { filePaths, totalPages } = await generateStressPdfs();
    record('Synthetic PDFs', filePaths.length === 5 && totalPages === 24, `${filePaths.length} files, ${totalPages} pages`);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    page.on('pageerror', (err) => pageErrors.push(err?.message || String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('dialog', async (dialog) => {
      dialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });

    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(
      () => Boolean(window.State && window.PDFLib && document.getElementById('pdfFileInput')),
      null,
      { timeout: 20000 }
    );

    // Spy on PDFLib embedPage, drawPage, and drawLine to verify TrimBox clipping, uniform scaling, and exterior marks
    await page.evaluate(() => {
      window.__drawPageCalls = [];
      window.__embedPageCalls = [];
      window.__drawLineCalls = [];
      const docProto = window.PDFLib?.PDFDocument?.prototype;
      if (docProto && !docProto.__smokeEmbedWrapped) {
        const origEmbedPage = docProto.embedPage;
        docProto.embedPage = async function(sourcePage, boundingBox, transformationMatrix) {
          const emb = await origEmbedPage.call(this, sourcePage, boundingBox, transformationMatrix);
          window.__embedPageCalls.push({
            hasBoundingBox: Boolean(boundingBox),
            embW: emb.width,
            embH: emb.height,
          });
          return emb;
        };
        docProto.__smokeEmbedWrapped = true;
      }
      const proto = window.PDFLib?.PDFPage?.prototype;
      if (proto && !proto.__smokeWrapped) {
        const pageMap = new WeakMap();
        let nextPageSeq = 0;
        const getPageSeq = (pg) => {
          if (!pageMap.has(pg)) pageMap.set(pg, nextPageSeq++);
          return pageMap.get(pg);
        };
        const origDrawPage = proto.drawPage;
        proto.drawPage = function(embeddedPage, options = {}) {
          window.__drawPageCalls.push({
            pageSeq: getPageSeq(this),
            hasWidth: options && Object.prototype.hasOwnProperty.call(options, 'width') && options.width !== undefined,
            hasHeight: options && Object.prototype.hasOwnProperty.call(options, 'height') && options.height !== undefined,
            xScale: options?.xScale,
            yScale: options?.yScale,
          });
          return origDrawPage.call(this, embeddedPage, options);
        };
        const origDrawLine = proto.drawLine;
        proto.drawLine = function(options = {}) {
          window.__drawLineCalls.push({
            pageSeq: getPageSeq(this),
            x1: options?.start?.x,
            y1: options?.start?.y,
            x2: options?.end?.x,
            y2: options?.end?.y,
            thickness: options?.thickness,
          });
          return origDrawLine.call(this, options);
        };
        proto.__smokeWrapped = true;
      }
    });

    // 1. Upload mixed & rotated PDFs and switch to single-sided print style so 1 sheet = 1 PDF page (or inspect sheets)
    await page.locator('#pdfFileInput').setInputFiles(filePaths);
    await page.waitForFunction(
      (expCount) =>
        Array.isArray(window.State?.pdfPages) &&
        window.State.pdfPages.length === expCount &&
        Array.isArray(window.State?.slots) &&
        window.State.slots.length > 0,
      totalPages,
      { timeout: 25000 }
    );
    // Dismiss Import Preview & Crop modal via Enter (fast workflow)
    await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(250);

    // Ensure single-sided or check expected PDF page count cleanly:
    // Switch to 'single' printStyle so 1 imposition sheet maps 1:1 to 1 exported PDF page (totalSheets == exportedPages)
    await page.selectOption('#selectPrintStyle', 'single');
    await page.waitForTimeout(250);

    const uploadState = await page.evaluate(() => {
      const s = window.State;
      return {
        pdfPagesLen: Array.isArray(s.pdfPages) ? s.pdfPages.length : 0,
        totalSheets: Number(s.totalSheets) || 0,
        globalRot: Number(s.globalRot || 0),
        gutterY: Number(s.gutterY ?? 0),
        sheetHeight: Number(s.sheet?.height || s.sheetHeight || 450),
        pdfPagesMeta: (s.pdfPages || []).map((p) => ({
          pageNumber: p.pageNumber,
          widthMm: Number(p.widthMm ?? p.width),
          heightMm: Number(p.heightMm ?? p.height),
          clipBoxType: p.clipBoxType || '',
        })),
        slots: (s.slots || []).map((sl) => ({
          id: sl.id,
          sheetIndex: Number(sl.sheetIndex || 0),
          side: sl.side || 'front',
          page: sl.page,
          x: Number(sl.x),
          y: Number(sl.y),
          width: Number(sl.width),
          height: Number(sl.height),
          rotation: Number(sl.rotation || 0),
          deleted: Boolean(sl.deleted),
        })),
      };
    });

    record(
      'Upload & Multi-Sheet',
      uploadState.pdfPagesLen === totalPages && uploadState.totalSheets > 1,
      `pages=${uploadState.pdfPagesLen}/${totalPages}, totalSheets=${uploadState.totalSheets}`
    );

    // 2. Aspect-ratio check on slots (<=1% tolerance)
    const aspectIssues = [];
    let checkedSlots = 0;
    for (const slot of uploadState.slots) {
      if (!slot || slot.deleted || slot.page == null) continue;
      checkedSlots++;
      const srcMeta = uploadState.pdfPagesMeta.find((p) => p.pageNumber === slot.page);
      if (!srcMeta || !srcMeta.widthMm || !srcMeta.heightMm || !slot.width || !slot.height) {
        aspectIssues.push(`slot ${slot.id} missing dims`);
        continue;
      }
      const effRot = ((slot.rotation + uploadState.globalRot) % 360 + 360) % 360;
      const rot90 = effRot === 90 || effRot === 270;
      const expW = rot90 ? srcMeta.heightMm : srcMeta.widthMm;
      const expH = rot90 ? srcMeta.widthMm : srcMeta.heightMm;
      const expRatio = expW / expH;
      const actRatio = slot.width / slot.height;
      const diff = Math.abs(actRatio - expRatio) / expRatio;
      if (diff > 0.01) {
        aspectIssues.push(`slot ${slot.id} p.${slot.page} diff=${(diff * 100).toFixed(2)}%`);
      }
    }
    record(
      'Slot Aspect Ratios',
      checkedSlots > 0 && aspectIssues.length === 0,
      aspectIssues.length === 0 ? `${checkedSlots} slots within 1%` : aspectIssues.slice(0, 2).join('; ')
    );

    // 3. Export PDF + drawPage() uniform xScale === yScale verification
    try {
      const downloadPromise = page.waitForEvent('download', { timeout: 15000 });
      await page.locator('#btnSavePdf').click();
      const download = await downloadPromise;
      const exportPath = path.join(TMP_DIR, download.suggestedFilename() || 'exported.pdf');
      await download.saveAs(exportPath);
      const exportedBytes = await fs.readFile(exportPath);
      const parsedExport = await PDFDocument.load(exportedBytes, { ignoreEncryption: true });
      const exportedPageCount = parsedExport.getPageCount();

      const drawCalls = await page.evaluate(() => window.__drawPageCalls || []);
      const badDrawCalls = drawCalls.filter(
        (c) =>
          c.hasWidth ||
          c.hasHeight ||
          typeof c.xScale !== 'number' ||
          typeof c.yScale !== 'number' ||
          Math.abs(c.xScale - c.yScale) > 1e-6
      );

      record(
        'PDF Export',
        exportedBytes.length > 0 && exportedPageCount === uploadState.totalSheets,
        `bytes=${exportedBytes.length}, pages=${exportedPageCount}/${uploadState.totalSheets}`
      );

      const trimClippedMeta = uploadState.pdfPagesMeta.filter((p) => p.pageNumber <= 2);
      const trimMetaOk = trimClippedMeta.length === 2 && trimClippedMeta.every((p) => Math.abs(p.widthMm - 90) <= 0.2 && Math.abs(p.heightMm - 50) <= 0.2 && p.clipBoxType === 'TrimBox');
      const embedCalls = await page.evaluate(() => window.__embedPageCalls || []);
      const embedTrimOk = embedCalls.length >= 2 && embedCalls.every((c) => c.hasBoundingBox) && embedCalls.some((c) => Math.abs((c.embW * 25.4 / 72) - 90) <= 0.2 && Math.abs((c.embH * 25.4 / 72) - 50) <= 0.2);
      record(
        'TrimBox Clipping & Size',
        trimMetaOk && embedTrimOk,
        `trimMeta=${trimMetaOk}, clippedEmbeds=${embedCalls.filter((c) => c.hasBoundingBox).length}/${embedCalls.length}`
      );

      const lineCalls = await page.evaluate(() => window.__drawLineCalls || []);
      const linesByPage = new Map();
      lineCalls.forEach((l) => {
        if (!linesByPage.has(l.pageSeq)) linesByPage.set(l.pageSeq, []);
        linesByPage.get(l.pageSeq).push(l);
      });
      const artworkOverlapLines = [];
      let totalExteriorTicks = 0;
      for (const [sIdx, lines] of linesByPage.entries()) {
        const sSlots = uploadState.slots.filter((sl) => !sl.deleted && sl.sheetIndex === sIdx && sl.side === 'front');
        if (sSlots.length === 0) continue;
        lines.forEach((l) => {
          totalExteriorTicks++;
          const lxMin = Math.min(l.x1, l.x2) / MM_TO_PT;
          const lxMax = Math.max(l.x1, l.x2) / MM_TO_PT;
          const lyTopMin = uploadState.sheetHeight - (Math.max(l.y1, l.y2) / MM_TO_PT);
          const lyTopMax = uploadState.sheetHeight - (Math.min(l.y1, l.y2) / MM_TO_PT);
          const hitsArtwork = sSlots.some((sl) =>
            lxMax > sl.x + 0.1 && lxMin < sl.x + sl.width - 0.1 &&
            lyTopMax > sl.y + 0.1 && lyTopMin < sl.y + sl.height - 0.1
          );
          if (hitsArtwork) {
            artworkOverlapLines.push({ sIdx, lxMin, lyTopMin });
          }
        });
      }
      record(
        'Exterior Guillotine Marks',
        totalExteriorTicks > 8 && artworkOverlapLines.length === 0,
        `ticks=${totalExteriorTicks}, overlaps=${artworkOverlapLines.length}`
      );

      // Verify row vertical gaps respect >= 6mm when mixed-size strip marks are active
      let rowGapViolations = 0;
      const minExpectedGap = Math.max(6, uploadState.gutterY);
      const bySheet = new Map();
      uploadState.slots.filter((sl) => !sl.deleted && sl.side === 'front').forEach((sl) => {
        if (!bySheet.has(sl.sheetIndex)) bySheet.set(sl.sheetIndex, []);
        bySheet.get(sl.sheetIndex).push(sl);
      });
      for (const sSlots of bySheet.values()) {
        for (let i = 0; i < sSlots.length; i++) {
          for (let j = i + 1; j < sSlots.length; j++) {
            const a = sSlots[i], b = sSlots[j];
            const xOverlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 0.1;
            if (!xOverlap) continue;
            const yGap = a.y < b.y ? (b.y - (a.y + a.height)) : (a.y - (b.y + b.height));
            if (yGap < minExpectedGap - 0.05) rowGapViolations++;
          }
        }
      }
      record(
        'Consistent Row Gutter',
        rowGapViolations === 0,
        `minStripGap=${minExpectedGap}mm, violations=${rowGapViolations}`
      );

      record(
        'drawPage() Uniform Scale',
        drawCalls.length > 0 && badDrawCalls.length === 0,
        `calls=${drawCalls.length}, nonUniform=${badDrawCalls.length}`
      );
    } catch (exportErr) {
      record('PDF Export', false, exportErr.message);
      record('drawPage() Uniform Scale', false, 'export failed');
    } finally {
      await page.evaluate(() => document.getElementById('impozitorExportModal')?.remove()).catch(() => {});
    }

    // 4. Reset check (no confirm(), keeps loaded PDF intact, restores crop/scale/quantities/grid/rotation defaults)
    const preReset = await page.evaluate(() => {
      const p0 = State.pdfPages?.[0];
      const origW = p0 ? (Number(p0.nativeWidth) || Number(p0.widthMm) || 90) : 90;
      const origH = p0 ? (Number(p0.nativeHeight) || Number(p0.heightMm) || 50) : 50;
      const origCount = Array.isArray(State.pdfPages) ? State.pdfPages.length : 0;
      if (p0) {
        p0.customCropMarginsMm = { top: 5, right: 5, bottom: 5, left: 5 };
        p0.width = 50; p0.height = 30; p0.widthMm = 50; p0.heightMm = 30;
        p0.copies = 4; p0.qty = 4;
      }
      State.sourcePageWidth = 50; State.sourcePageHeight = 30;
      State.cols = 3; State.rows = 4; State.pageRotation = 90;
      recalculateImposition();
      return { origW, origH, origCount };
    });

    const dialogsBefore = dialogs.length;
    const resetSel = (await page.locator('#btnTopReset').count()) > 0 ? '#btnTopReset' : '#btnResetAll';
    await page.locator(resetSel).click({ timeout: 10000 });
    await page.waitForTimeout(300);

    const resetDialogs = dialogs.slice(dialogsBefore);
    const postReset = await page.evaluate(() => {
      const s = window.State || {};
      const p0 = s.pdfPages?.[0];
      const m = p0?.customCropMarginsMm || { top: 0, right: 0, bottom: 0, left: 0 };
      const cropZero = (m.top === 0 && m.right === 0 && m.bottom === 0 && m.left === 0);
      return {
        pdfPagesLen: Array.isArray(s.pdfPages) ? s.pdfPages.length : 0,
        slotsLen: Array.isArray(s.slots) ? s.slots.length : 0,
        renderedCount: Array.isArray(window.renderedItemHitboxes) ? window.renderedItemHitboxes.length : 0,
        cropZero,
        w: Number(s.sourcePageWidth) || 0,
        h: Number(s.sourcePageHeight) || 0,
        hasCustomQty: typeof window.hasCustomPageCopies === 'function' ? window.hasCustomPageCopies() : false,
        cols: Number(s.cols) || 0,
        rows: Number(s.rows) || 0,
        rot: Number(s.pageRotation) || 0,
        curSheet: Number(s.currentSheet) || 0
      };
    });

    record(
      'Reset Keeps Loaded File & Restores Defaults',
      resetDialogs.length === 0 &&
        postReset.pdfPagesLen === preReset.origCount &&
        postReset.pdfPagesLen > 0 &&
        postReset.slotsLen > 0 &&
        postReset.renderedCount > 0 &&
        postReset.cropZero &&
        Math.abs(postReset.w - preReset.origW) < 0.3 &&
        Math.abs(postReset.h - preReset.origH) < 0.3 &&
        !postReset.hasCustomQty &&
        postReset.cols === 1 &&
        postReset.rows === 1 &&
        postReset.rot === 0 &&
        postReset.curSheet === 1,
      `dialogs=${resetDialogs.length}, pdfPages=${postReset.pdfPagesLen}/${preReset.origCount}, rendered=${postReset.renderedCount}, cropZero=${postReset.cropZero}, size=${postReset.w}x${postReset.h}, customQty=${postReset.hasCustomQty}, grid=${postReset.cols}x${postReset.rows}`
    );

    // 5. Alpha contour unit test (transparent circle + opaque off-white background circle)
    const contourCheck = await page.evaluate(() => {
      if (typeof window.traceAlphaContour !== 'function') return { ok: false, reason: 'missing traceAlphaContour' };
      const runShape = (bgFill) => {
        const c = document.createElement('canvas');
        c.width = 200; c.height = 200;
        const cx = c.getContext('2d');
        if (bgFill) {
          cx.fillStyle = bgFill;
          cx.fillRect(0, 0, 200, 200);
        }
        cx.fillStyle = '#e11d48';
        cx.beginPath();
        cx.arc(100, 100, 55, 0, Math.PI * 2);
        cx.fill();
        const pts = window.traceAlphaContour(c, { page: 1, offsetMm: 2, widthMm: 50, heightMm: 50 });
        return pts ? { len: pts.length, isCircle: Boolean(pts.isExactCircle), hasBezier: Array.isArray(pts.bezierSegments) && (pts.isExactCircle ? pts.bezierSegments.length === 4 : pts.bezierSegments.length > 8) } : null;
      };
      const tRes = runShape(null);
      const wRes = runShape('#faf9f6');

      // Multi-island test: circle + separate bar
      const mc = document.createElement('canvas');
      mc.width = 200; mc.height = 200;
      const mcx = mc.getContext('2d');
      mcx.fillStyle = '#0f172a';
      mcx.beginPath();
      mcx.arc(100, 50, 28, 0, Math.PI * 2);
      mcx.fill();
      mcx.fillRect(40, 135, 120, 28);
      const mPts = window.traceAlphaContour(mc, { page: 1, offsetMm: 1, widthMm: 50, heightMm: 50 });
      const islands = mPts && Array.isArray(mPts.paths) ? mPts.paths.length : 0;

      const ok = Boolean(tRes && (tRes.isCircle ? tRes.len === 4 : tRes.len > 8) && tRes.hasBezier && wRes && (wRes.isCircle ? wRes.len === 4 : wRes.len > 8) && wRes.hasBezier && islands === 2);
      return { ok, tLen: tRes?.len || 0, wLen: wRes?.len || 0, islands };
    });
    record(
      'Alpha Contour Shape',
      contourCheck.ok,
      `transparentPts=${contourCheck.tLen}, opaqueWhitePts=${contourCheck.wLen}, islands=${contourCheck.islands}`
    );

    // 5a. Donut with inner hole + center island: expect outer + hole + island loops
    const donutCheck = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 300; c.height = 300;
      const cx = c.getContext('2d');
      cx.fillStyle = '#e11d48';
      cx.beginPath();
      cx.arc(150, 150, 120, 0, Math.PI * 2);
      cx.arc(150, 150, 70, 0, Math.PI * 2, true);
      cx.fill('evenodd');
      cx.fillStyle = '#111827';
      cx.fillRect(130, 130, 40, 40);
      const pts = window.traceAlphaContour(c, { page: 1, offsetMm: 0, widthMm: 60, heightMm: 60 });
      const loops = pts && Array.isArray(pts.paths) ? pts.paths.length : 0;
      return { ok: loops >= 3, loops };
    });
    record('Alpha Contour Holes & Islands', donutCheck.ok, `loops=${donutCheck.loops}`);

    // 5a2. Off-center circle centroid alignment with high-DPI PNG + 3mm bleed (zero radial shrinkage)
    const centroidCheck = await page.evaluate(() => {
      // 1200x1200 px (~12 px/mm for 100x100 mm) to catch any pxPerMm clamping bug
      const c = document.createElement('canvas');
      c.width = 1200; c.height = 1200;
      const cx = c.getContext('2d');
      cx.fillStyle = '#ec4899';
      cx.beginPath();
      cx.arc(180, 180, 90, 0, Math.PI * 2); // centered at (15%, 15%) = (15mm, 15mm)
      cx.fill();
      const bleedCanvas = window.buildAutoBleedCanvas(c, { top: 3, right: 3, bottom: 3, left: 3 }, 100, 100, true, 99, true);
      // Verify exact geometric ratio: 100mm + 6mm bleed at 12 px/mm = 1272x1272
      const ratioOk = bleedCanvas && Math.abs(bleedCanvas.width - 1272) <= 2 && Math.abs(bleedCanvas.height - 1272) <= 2;
      const pts = window.traceAlphaContour(c, { page: 99, offsetMm: 2, widthMm: 100, heightMm: 100 });
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      if (pts && pts.length > 0) {
        for (const p of pts) {
          const mx = p.x * 100, my = p.y * 100;
          if (mx < minX) minX = mx;
          if (mx > maxX) maxX = mx;
          if (my < minY) minY = my;
          if (my > maxY) maxY = my;
        }
      }
      const cxMm = (minX + maxX) / 2, cyMm = (minY + maxY) / 2;
      const errMm = Math.hypot(cxMm - 15, cyMm - 15);
      return { ok: Boolean(ratioOk && pts && errMm < 0.3), errMm: +errMm.toFixed(3), bw: bleedCanvas?.width || 0 };
    });
    record('Off-Center Bleed & Contour Alignment', centroidCheck.ok, `err=${centroidCheck.errMm}mm, bleedW=${centroidCheck.bw}`);

    // 5b. Rounded rectangle CutContour PDF export check
    const roundedCutCheck = await page.evaluate(async () => {
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        State.pdfPages = []; State.docPages = []; State.docPageCount = 1;
        if (window.state) { state.pdfPages = []; state.docPages = []; state.docPageCount = 1; }
        if (typeof loadDemoSticker === 'function') loadDemoSticker();
        State.cutContourEnabled = true;
        State.contourMode = 'box';
        State.cutCornerRadius = 3;
        State.cutOffsetMm = 2;
        State.cutExportMode = '2page';
        const selMode = document.getElementById('selectContourMode');
        if (selMode) selMode.value = 'box';
        const radIn = document.getElementById('cutCornerRadius');
        if (radIn) radIn.value = '3';
        if (typeof recalculateImposition === 'function') recalculateImposition();
        await window.downloadImpositionPDF();
        if (!capturedBlob) return { ok: false, reason: 'no blob' };
        const buf = await capturedBlob.arrayBuffer();
        const doc = await PDFLib.PDFDocument.load(buf);
        const pages = doc.getPages();
        if (pages.length < 2) return { ok: false, reason: `pages=${pages.length}` };
        const contents = pages[1].node.Contents();
        let csStr = '';
        if (contents) {
          const streams = typeof contents.asArray === 'function'
            ? contents.asArray().map(ref => doc.context.lookup(ref))
            : [doc.context.lookup(contents)];
          csStr = (await Promise.all(streams.map(async (s) => {
            if (!s) return '';
            const raw = typeof s.getContents === 'function' ? s.getContents() : s.contents;
            if (!raw) return '';
            try {
              const filter = s.dict && typeof s.dict.get === 'function' ? String(s.dict.get(PDFLib.PDFName.of('Filter')) || '') : '';
              if (filter.includes('FlateDecode') && typeof DecompressionStream !== 'undefined') {
                const ds = new DecompressionStream('deflate');
                const decomp = await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer();
                return new TextDecoder('latin1').decode(decomp);
              }
              return new TextDecoder('latin1').decode(raw);
            } catch { return ''; }
          }))).join('\n');
        }
        if (!csStr && typeof pages[1].getContentStream === 'function') {
          csStr = pages[1].getContentStream().getContentsString();
        }
        const bezierCount = (csStr.match(/\sc\b/g) || []).length;
        return {
          ok: csStr.includes('/CS_CutContour CS') && csStr.includes('1 SCN') && bezierCount >= 4,
          bezierCount
        };
      } finally {
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.contourMode = 'shape';
        State.cutCornerRadius = 0;
      }
    });
    record(
      'Rounded Rect CutContour PDF',
      roundedCutCheck.ok,
      `bezierCurves=${roundedCutCheck.bezierCount ?? 0}`
    );

    // 5c. Live Auto-Bleed (without clicking Generate Sheet) + Plotter Marks OFF check
    const autoBleedCheck = await page.evaluate(async () => {
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        State.pdfPages = []; State.docPages = []; State.docPageCount = 1;
        if (window.state) { state.pdfPages = []; state.docPages = []; state.docPageCount = 1; }
        if (typeof loadDemoSticker === 'function') loadDemoSticker();
        State.autoBleed = true;
        State.bleedArtwork = true;
        State.plotterMarks = false;
        State.cutContourEnabled = false;
        State.cutExportMode = '2page';
        // Click 3mm quick-bleed button directly (no Generate Sheet click)
        const btn3 = document.querySelector('.quick-bleed-btn[data-bleed="3"]');
        if (btn3) btn3.click();
        await window.downloadImpositionPDF();
        if (!capturedBlob) return { ok: false, reason: 'no blob' };
        const buf = await capturedBlob.arrayBuffer();
        const doc = await PDFLib.PDFDocument.load(buf);
        const pages = doc.getPages();
        const isAlpha = window.hasTransparentEdges(State.pageRenderCache[1], 1);
        const bleedCanvas = window.buildAutoBleedCanvas(State.pageRenderCache[1], { top: 3, right: 3, bottom: 3, left: 3 }, 50, 50, isAlpha, 1);
        let expandedPixels = 0;
        if (bleedCanvas) {
          const bctx = bleedCanvas.getContext('2d');
          const d = bctx.getImageData(0, 0, bleedCanvas.width, bleedCanvas.height).data;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 10) expandedPixels++;
        }
        return {
          ok: isAlpha && State.bleedMm === 3 && pages.length === 1 && Boolean(bleedCanvas) && expandedPixels > 1000,
          pages: pages.length,
          bleedW: bleedCanvas ? bleedCanvas.width : 0
        };
      } finally {
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.plotterMarks = true;
      }
    });
    record(
      'Auto-Bleed Underlay PDF',
      autoBleedCheck.ok,
      `pages=${autoBleedCheck.pages ?? 0}, bleedW=${autoBleedCheck.bleedW ?? 0}`
    );

    // 5d. Lock Cut to Image proportional scaling check
    const lockCutCheck = await page.evaluate(async () => {
      if (typeof loadDemoSticker === 'function') loadDemoSticker();
      State.cutContourEnabled = true;
      State.contourMode = 'box';
      State.cutOffsetMm = 2;
      State.cutCornerRadius = 0;
      State.sourcePageWidth = 50;
      State.sourcePageHeight = 50;
      State.lockCutToImage = true;
      const baked = window.bakeLockedCutContour();
      // At 50x50 with +2mm offset, baked normalized width = (50 + 4) / 50 = 1.08
      const normW = baked && baked.length >= 4 ? Math.abs(baked[1].x - baked[0].x) : 0;
      // Resize Product Size to 100x100: locked contour must keep normW === 1.08 (108mm), NOT re-apply +2mm (104mm)
      State.sourcePageWidth = 100;
      State.sourcePageHeight = 100;
      if (typeof recalculateImposition === 'function') recalculateImposition();
      const lockedAfter = State.lockedCutContour;
      const normWAfter = lockedAfter && lockedAfter.length >= 4 ? Math.abs(lockedAfter[1].x - lockedAfter[0].x) : 0;
      State.lockCutToImage = false;
      State.lockedCutContour = null;
      State.cutContourEnabled = false;
      return {
        ok: Math.abs(normW - 1.08) < 0.001 && Math.abs(normWAfter - 1.08) < 0.001,
        normW: +normW.toFixed(3),
        normWAfter: +normWAfter.toFixed(3)
      };
    });
    record(
      'Lock Cut to Image Scaling',
      lockCutCheck.ok,
      `normW=${lockCutCheck.normW}, normWAfter=${lockCutCheck.normWAfter}`
    );

    // 5e. Match Sheet to File: ON resizes, OFF restores previous sheet, manual Fit to File works when OFF
    const matchSheetCheck = await page.evaluate(() => {
      const chk = document.getElementById('checkMatchSheetToFile');
      State.sheetPreset = 'SRA3';
      State.sheetWidth = 320;
      State.sheetHeight = 450;
      State._prevSheetConfig = null;
      State.sourcePageWidth = 435;
      State.sourcePageHeight = 435;
      State.bleedMm = 2;
      // 1. Toggle ON -> resizes to 439x439
      if (chk) { chk.checked = true; chk.dispatchEvent(new Event('change')); }
      const onW = State.sheetWidth, onH = State.sheetHeight;
      // 2. Toggle OFF -> restores 320x450 SRA3
      if (chk) { chk.checked = false; chk.dispatchEvent(new Event('change')); }
      const offW = State.sheetWidth, offH = State.sheetHeight, offPreset = State.sheetPreset;
      // 3. Manual Fit to File while OFF -> resizes to 439x439
      document.getElementById('btnFitSheetToFile')?.click();
      const manW = State.sheetWidth, manH = State.sheetHeight;
      const ok = onW === 439 && onH === 439 && offW === 320 && offH === 450 && offPreset === 'SRA3' && manW === 439 && manH === 439;
      return { ok, w: manW, h: manH };
    });
    record(
      'Match Sheet to File',
      matchSheetCheck.ok,
      `sheet=${matchSheetCheck.w}x${matchSheetCheck.h}mm`
    );

    // 5e2. Multi-page PDF import with /Rotate 90 and inset CropBox
    const multiPageRotCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const doc = await PDFLib.PDFDocument.create();
      // Page 1: 90x50 normal
      doc.addPage([90 * mmToPt, 50 * mmToPt]);
      // Page 2: 90x50 with /Rotate 90 -> effective 50x90
      const p2 = doc.addPage([90 * mmToPt, 50 * mmToPt]);
      p2.setRotation(PDFLib.degrees(90));
      // Page 3: 125x168 MediaBox with 10mm inset CropBox -> effective 105x148
      const p3 = doc.addPage([125 * mmToPt, 168 * mmToPt]);
      p3.setCropBox(10 * mmToPt, 10 * mmToPt, 105 * mmToPt, 148 * mmToPt);
      const bytes = await doc.save();
      const file = new File([bytes], '04_multipage_mixed_sizes_rotations.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      const modal = document.getElementById('importCropModal');
      if (modal) modal.classList.add('hidden');
      const pages = State.pdfPages || [];
      const p1Ok = pages[0] && Math.abs(pages[0].widthMm - 90) < 0.5 && Math.abs(pages[0].heightMm - 50) < 0.5;
      const p2Ok = pages[1] && pages[1].sourceRotation === 90 && Math.abs(pages[1].widthMm - 50) < 0.5 && Math.abs(pages[1].heightMm - 90) < 0.5;
      const p3Ok = pages[2] && Math.abs(pages[2].widthMm - 105) < 0.5 && Math.abs(pages[2].heightMm - 148) < 0.5;
      // Also test Step & Repeat + Auto-Fit Max on SRA3 (320x450) with this mixed-size PDF
      State.sheetPreset = 'SRA3';
      State.sheetWidth = 320;
      State.sheetHeight = 450;
      State.mode = 'step_repeat';
      State.impositionMode = 'step_repeat';
      if (window.state) { state.mode = 'step_repeat'; state.impositionMode = 'step_repeat'; }
      const selMode = document.getElementById('selectMode');
      if (selMode) selMode.value = 'step_repeat';
      document.getElementById('btnAutoFitMax')?.click();
      const s1Slots = (typeof window.getActiveSheetSlots === 'function' ? window.getActiveSheetSlots() : []);
      const stepRepeatOk = !State.hasMixedSizes && s1Slots.length > 4 && s1Slots.length === State.cols * State.rows && s1Slots.every(s => s.page === 1);
      return { ok: pages.length === 3 && p1Ok && p2Ok && p3Ok && stepRepeatOk, count: pages.length, s1Count: s1Slots.length };
    });
    record('Multi-Page Rotate & CropBox Import', multiPageRotCheck.ok, `pages=${multiPageRotCheck.count}, stepRepeatS1=${multiPageRotCheck.s1Count}`);

    // 5e3. Repeat Set (All pages on 1 sheet) + Auto-Fit Max on 4-page uniform & mixed-size PDFs
    const repeatSetCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const checkNoOverlap = (slots) => {
        for (let i = 0; i < slots.length; i++) {
          for (let j = i + 1; j < slots.length; j++) {
            const a = slots[i], b = slots[j];
            const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
            const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
            if (ox > 0.2 && oy > 0.2) return false;
          }
        }
        return true;
      };
      // A) 4-page mixed-size PDF (90x50, 50x90, 105x148, 85x55) on SRA3 (320x450) with 5mm margins, 2mm bleed/gutter, OPOS OFF -> must pack 4 full sets (16 items)
      const docM = await PDFLib.PDFDocument.create();
      [[90, 50], [50, 90], [105, 148], [85, 55]].forEach(([w, h]) => {
        const pg = docM.addPage([w * mmToPt, h * mmToPt]);
        pg.drawRectangle({ x: 2, y: 2, width: w * mmToPt - 4, height: h * mmToPt - 4, color: PDFLib.rgb(0.2, 0.4, 0.8) });
      });
      const fileM = new File([await docM.save()], 'mixed4.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([fileM]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.marginTop = 5; State.marginBottom = 5; State.marginSide = 5; State.marginLeft = 5; State.marginRight = 5;
      if (State.margins) { State.margins.top = 5; State.margins.bottom = 5; State.margins.left = 5; State.margins.right = 5; }
      State.bleedMm = 2; State.bleedArtwork = true; State.gutterX = 2; State.gutterY = 2;
      State.cropMarks = true; State.cropLength = 5; State.cropOffset = 2;
      State.cutContourEnabled = false; State.plotterMarks = true;
      const chkCrops = document.getElementById('checkCropMarks'); if (chkCrops) chkCrops.checked = true;
      const gXEl = document.getElementById('gutterX'); if (gXEl) gXEl.value = '2';
      const gYEl = document.getElementById('gutterY'); if (gYEl) gYEl.value = '2';
      const mTEl = document.getElementById('inputMarginTop'); if (mTEl) mTEl.value = '5';
      const mSEl = document.getElementById('inputMarginSide'); if (mSEl) mSEl.value = '5';
      State.mode = 'repeat_set'; State.impositionMode = 'repeat_set';
      if (window.state) { state.mode = 'repeat_set'; state.impositionMode = 'repeat_set'; }
      const selMode = document.getElementById('impositionMode');
      if (selMode) selMode.value = 'repeat_set';
      document.getElementById('btnAutoFitMax')?.click();
      const mixedSlots = typeof window.getActiveSheetSlots === 'function' ? window.getActiveSheetSlots() : [];
      // With Crop Marks ON (5mm len + 2mm offset = 7mm reach), every item must stay within [7..313] x [7..443]
      const inBounds = mixedSlots.every(s => s.x >= 6.95 && s.y >= 6.95 && s.x + s.width <= 313.05 && s.y + s.height <= 443.05);
      // Verify strictly guillotine-cuttable horizontal rows (every item shares exact row top y, and consecutive rows never overlap in Y)
      const rowMap = new Map();
      mixedSlots.forEach(s => {
        const yKey = Math.round(s.y * 10);
        if (!rowMap.has(yKey)) rowMap.set(yKey, { minY: s.y, maxY: s.y + s.height });
        else rowMap.get(yKey).maxY = Math.max(rowMap.get(yKey).maxY, s.y + s.height);
      });
      const sortedRows = Array.from(rowMap.values()).sort((a, b) => a.minY - b.minY);
      let guillotineRowsOk = sortedRows.length >= 2;
      for (let i = 1; i < sortedRows.length; i++) {
        if (sortedRows[i].minY < sortedRows[i - 1].maxY - 0.05) guillotineRowsOk = false;
      }
      // Verify Guillotine Cuts, Outer Perimeter, and CMYK Color Bar render cleanly in preview & PDF export
      State.cmykBars = true;
      const chkCmyk = document.getElementById('checkCmykBars'); if (chkCmyk) chkCmyk.checked = true;
      const chkMin = document.getElementById('checkMinimalCrops');
      const chkGuil = document.getElementById('chkIndividualMarks');
      if (chkMin) chkMin.checked = true;
      if (chkGuil) chkGuil.checked = false;
      if (typeof renderImpositionCanvas === 'function') renderImpositionCanvas();
      if (chkMin) chkMin.checked = false;
      if (chkGuil) chkGuil.checked = true;
      if (typeof renderImpositionCanvas === 'function') renderImpositionCanvas();
      let marksPdfOk = false;
      const origDl2 = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { marksPdfOk = Boolean(blob && blob.size > 500); };
      try { await window.downloadImpositionPDF(); } finally { window.triggerRealDownload = origDl2; State.cmykBars = false; if (chkCmyk) chkCmyk.checked = false; }

      const statusModeText = document.getElementById('statusModeLabel')?.textContent || '';
      const mixedOk = mixedSlots.length === 16 && checkNoOverlap(mixedSlots) && inBounds && guillotineRowsOk && marksPdfOk && statusModeText.includes('REPEAT SET');

      // C) Opaque solid rect at offset=0 -> exact 4-corner rect (zero distortion)
      const rc = document.createElement('canvas');
      rc.width = 200; rc.height = 120;
      const rcx = rc.getContext('2d');
      rcx.fillStyle = '#1e3a8a';
      rcx.fillRect(0, 0, 200, 120);
      const rPts = window.traceAlphaContour(rc, { page: 1, offsetMm: 0, widthMm: 90, heightMm: 50 });
      const opaqueRectOk = Boolean(rPts && rPts.length === 4 && Math.abs(rPts[0].x) < 0.001 && Math.abs(rPts[1].x - 1) < 0.001);

      // B) 4-page uniform 90x50 PDF on SRA3 (320x450)
      const docU = await PDFLib.PDFDocument.create();
      for (let i = 0; i < 4; i++) docU.addPage([90 * mmToPt, 50 * mmToPt]);
      const fileU = new File([await docU.save()], 'uniform4.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([fileU]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.mode = 'repeat_set'; State.impositionMode = 'repeat_set';
      if (window.state) { state.mode = 'repeat_set'; state.impositionMode = 'repeat_set'; }
      if (selMode) selMode.value = 'repeat_set';
      document.getElementById('btnAutoFitMax')?.click();
      const uniSlots = typeof window.getActiveSheetSlots === 'function' ? window.getActiveSheetSlots() : [];
      const uniOk = uniSlots.length > 4 && uniSlots.length % 4 === 0 && checkNoOverlap(uniSlots);

      return { ok: mixedOk && uniOk && opaqueRectOk, mixedCount: mixedSlots.length, uniCount: uniSlots.length, opaqueRectPts: rPts?.length || 0, gOk: guillotineRowsOk, mOk: marksPdfOk, bOk: inBounds };
    });
    record('Repeat Set + Auto-Fit Max', repeatSetCheck.ok, `mixed=${repeatSetCheck.mixedCount}, uniform=${repeatSetCheck.uniCount}, opaqueRectPts=${repeatSetCheck.opaqueRectPts}, gOk=${repeatSetCheck.gOk}, mOk=${repeatSetCheck.mOk}, bOk=${repeatSetCheck.bOk}`);

    // 5e4. Combined 1-Page PDF export: /Rotate 90 P.2 full scale + per-page alpha CutContour on P.4
    const combinedPdfCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const doc = await PDFLib.PDFDocument.create();
      // P1: 90x50 opaque rect
      const p1 = doc.addPage([90 * mmToPt, 50 * mmToPt]);
      p1.drawRectangle({ x: 0, y: 0, width: 90 * mmToPt, height: 50 * mmToPt, color: PDFLib.rgb(0.1, 0.2, 0.6) });
      // P2: 90x50 raw with /Rotate 90 (effective 50x90 portrait)
      const p2 = doc.addPage([90 * mmToPt, 50 * mmToPt]);
      p2.setRotation(PDFLib.degrees(90));
      p2.drawRectangle({ x: 0, y: 0, width: 90 * mmToPt, height: 50 * mmToPt, color: PDFLib.rgb(0.1, 0.6, 0.2) });
      // P3: 105x148 opaque rect
      const p3 = doc.addPage([105 * mmToPt, 148 * mmToPt]);
      p3.drawRectangle({ x: 0, y: 0, width: 105 * mmToPt, height: 148 * mmToPt, color: PDFLib.rgb(0.6, 0.2, 0.1) });
      // P4: 85x55 transparent background with centered red circle
      const p4 = doc.addPage([85 * mmToPt, 55 * mmToPt]);
      p4.drawCircle({ x: 42.5 * mmToPt, y: 27.5 * mmToPt, size: 18 * mmToPt, color: PDFLib.rgb(0.9, 0.1, 0.1) });

      const file = new File([await doc.save()], '04_multipage_mixed_sizes_rotations.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.bleedMm = 0; State.gutterX = 2; State.gutterY = 2;
      State.mode = 'repeat_set'; State.impositionMode = 'repeat_set';
      if (window.state) { state.mode = 'repeat_set'; state.impositionMode = 'repeat_set'; }
      State.cutContourEnabled = true; State.contourMode = 'shape'; State.cutOffsetMm = 1;
      State.cutExportMode = 'combined';
      const selExport = document.getElementById('selectCutExportMode');
      if (selExport) selExport.value = 'combined';
      const selContour = document.getElementById('selectContourMode');
      if (selContour) selContour.value = 'shape';
      if (typeof recalculateImposition === 'function') recalculateImposition();

      // Spy on PDFPage.prototype.drawPage to verify P2 scale is ~1.0 (not ~0.555 squished strip)
      const origDrawPage = PDFLib.PDFPage.prototype.drawPage;
      let minScaleSeen = Infinity;
      PDFLib.PDFPage.prototype.drawPage = function(emb, opts) {
        if (opts && typeof opts.xScale === 'number') minScaleSeen = Math.min(minScaleSeen, opts.xScale);
        return origDrawPage.call(this, emb, opts);
      };

      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFPage.prototype.drawPage = origDrawPage;
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.cutExportMode = '2page';
        if (selExport) selExport.value = '2page';
      }
      if (!capturedBlob) return { ok: false, reason: 'no blob' };
      const buf = await capturedBlob.arrayBuffer();
      const outDoc = await PDFLib.PDFDocument.load(buf);
      const pg = outDoc.getPages()[0];
      const contents = pg.node.Contents();
      const streams = typeof contents.asArray === 'function'
        ? contents.asArray().map(ref => outDoc.context.lookup(ref))
        : [outDoc.context.lookup(contents)];
      const csStr = (await Promise.all(streams.map(async (s) => {
        if (!s) return '';
        const raw = typeof s.getContents === 'function' ? s.getContents() : s.contents;
        if (!raw) return '';
        const filter = s.dict && typeof s.dict.get === 'function' ? String(s.dict.get(PDFLib.PDFName.of('Filter')) || '') : '';
        if (filter.includes('FlateDecode') && typeof DecompressionStream !== 'undefined') {
          const ds = new DecompressionStream('deflate');
          const decomp = await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer();
          return new TextDecoder('latin1').decode(decomp);
        }
        return new TextDecoder('latin1').decode(raw);
      }))).join('\n');
      const hasSpot = csStr.includes('/CS_CutContour CS') && csStr.includes('1 SCN');
      const bezierCount = (csStr.match(/\sc\b/g) || []).length;
      return {
        ok: hasSpot && bezierCount >= 12 && minScaleSeen >= 0.95,
        minScale: Number.isFinite(minScaleSeen) ? +minScaleSeen.toFixed(3) : 0,
        bezierCount
      };
    });
    record('Combined PDF Rotate & Per-Page CutContour', combinedPdfCheck.ok, `minScale=${combinedPdfCheck.minScale}, bezierCurves=${combinedPdfCheck.bezierCount}`);

    // 5e5. White-Box Trap EDT Auto-Bleed (bleed canvas + PDF export + box-mode safety guard)
    const whiteBoxBleedCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 70, hMm = 70, bleedMm = 2;

      // Part A: Direct buildAutoBleedCanvas check on 70x70mm (280x280px, 4px/mm) white-box trap canvas
      const pxPerMm = 4;
      const cw = wMm * pxPerMm, ch = hMm * pxPerMm;
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const cctx = c.getContext('2d');
      cctx.fillStyle = '#ffffff';
      cctx.fillRect(0, 0, cw, ch);
      cctx.beginPath();
      cctx.arc(cw / 2, ch / 2, 22 * pxPerMm, 0, Math.PI * 2);
      cctx.fillStyle = '#ffffff';
      cctx.fill();
      cctx.lineWidth = 3 * pxPerMm; // outer edge at r = 23.5 mm = 94 px
      cctx.strokeStyle = '#000000';
      cctx.stroke();

      State.cutContourEnabled = true;
      State.contourMode = 'shape';
      State.autoBleed = true;
      State.bleedArtwork = true;
      State.bleedMm = bleedMm;
      State.cutOffsetMm = 0;

      const bleedEdges = { top: bleedMm, right: bleedMm, bottom: bleedMm, left: bleedMm };
      const bcShape = window.buildAutoBleedCanvas(c, bleedEdges, wMm, hMm, true, 777, true);
      if (!bcShape) return { ok: false, reason: 'no bleed canvas' };
      const bctx = bcShape.getContext('2d');
      const bcx = Math.round(bcShape.width / 2);
      const bcy = Math.round(bcShape.height / 2);
      // Sample 1 mm outside the circle outer edge (r = 23.5 + 1.0 = 24.5 mm)
      const sampleDistPx = Math.round((24.5 / (wMm + bleedMm * 2)) * bcShape.width);
      const pShape = bctx.getImageData(bcx + sampleDistPx, bcy, 1, 1).data;
      const shapeIsBlackBleed = pShape[0] < 40 && pShape[1] < 40 && pShape[2] < 40 && pShape[3] > 240;

      // Seam check: scan pixels right ON the original boundary (0px to +1mm outside, at 0° & 45° anti-aliased edge)
      const edgeStartPx = Math.floor((23.0 / (wMm + bleedMm * 2)) * bcShape.width);
      const edgeEndPx = Math.ceil((24.5 / (wMm + bleedMm * 2)) * bcShape.width);
      let maxCanvasEdgeLuma = 0;
      for (const ang of [0, Math.PI / 4, Math.PI / 2]) {
        const ca = Math.cos(ang), sa = Math.sin(ang);
        for (let r = edgeStartPx; r <= edgeEndPx; r++) {
          const d = bctx.getImageData(Math.round(bcx + r * ca), Math.round(bcy + r * sa), 1, 1).data;
          const luma = 0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2];
          if (luma > maxCanvasEdgeLuma) maxCanvasEdgeLuma = luma;
        }
      }
      const noCanvasHalo = maxCanvasEdgeLuma < 80;

      // Safety guard: box mode must NOT strip white background
      State.contourMode = 'box';
      const bcBox = window.buildAutoBleedCanvas(c, bleedEdges, wMm, hMm, false, 778, true);
      const bxCtx = bcBox.getContext('2d');
      const pBox = bxCtx.getImageData(Math.round(bcBox.width / 2) + sampleDistPx, Math.round(bcBox.height / 2), 1, 1).data;
      const boxStaysWhite = pBox[0] > 240 && pBox[1] > 240 && pBox[2] > 240 && pBox[3] > 240;

      // Part B: Full PDF import + PDF export with white-box trap PDF
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([wMm * mmToPt, hMm * mmToPt]);
      pg.drawRectangle({ x: 0, y: 0, width: wMm * mmToPt, height: hMm * mmToPt, color: PDFLib.rgb(1, 1, 1) });
      pg.drawCircle({
        x: (wMm / 2) * mmToPt, y: (hMm / 2) * mmToPt,
        size: 22 * mmToPt,
        color: PDFLib.rgb(1, 1, 1),
        borderColor: PDFLib.rgb(0, 0, 0),
        borderWidth: 3 * mmToPt
      });
      const pdfFile = new File([await doc.save()], '05_vector_white_box_trap.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([pdfFile]);
      document.getElementById('importCropModal')?.classList.add('hidden');

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.bleedMm = bleedMm; State.gutterX = 6; State.gutterY = 6;
      State.autoBleed = true; State.bleedArtwork = true;
      State.cutContourEnabled = true; State.contourMode = 'shape'; State.cutOffsetMm = 0;
      State.cutExportMode = 'combined';
      const selContour = document.getElementById('selectContourMode');
      if (selContour) selContour.value = 'shape';
      const selExport = document.getElementById('selectCutExportMode');
      if (selExport) selExport.value = 'combined';
      if (typeof recalculateImposition === 'function') recalculateImposition();

      const embeddedPngs = [];
      let drawPageCalls = 0;
      const origEmbedPng = PDFLib.PDFDocument.prototype.embedPng;
      const origDrawPage = PDFLib.PDFPage.prototype.drawPage;
      PDFLib.PDFDocument.prototype.embedPng = function(bytes) {
        embeddedPngs.push(bytes);
        return origEmbedPng.call(this, bytes);
      };
      PDFLib.PDFPage.prototype.drawPage = function(emb, opts) {
        drawPageCalls++;
        return origDrawPage.call(this, emb, opts);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFDocument.prototype.embedPng = origEmbedPng;
        PDFLib.PDFPage.prototype.drawPage = origDrawPage;
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.cutExportMode = '2page';
        if (selExport) selExport.value = '2page';
      }

      let pdfIsBlackBleed = false;
      let pdfSample = null;
      let maxPdfEdgeLuma = 999;
      if (embeddedPngs.length > 0) {
        const pngBlob = new Blob([embeddedPngs[0]], { type: 'image/png' });
        const bmp = await createImageBitmap(pngBlob);
        const pc = document.createElement('canvas');
        pc.width = bmp.width; pc.height = bmp.height;
        const pctx = pc.getContext('2d');
        pctx.drawImage(bmp, 0, 0);
        const pcx = Math.round(pc.width / 2);
        const pcy = Math.round(pc.height / 2);
        const pDist = Math.round((24.5 / (wMm + bleedMm * 2)) * pc.width);
        const px = pctx.getImageData(pcx + pDist, pcy, 1, 1).data;
        pdfSample = [px[0], px[1], px[2], px[3]];
        pdfIsBlackBleed = px[0] < 40 && px[1] < 40 && px[2] < 40 && px[3] > 240;
        const pStart = Math.floor((23.0 / (wMm + bleedMm * 2)) * pc.width);
        const pEnd = Math.ceil((24.5 / (wMm + bleedMm * 2)) * pc.width);
        maxPdfEdgeLuma = 0;
        for (const ang of [0, Math.PI / 4, Math.PI / 2]) {
          const ca = Math.cos(ang), sa = Math.sin(ang);
          for (let r = pStart; r <= pEnd; r++) {
            const d = pctx.getImageData(Math.round(pcx + r * ca), Math.round(pcy + r * sa), 1, 1).data;
            const luma = 0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2];
            if (luma > maxPdfEdgeLuma) maxPdfEdgeLuma = luma;
          }
        }
      }

      return {
        ok: shapeIsBlackBleed && noCanvasHalo && boxStaysWhite && !!capturedBlob && pdfIsBlackBleed && maxPdfEdgeLuma < 80 && drawPageCalls === 0,
        shapeRgb: [pShape[0], pShape[1], pShape[2]],
        boxRgb: [pBox[0], pBox[1], pBox[2]],
        pdfSample,
        maxCanvasEdgeLuma: +maxCanvasEdgeLuma.toFixed(1),
        maxPdfEdgeLuma: +maxPdfEdgeLuma.toFixed(1),
        drawPageCalls
      };
    });
    record('White-Box Trap EDT Auto-Bleed', whiteBoxBleedCheck.ok, `shapeRgb=${JSON.stringify(whiteBoxBleedCheck.shapeRgb)}, boxRgb=${JSON.stringify(whiteBoxBleedCheck.boxRgb)}, pdfSample=${JSON.stringify(whiteBoxBleedCheck.pdfSample)}, edgeLuma=${whiteBoxBleedCheck.maxCanvasEdgeLuma}/${whiteBoxBleedCheck.maxPdfEdgeLuma}, drawPageCalls=${whiteBoxBleedCheck.drawPageCalls}`);

    // 5e6. Circular CutContour Seam Continuity & Radial Accuracy (4-node exact Bezier circle)
    const circleCurveCheck = await page.evaluate(() => {
      const wMm = 70, hMm = 70, pxPerMm = 6;
      const c = document.createElement('canvas');
      c.width = wMm * pxPerMm; c.height = hMm * pxPerMm;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.beginPath();
      ctx.arc(c.width / 2, c.height / 2, 22 * pxPerMm, 0, Math.PI * 2);
      ctx.fillStyle = '#111111';
      ctx.fill();

      const pts = window.traceAlphaContour(c, { page: 1, offsetMm: 1, widthMm: wMm, heightMm: hMm });
      if (!pts || !Array.isArray(pts.bezierSegments) || pts.bezierSegments.length !== 4) {
        return { ok: false, segs: pts?.bezierSegments?.length || 0 };
      }
      const segs = pts.bezierSegments;
      const cx = pts.circleMm ? pts.circleMm.cx : wMm / 2;
      const cy = pts.circleMm ? pts.circleMm.cy : hMm / 2;
      const expectedR = 23; // 22mm + 1mm offset
      const actualR = pts.circleMm ? pts.circleMm.r : 0;

      // Evaluate 25 samples per Bezier segment in mm space and measure max radial deviation
      let maxRadDevMm = 0;
      for (let i = 0; i < segs.length; i++) {
        const prevEnd = segs[(i - 1 + segs.length) % segs.length];
        const s = segs[i];
        const x0 = prevEnd.x * wMm, y0 = prevEnd.y * hMm;
        const x1 = s.cp1x * wMm, y1 = s.cp1y * hMm;
        const x2 = s.cp2x * wMm, y2 = s.cp2y * hMm;
        const x3 = s.x * wMm, y3 = s.y * hMm;
        for (let k = 0; k <= 25; k++) {
          const t = k / 25, mt = 1 - t;
          const bx = mt*mt*mt*x0 + 3*mt*mt*t*x1 + 3*mt*t*t*x2 + t*t*t*x3;
          const by = mt*mt*mt*y0 + 3*mt*mt*t*y1 + 3*mt*t*t*y2 + t*t*t*y3;
          const dev = Math.abs(Math.hypot(bx - cx, by - cy) - actualR);
          if (dev > maxRadDevMm) maxRadDevMm = dev;
        }
      }

      // Check C1 tangent continuity across the 3 o'clock seam (segs[3] incoming vs segs[0] outgoing)
      const sLast = segs[segs.length - 1];
      const sFirst = segs[0];
      const inTx = (sLast.x - sLast.cp2x) * wMm, inTy = (sLast.y - sLast.cp2y) * hMm;
      const outTx = (sFirst.cp1x - sLast.x) * wMm, outTy = (sFirst.cp1y - sLast.y) * hMm;
      const seamDot = (inTx * outTx + inTy * outTy) / ((Math.hypot(inTx, inTy) * Math.hypot(outTx, outTy)) || 1);

      return {
        ok: Boolean(pts.isExactCircle) && segs.length === 4 && maxRadDevMm < 0.1 && seamDot > 0.9999 && Math.abs(actualR - expectedR) < 0.4,
        segs: segs.length,
        maxRadDevMm: +maxRadDevMm.toFixed(4),
        seamDot: +seamDot.toFixed(6),
        rMm: +actualR.toFixed(2)
      };
    });
    record('Circular CutContour Seam & Accuracy', circleCurveCheck.ok, `segs=${circleCurveCheck.segs}, maxRadDev=${circleCurveCheck.maxRadDevMm}mm, seamDot=${circleCurveCheck.seamDot}, r=${circleCurveCheck.rMm}mm`);

    // 5e7. Non-Zero MediaBox True-Alpha PDF: Canvas Preview & PDF Export Bleed Parity at +2mm Contour Offset + 2mm Bleed
    const alphaParityCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 70, hMm = 70, ox = 100, oy = 100;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([ox + wMm * mmToPt, oy + hMm * mmToPt]);
      pg.setMediaBox(ox, oy, wMm * mmToPt, hMm * mmToPt);
      pg.setCropBox(ox, oy, wMm * mmToPt, hMm * mmToPt);
      pg.drawCircle({
        x: ox + (wMm / 2) * mmToPt,
        y: oy + (hMm / 2) * mmToPt,
        size: 20 * mmToPt,
        color: PDFLib.rgb(0.86, 0.15, 0.15)
      });
      const file = new File([await doc.save()], '06_vector_nonzero_mediabox_alpha.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      if (!State.pageRenderCache[1] && typeof _executeRenderPdfPage === 'function') {
        await _executeRenderPdfPage(1);
      }

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.bleedMm = 2; State.gutterX = 8; State.gutterY = 8;
      State.autoBleed = true; State.bleedArtwork = true;
      State.cutContourEnabled = true; State.contourMode = 'shape'; State.cutOffsetMm = 2;
      State.cutExportMode = 'combined';
      const selContour = document.getElementById('selectContourMode');
      if (selContour) selContour.value = 'shape';
      const selExport = document.getElementById('selectCutExportMode');
      if (selExport) selExport.value = 'combined';
      if (typeof recalculateImposition === 'function') recalculateImposition();

      // Part A: Canvas Preview drawImposedPage pixel sample at r = 20 + 2 (cutOffset) + 1 = 23 mm
      const mmToPx = 4;
      const padMm = 6;
      const prevC = document.createElement('canvas');
      prevC.width = (wMm + padMm * 2) * mmToPx;
      prevC.height = (hMm + padMm * 2) * mmToPx;
      const pCtx = prevC.getContext('2d');
      drawImposedPage(pCtx, padMm * mmToPx, padMm * mmToPx, wMm * mmToPx, hMm * mmToPx, 1, { top: 2, right: 2, bottom: 2, left: 2 }, mmToPx, 0, false);
      const pcx = Math.round((padMm + wMm / 2) * mmToPx);
      const pcy = Math.round((padMm + hMm / 2) * mmToPx);
      const sampleAt23 = pCtx.getImageData(pcx + Math.round(23 * mmToPx), pcy, 1, 1).data;
      const previewHasRedBleed = sampleAt23[0] > 160 && sampleAt23[1] < 80 && sampleAt23[2] < 80 && sampleAt23[3] > 240;

      // Part B: Cache invalidation when cutOffsetMm drops to 0 (23mm is > 20 + 2, so must be clear)
      State.cutOffsetMm = 0;
      pCtx.clearRect(0, 0, prevC.width, prevC.height);
      drawImposedPage(pCtx, padMm * mmToPx, padMm * mmToPx, wMm * mmToPx, hMm * mmToPx, 1, { top: 2, right: 2, bottom: 2, left: 2 }, mmToPx, 0, false);
      const sampleAt23Off0 = pCtx.getImageData(pcx + Math.round(23 * mmToPx), pcy, 1, 1).data;
      const cacheUpdated = sampleAt23Off0[3] < 40;

      // Part C: PDF Export parity at cutOffsetMm = +2
      State.cutOffsetMm = 2;
      const embeddedPngs = [];
      const origEmbedPng = PDFLib.PDFDocument.prototype.embedPng;
      PDFLib.PDFDocument.prototype.embedPng = function(bytes) {
        embeddedPngs.push(bytes);
        return origEmbedPng.call(this, bytes);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFDocument.prototype.embedPng = origEmbedPng;
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.cutOffsetMm = 0;
        State.cutExportMode = '2page';
        if (selExport) selExport.value = '2page';
      }

      let pdfHasRedBleed = false;
      let pdfRgb = null;
      if (embeddedPngs.length > 0) {
        const bmp = await createImageBitmap(new Blob([embeddedPngs[0]], { type: 'image/png' }));
        const ec = document.createElement('canvas');
        ec.width = bmp.width; ec.height = bmp.height;
        const ectx = ec.getContext('2d');
        ectx.drawImage(bmp, 0, 0);
        // Total canvas spans wMm + 2 * (bleedMm + cutOffsetMm) = 70 + 8 = 78 mm
        const totalMm = wMm + 8;
        const ecx = Math.round(ec.width / 2);
        const ecy = Math.round(ec.height / 2);
        const px = ectx.getImageData(ecx + Math.round((23 / totalMm) * ec.width), ecy, 1, 1).data;
        pdfRgb = [px[0], px[1], px[2], px[3]];
        pdfHasRedBleed = px[0] > 160 && px[1] < 80 && px[2] < 80 && px[3] > 240;
      }

      return {
        ok: previewHasRedBleed && cacheUpdated && !!capturedBlob && pdfHasRedBleed,
        previewRgb: [sampleAt23[0], sampleAt23[1], sampleAt23[2], sampleAt23[3]],
        off0Alpha: sampleAt23Off0[3],
        pdfRgb
      };
    });
    record('Alpha PDF Preview & Export Bleed Parity', alphaParityCheck.ok, `previewRgb=${JSON.stringify(alphaParityCheck.previewRgb)}, off0Alpha=${alphaParityCheck.off0Alpha}, pdfRgb=${JSON.stringify(alphaParityCheck.pdfRgb)}`);

    // 5e8. Plotter Mark OPOS Safe Zone (20x20mm sticker on SRA3, Auto-Fit Max + Toggle Collision Prevention + PDF Export)
    const oposSafeCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 20, hMm = 20;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([wMm * mmToPt, hMm * mmToPt]);
      pg.drawCircle({ x: 10 * mmToPt, y: 10 * mmToPt, size: 8 * mmToPt, color: PDFLib.rgb(0.1, 0.5, 0.9) });
      const file = new File([await doc.save()], '07_tiny_sticker_20x20mm.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.marginTop = 5; State.marginBottom = 5; State.marginSide = 5;
      if (State.margins) { State.margins.top = 5; State.margins.bottom = 5; State.margins.left = 5; State.margins.right = 5; }
      State.bleedMm = 2; State.gutterX = 4; State.gutterY = 4;
      const gxEl = document.getElementById('gutterX') || document.getElementById('inputGutterX');
      const gyEl = document.getElementById('gutterY') || document.getElementById('inputGutterY');
      if (gxEl) gxEl.value = 4;
      if (gyEl) gyEl.value = 4;
      State.autoBleed = true; State.bleedArtwork = true;
      State.cutContourEnabled = true; State.contourMode = 'shape'; State.cutOffsetMm = 0;
      State.plotterMarks = true; State.plotterMarkStyle = 'dots';
      State.plotterMarkSizeMm = 4; State.plotterMarkOffsetMm = 8;

      const measureClearance = () => {
        const slots = window.getActiveSheetSlots ? window.getActiveSheetSlots() : State.slots;
        if (!slots || slots.length === 0) return -999;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const s of slots) {
          minX = Math.min(minX, s.x - State.bleedMm);
          minY = Math.min(minY, s.y - State.bleedMm);
          maxX = Math.max(maxX, s.x + s.width + State.bleedMm);
          maxY = Math.max(maxY, s.y + s.height + State.bleedMm);
        }
        const markInner = State.plotterMarkOffsetMm + State.plotterMarkSizeMm; // 8 + 4 = 12mm
        const clearL = minX - markInner;
        const clearT = minY - markInner;
        const clearR = (State.sheetWidth - markInner) - maxX;
        const clearB = (State.sheetHeight - markInner) - maxY;
        return Math.min(clearL, clearT, clearR, clearB);
      };

      // Case 1: Auto-Fit Max with Plotter Marks ON
      window.resetAndCleanImposition();
      const clearAutoFit = measureClearance();
      const colsOn = State.cols, rowsOn = State.rows;

      // Case 2: Toggle Plotter Marks OFF -> Auto-Fit Max (raw 5mm margins) -> Toggle ON -> auto-clamp
      const chkPM = document.getElementById('checkPlotterMarks');
      if (chkPM) { chkPM.checked = false; chkPM.dispatchEvent(new Event('change')); }
      else { State.plotterMarks = false; }
      window.resetAndCleanImposition();
      const colsOff = State.cols, rowsOff = State.rows;
      if (chkPM) { chkPM.checked = true; chkPM.dispatchEvent(new Event('change')); }
      else { State.plotterMarks = true; window.enforcePlotterSafeGrid(); }
      const clearAfterToggle = measureClearance();
      const colsAfterToggle = State.cols, rowsAfterToggle = State.rows;

      // Case 3: Verify PDF Export succeeds with Plotter Marks ON & clean clearance
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
      }

      return {
        ok: clearAutoFit >= 3 && clearAfterToggle >= 3 && colsOff > colsOn && colsAfterToggle <= colsOn && rowsAfterToggle <= rowsOn && !!capturedBlob,
        clearAutoFit: +clearAutoFit.toFixed(2),
        clearAfterToggle: +clearAfterToggle.toFixed(2),
        gridOn: `${colsOn}x${rowsOn}`,
        gridOff: `${colsOff}x${rowsOff}`,
        gridToggle: `${colsAfterToggle}x${rowsAfterToggle}`
      };
    });
    record('Plotter Mark OPOS Safe Zone', oposSafeCheck.ok, `clear=${oposSafeCheck.clearAutoFit}/${oposSafeCheck.clearAfterToggle}mm, gridOn=${oposSafeCheck.gridOn}, gridOff=${oposSafeCheck.gridOff}, afterToggle=${oposSafeCheck.gridToggle}`);

    // 5e9. 1-Page Sheetwise Duplex (identical Front/Back, sheet-relative mirroring + Back Offset X/Y, 2-page PDF export)
    const singleDuplexCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 90, hMm = 50;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([wMm * mmToPt, hMm * mmToPt]);
      pg.drawRectangle({ x: 4, y: 4, width: wMm * mmToPt - 8, height: hMm * mmToPt - 8, color: PDFLib.rgb(0.2, 0.35, 0.7) });
      const file = new File([await doc.save()], '08_single_page_duplex_card.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.autoCenter = false;
      if (State.margins) { State.margins.centerOnSheet = false; State.margins.left = 10; State.margins.right = 10; State.margins.top = 10; State.margins.bottom = 10; }
      const chkCenter = document.getElementById('checkAutoCenter');
      if (chkCenter) chkCenter.checked = false;
      State.marginSide = 10; State.marginTop = 10; State.marginBottom = 10;
      State.cols = 2; State.rows = 2; State.gutterX = 4; State.gutterY = 4;
      State.bleedMm = 0; State.autoBleed = false; State.cutContourEnabled = false;
      State.mode = 'step_repeat'; State.impositionMode = 'step_repeat';
      if (window.state) { state.mode = 'step_repeat'; state.impositionMode = 'step_repeat'; }
      State.printStyle = 'sheetwise';
      State.backOffsetX = 1.5;
      State.backOffsetY = -0.5;
      const selStyle = document.getElementById('selectPrintStyle');
      if (selStyle) { selStyle.value = 'sheetwise'; selStyle.dispatchEvent(new Event('change')); }
      else { recalculateImposition(); updateSideButtonsUI(); }

      const backBtn = document.getElementById('btnSideBack');
      const backBtnEnabled = Boolean(backBtn && !backBtn.disabled);
      const frontSlots = (State.slots || []).filter(s => (s.side || 'front') === 'front');
      const backSlots = (State.slots || []).filter(s => s.side === 'back');

      // Switch to Back view and check active slots
      if (backBtn) backBtn.click();
      const activeBackSlots = window.getActiveSheetSlots ? window.getActiveSheetSlots() : backSlots;

      // Verify exact sheet-relative mirroring + Back Offset X/Y on every slot
      let maxMirrorErr = 0;
      for (let i = 0; i < Math.min(frontSlots.length, backSlots.length); i++) {
        const fs = frontSlots[i], bs = backSlots[i];
        const expX = State.sheetWidth - fs.x - fs.width + 1.5;
        const expY = fs.y - 0.5;
        maxMirrorErr = Math.max(maxMirrorErr, Math.abs(bs.x - expX), Math.abs(bs.y - expY));
      }
      const allBackPage1 = backSlots.length > 0 && backSlots.every(s => s.page === 1);

      // Export PDF and capture drawPage coordinates per page
      const drawnByPage = new Map();
      const origDrawPage = PDFLib.PDFPage.prototype.drawPage;
      PDFLib.PDFPage.prototype.drawPage = function(emb, opts) {
        if (!drawnByPage.has(this)) drawnByPage.set(this, []);
        drawnByPage.get(this).push({ x: opts?.x || 0, y: opts?.y || 0 });
        return origDrawPage.call(this, emb, opts);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFPage.prototype.drawPage = origDrawPage;
        window.triggerRealDownload = origDl;
        State.backOffsetX = 0; State.backOffsetY = 0;
        State.autoCenter = true;
        if (State.margins) State.margins.centerOnSheet = true;
        if (chkCenter) chkCenter.checked = true;
        State.printStyle = 'single'; State.currentSide = 'front';
        if (window.state) window.state.currentSide = 'front';
      }

      let pdfPageCount = 0;
      let pdfBackXMatch = false;
      if (capturedBlob) {
        const outDoc = await PDFLib.PDFDocument.load(await capturedBlob.arrayBuffer());
        pdfPageCount = outDoc.getPageCount();
        const pageEntries = Array.from(drawnByPage.values());
        if (pageEntries.length === 2 && pageEntries[0].length === 4 && pageEntries[1].length === 4) {
          const fMinXPt = Math.min(...pageEntries[0].map(p => p.x));
          const bMaxXPt = Math.max(...pageEntries[1].map(p => p.x));
          // Front left-most slot at x=10mm -> Back mirrored right-most slot at x = 320 - 10 - 90 + 1.5 = 221.5mm
          const expBackMaxXPt = (320 - (fMinXPt / mmToPt) - wMm + 1.5) * mmToPt;
          pdfBackXMatch = Math.abs(bMaxXPt - expBackMaxXPt) < 0.5;
        }
      }

      return {
        ok: backBtnEnabled && frontSlots.length === 4 && activeBackSlots.length === 4 && allBackPage1 && maxMirrorErr < 0.05 && pdfPageCount === 2 && pdfBackXMatch,
        front: frontSlots.length,
        back: activeBackSlots.length,
        maxMirrorErr: +maxMirrorErr.toFixed(3),
        pdfPages: pdfPageCount,
        pdfBackXMatch
      };
    });
    record('1-Page Sheetwise Duplex & Mirroring', singleDuplexCheck.ok, `front=${singleDuplexCheck.front}, back=${singleDuplexCheck.back}, mirrorErr=${singleDuplexCheck.maxMirrorErr}mm, pdfPages=${singleDuplexCheck.pdfPages}, pdfBackXMatch=${singleDuplexCheck.pdfBackXMatch}`);

    // 5e10. Squares (Summa OPOS) Solid Black Registration Marks + Quiet Zone
    const summaSquaresCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 20, hMm = 20;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([wMm * mmToPt, hMm * mmToPt]);
      pg.drawRectangle({ x: 2, y: 2, width: wMm * mmToPt - 4, height: hMm * mmToPt - 4, color: PDFLib.rgb(0.15, 0.6, 0.3) });
      const file = new File([await doc.save()], '09_summa_squares_sticker.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.marginTop = 5; State.marginBottom = 5; State.marginSide = 5;
      if (State.margins) { State.margins.top = 5; State.margins.bottom = 5; State.margins.left = 5; State.margins.right = 5; }
      State.bleedMm = 2; State.gutterX = 4; State.gutterY = 4;
      State.autoBleed = true; State.bleedArtwork = true;
      State.cutContourEnabled = true; State.contourMode = 'box'; State.cutOffsetMm = 0;
      State.cutExportMode = 'combined';
      const selExport = document.getElementById('selectCutExportMode');
      if (selExport) selExport.value = 'combined';
      State.plotterMarks = true;
      State.plotterMarkSizeMm = 3;
      State.plotterMarkOffsetMm = 8;

      const selStyle = document.getElementById('selectPlotterMarkStyle');
      const hasOption = Boolean(selStyle && Array.from(selStyle.options).some(o => o.value === 'summa_squares'));
      if (selStyle) { selStyle.value = 'summa_squares'; selStyle.dispatchEvent(new Event('change')); }
      else { State.plotterMarkStyle = 'summa_squares'; }

      window.resetAndCleanImposition();

      // Part A: Canvas rendering check (4 solid 3x3mm black squares, NO crosshairs/strokes outside)
      const mmToPx = 2;
      const c = document.createElement('canvas');
      c.width = 320 * mmToPx; c.height = 450 * mmToPx;
      const ctx = c.getContext('2d');
      drawPlotterRegistrationMarks(ctx, 0, 0, c.width, c.height, mmToPx);
      const corners = [[8, 8], [312, 8], [8, 442], [312, 442]];
      const allCentersBlack = corners.every(([cx, cy]) => {
        const d = ctx.getImageData(cx * mmToPx, cy * mmToPx, 1, 1).data;
        return d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 255;
      });
      // 2.5mm from center (1mm outside 3x3mm square edge) must be empty (no crosshair lines!)
      const noCrosshair = corners.every(([cx, cy]) => {
        const dx = cx < 160 ? 2.5 : -2.5;
        const d = ctx.getImageData(Math.round((cx + dx) * mmToPx), Math.round(cy * mmToPx), 1, 1).data;
        return d[3] === 0;
      });

      // Part B: Quiet-zone clearance check
      const slots = window.getActiveSheetSlots ? window.getActiveSheetSlots() : State.slots;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const s of slots) {
        minX = Math.min(minX, s.x - State.bleedMm);
        minY = Math.min(minY, s.y - State.bleedMm);
        maxX = Math.max(maxX, s.x + s.width + State.bleedMm);
        maxY = Math.max(maxY, s.y + s.height + State.bleedMm);
      }
      const sqInnerEdge = 8 + 1.5; // center 8mm + half of 3mm square = 9.5mm
      const minClearMm = Math.min(minX - sqInnerEdge, minY - sqInnerEdge, (320 - sqInnerEdge) - maxX, (450 - sqInnerEdge) - maxY);

      // Part C: PDF Export check (4 solid 3x3mm filled black squares, 0 border, 0 mark circles)
      const sqRects = [];
      let circleCalls = 0;
      const origDrawRect = PDFLib.PDFPage.prototype.drawRectangle;
      const origDrawCircle = PDFLib.PDFPage.prototype.drawCircle;
      PDFLib.PDFPage.prototype.drawRectangle = function(opts) {
        const expPt = 3 * mmToPt;
        if (opts && Math.abs((opts.width || 0) - expPt) < 0.2 && Math.abs((opts.height || 0) - expPt) < 0.2 && !opts.borderWidth) {
          sqRects.push(opts);
        }
        return origDrawRect.call(this, opts);
      };
      PDFLib.PDFPage.prototype.drawCircle = function(opts) {
        circleCalls++;
        return origDrawCircle.call(this, opts);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFPage.prototype.drawRectangle = origDrawRect;
        PDFLib.PDFPage.prototype.drawCircle = origDrawCircle;
        window.triggerRealDownload = origDl;
        State.plotterMarkStyle = 'dots';
        State.plotterMarkSizeMm = 4;
        State.cutContourEnabled = false;
        State.cutExportMode = '2page';
        if (selExport) selExport.value = '2page';
        if (selStyle) selStyle.value = 'dots';
      }

      return {
        ok: hasOption && allCentersBlack && noCrosshair && minClearMm >= 4 && !!capturedBlob && sqRects.length === 4 && circleCalls === 0,
        canvasBlack: allCentersBlack,
        noCrosshair,
        clearMm: +minClearMm.toFixed(2),
        pdfSquares: sqRects.length,
        pdfCircles: circleCalls
      };
    });
    record('Squares (Summa OPOS) Marks & Quiet Zone', summaSquaresCheck.ok, `canvasBlack=${summaSquaresCheck.canvasBlack}, noCrosshair=${summaSquaresCheck.noCrosshair}, clear=${summaSquaresCheck.clearMm}mm, pdfSquares=${summaSquaresCheck.pdfSquares}, pdfCircles=${summaSquaresCheck.pdfCircles}`);

    // 5e11. Marks Style Selector Wiring & Canvas/PDF Parity (all 7 options + unchecked guard)
    const marksStyleCheck = await page.evaluate(() => {
      const sel = document.getElementById('marksStyle');
      const chk = document.getElementById('checkCropMarks');
      if (!sel || !chk) return { ok: false, reason: 'missing DOM controls' };

      const prevStyle = sel.value;
      const prevChecked = chk.checked;
      chk.checked = true;
      State.cropMarks = true;
      State.cropLength = 5;
      State.cropOffset = 2;
      if (state.marks) { state.marks.length = 5; state.marks.offset = 2; }

      const testSlots = [
        { x: 20, y: 20, width: 90, height: 50, col: 0, row: 0, page: 1, deleted: false },
        { x: 114, y: 20, width: 90, height: 50, col: 1, row: 0, page: 1, deleted: false }
      ];

      const stats = {};
      const opts = Array.from(sel.options).map(o => o.value);
      let allParity = true;
      let allStateSync = true;

      for (const val of opts) {
        sel.value = val;
        sel.dispatchEvent(new Event('change'));
        if (State.cropStyle !== val || window.getNormalizedMarkStyle() !== val) allStateSync = false;

        // Canvas spy
        let cLines = 0, cArcs = 0, cLen = 0, lx = 0, ly = 0;
        const spyCtx = {
          save() {}, restore() {}, beginPath() {}, stroke() {},
          moveTo(x, y) { lx = x; ly = y; },
          lineTo(x, y) { cLines++; cLen += Math.hypot(x - lx, y - ly); lx = x; ly = y; },
          arc() { cArcs++; }
        };
        window.drawCropMarks(spyCtx, false, null, null, testSlots);

        // PDF spy
        let pLines = 0, pCircles = 0, pLen = 0;
        const spyPdf = {
          drawLine(o) { pLines++; pLen += Math.hypot(o.end.x - o.start.x, o.end.y - o.start.y); },
          drawCircle() { pCircles++; }
        };
        window.drawCropMarks(null, true, spyPdf, PDFLib.rgb, testSlots);

        if (cLines !== pLines || cArcs !== pCircles) allParity = false;
        stats[val] = { cLines, cArcs, cLen: +cLen.toFixed(1), pLines, pCircles };
      }

      // Guard: unchecked Crop Marks must draw 0 marks even after changing Marks Style
      chk.checked = false;
      State.cropMarks = false;
      sel.value = 'target';
      sel.dispatchEvent(new Event('change'));
      let offCount = 0;
      window.drawCropMarks({ save() {}, restore() {}, beginPath() {}, stroke() {}, moveTo() {}, lineTo() { offCount++; }, arc() { offCount++; } }, false, null, null, testSlots);

      // Restore
      chk.checked = prevChecked;
      State.cropMarks = prevChecked;
      sel.value = prevStyle || 'corner';
      sel.dispatchEvent(new Event('change'));

      const base = stats.corner?.cLines || 0;
      const distinctOk = (
        base > 0 &&
        stats.line?.cLen > stats.corner.cLen * 1.3 &&
        stats.cross?.cLines === base * 2 &&
        stats['t-shape']?.cLines === base * 2 &&
        stats.japanese?.cLines === base + 12 &&
        stats.target?.cArcs === 4 &&
        stats.dashed?.cLines > base * 2 &&
        offCount === 0
      );

      return {
        ok: opts.length === 7 && allStateSync && allParity && distinctOk,
        count: opts.length,
        parity: allParity,
        distinctOk,
        summary: opts.map(k => `${k}:${stats[k].cLines}/${stats[k].cArcs}`).join(',')
      };
    });
    record('Marks Style Selector Parity', marksStyleCheck.ok, `styles=${marksStyleCheck.count}, parity=${marksStyleCheck.parity}, distinct=${marksStyleCheck.distinctOk} (${marksStyleCheck.summary})`);

    // 5e12. Small Black Text Label + By Object Shape (Alpha/Contour): zero solid black blobs in Preview & PDF Export
    const smallTextBlobCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const wMm = 120, hMm = 70, pxPerMm = 4;
      const cw = wMm * pxPerMm, ch = hMm * pxPerMm;

      const countDark = (canvas) => {
        const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 200 && d[i] < 60 && d[i + 1] < 60 && d[i + 2] < 60) n++;
        }
        return n;
      };

      const makeTextLabel = (bgColor) => {
        const c = document.createElement('canvas');
        c.width = cw; c.height = ch;
        const ctx = c.getContext('2d');
        if (bgColor) { ctx.fillStyle = bgColor; ctx.fillRect(0, 0, cw, ch); }
        ctx.fillStyle = '#000000';
        ctx.font = 'bold 14px sans-serif';
        ctx.fillText('LOT 2026-12  NET WT 250g  BEST BEFORE 12/2027', 36, 90);
        ctx.fillText('Ingredients: water, sea salt, organic spices.', 36, 130);
        ctx.fillText('Store in a cool dry place. Made in Lithuania.', 36, 170);
        return c;
      };

      State.cutContourEnabled = true;
      State.contourMode = 'shape';
      State.autoBleed = true;
      State.bleedArtwork = true;
      State.bleedMm = 2;
      State.cutOffsetMm = 2;

      const bleedObj = { top: 2, right: 2, bottom: 2, left: 2 };
      const cTrans = makeTextLabel(null);
      const origTransDark = countDark(cTrans);
      const bledTrans = window.buildAutoBleedCanvas(cTrans, bleedObj, wMm, hMm, true, 888, true);
      const transRatio = bledTrans ? (countDark(bledTrans) / Math.max(1, origTransDark)) : 99;

      const cWhite = makeTextLabel('#ffffff');
      const origWhiteDark = countDark(cWhite);
      const bledWhite = window.buildAutoBleedCanvas(cWhite, bleedObj, wMm, hMm, true, 889, true);
      const whiteRatio = bledWhite ? (countDark(bledWhite) / Math.max(1, origWhiteDark)) : 99;

      // Full PDF export check with small black text on 120x70mm page
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([wMm * mmToPt, hMm * mmToPt]);
      pg.drawText('LOT 2026-12 NET WT 250g', { x: 15 * mmToPt, y: 40 * mmToPt, size: 9, color: PDFLib.rgb(0, 0, 0) });
      pg.drawText('Store in a cool dry place.', { x: 15 * mmToPt, y: 28 * mmToPt, size: 9, color: PDFLib.rgb(0, 0, 0) });
      const file = new File([await doc.save()], '10_small_text_label_120x70.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      if (!State.pageRenderCache[1] && typeof _executeRenderPdfPage === 'function') {
        await _executeRenderPdfPage(1);
      }

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.bleedMm = 2; State.cutContourEnabled = true; State.contourMode = 'shape'; State.cutOffsetMm = 2;
      State.autoBleed = true; State.bleedArtwork = true;
      State.cutExportMode = 'combined';
      const selExport = document.getElementById('selectCutExportMode');
      if (selExport) selExport.value = 'combined';
      if (typeof recalculateImposition === 'function') recalculateImposition();

      const embeddedPngs = [];
      const origEmbedPng = PDFLib.PDFDocument.prototype.embedPng;
      PDFLib.PDFDocument.prototype.embedPng = function(bytes) {
        embeddedPngs.push(bytes);
        return origEmbedPng.call(this, bytes);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFDocument.prototype.embedPng = origEmbedPng;
        window.triggerRealDownload = origDl;
        State.cutContourEnabled = false;
        State.cutOffsetMm = 0;
        State.cutExportMode = '2page';
        if (selExport) selExport.value = '2page';
      }

      let pdfDarkFrac = 0;
      if (embeddedPngs.length > 0) {
        const bmp = await createImageBitmap(new Blob([embeddedPngs[0]], { type: 'image/png' }));
        const ec = document.createElement('canvas');
        ec.width = bmp.width; ec.height = bmp.height;
        ec.getContext('2d').drawImage(bmp, 0, 0);
        pdfDarkFrac = countDark(ec) / Math.max(1, ec.width * ec.height);
      }

      return {
        ok: transRatio <= 1.2 && whiteRatio <= 1.2 && !!capturedBlob && pdfDarkFrac < 0.03,
        transRatio: +transRatio.toFixed(2),
        whiteRatio: +whiteRatio.toFixed(2),
        pdfDarkPct: +(pdfDarkFrac * 100).toFixed(2)
      };
    });
    record('Small Text No Black Blobs (By Object Shape)', smallTextBlobCheck.ok, `transRatio=${smallTextBlobCheck.transRatio}x, whiteRatio=${smallTextBlobCheck.whiteRatio}x, pdfDark=${smallTextBlobCheck.pdfDarkPct}%`);

    // 5e13. Manual Drag Hit-Testing (First, Middle, Last & Re-drag with Center + OPOS Safe Zone + Zoom/Pan)
    const dragHitboxCheck = await page.evaluate(() => {
      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.autoCenter = true;
      if (State.margins) { State.margins.centerOnSheet = true; State.margins.top = 5; State.margins.bottom = 5; State.margins.left = 5; State.margins.right = 5; }
      State.marginTop = 5; State.marginBottom = 5; State.marginSide = 5;
      State.originalPageWidth = 80; State.originalPageHeight = 60;
      State.sourcePageWidth = 80; State.sourcePageHeight = 60;
      State.cols = 3; State.rows = 4; State.gutterX = 6; State.gutterY = 6;
      State.mode = 'step_repeat'; State.impositionMode = 'step_repeat';
      if (window.state) { state.mode = 'step_repeat'; state.impositionMode = 'step_repeat'; }
      State.cutContourEnabled = true; State.plotterMarks = true;
      State.plotterMarkSizeMm = 4; State.plotterMarkOffsetMm = 8;
      State.viewCutSheet = false;
      recalculateImposition();

      // Apply non-zero zoom and pan
      State.fitMode = 'manual';
      State.zoom = 1.35;
      State.panX = 35;
      State.panY = -20;
      if (window.state) { state.zoom = 1.35; state.panX = 35; state.panY = -20; }
      renderImpositionCanvas();

      const cvs = document.getElementById('impositionCanvas');
      const rect = cvs.getBoundingClientRect();
      const sheetToClient = (xMm, yMm) => {
        const t = State.lastSheetTransform;
        const cssX = (t.drawX + xMm * t.mmToPx) * (rect.width / t.cWidth);
        const cssY = (t.drawY + yMm * t.mmToPx) * (rect.height / t.cHeight);
        return { clientX: rect.left + cssX, clientY: rect.top + cssY };
      };

      const dragSlotByIndex = (slotIdx, dxPx, dyPx) => {
        const hb = (window.renderedItemHitboxes || [])[slotIdx];
        if (!hb) return { ok: false, movedMm: 0, panned: true };
        const startX = hb.slot.x, startY = hb.slot.y;
        const panBeforeX = State.panX, panBeforeY = State.panY;
        const startClient = sheetToClient(hb.xMm + hb.wMm / 2, hb.yMm + hb.hMm / 2);

        cvs.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: startClient.clientX, clientY: startClient.clientY }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: startClient.clientX + dxPx, clientY: startClient.clientY + dyPx }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: startClient.clientX + dxPx, clientY: startClient.clientY + dyPx }));

        const movedMm = Math.hypot(hb.slot.x - startX, hb.slot.y - startY);
        const panned = (Math.abs(State.panX - panBeforeX) > 0.01 || Math.abs(State.panY - panBeforeY) > 0.01);
        return { ok: movedMm > 4 && !panned, movedMm: +movedMm.toFixed(1), panned };
      };

      const total = (window.renderedItemHitboxes || []).length;
      const firstIdx = 0;
      const midIdx = Math.floor(total / 2);
      const lastIdx = total - 1;

      const rFirst = dragSlotByIndex(firstIdx, 18, 14);
      const rMid = dragSlotByIndex(midIdx, -16, 15);
      const rLast1 = dragSlotByIndex(lastIdx, -20, -16);
      const rLast2 = dragSlotByIndex(lastIdx, -15, -14); // Re-drag already-moved last item from its NEW position

      // Restore
      State.cutContourEnabled = false;
      State.panX = 0; State.panY = 0; State.fitMode = 'fit';
      if (window.state) { state.panX = 0; state.panY = 0; }

      return {
        ok: total >= 9 && rFirst.ok && rMid.ok && rLast1.ok && rLast2.ok,
        total,
        first: rFirst.movedMm,
        mid: rMid.movedMm,
        last1: rLast1.movedMm,
        last2: rLast2.movedMm,
        anyPan: rFirst.panned || rMid.panned || rLast1.panned || rLast2.panned
      };
    });
    record('Manual Drag Hit-Testing (First/Mid/Last/Re-drag)', dragHitboxCheck.ok, `items=${dragHitboxCheck.total}, movedMm=[${dragHitboxCheck.first},${dragHitboxCheck.mid},${dragHitboxCheck.last1},${dragHitboxCheck.last2}], panned=${dragHitboxCheck.anyPan}`);

    // 5e14. Crop Marks Follow Manually Moved Items & Remove Ghost Marks for Deleted Slots
    const liveCropFollowCheck = await page.evaluate(() => {
      const mmToPt = 72 / 25.4;
      const chkCrop = document.getElementById('checkCropMarks');
      const chkGuill = document.getElementById('chkIndividualMarks');
      const chkMin = document.getElementById('checkMinimalCrops');
      const prevCrop = chkCrop ? chkCrop.checked : true;
      const prevGuill = chkGuill ? chkGuill.checked : true;
      const prevMin = chkMin ? chkMin.checked : false;

      if (chkCrop) chkCrop.checked = true;
      if (chkMin) chkMin.checked = false;
      State.cropMarks = true;
      State.cropLength = 5; State.cropOffset = 2;
      State.cropOffsetOrigin = 'trim'; State.bleedArtwork = false; State.bleedMm = 0;
      if (state.marks) { state.marks.length = 5; state.marks.offset = 2; }

      // 2x2 grid: TL(20,20), TR(120,20), BL(20,100), BR(120,100) each 80x50mm
      // Delete BR (bottom-right) and manually move BL by (dx=+25mm, dy=-15mm) -> (45, 85)
      const slots = [
        { id: 1, x: 20, y: 20, width: 80, height: 50, col: 0, row: 0, page: 1, deleted: false },
        { id: 2, x: 120, y: 20, width: 80, height: 50, col: 1, row: 0, page: 1, deleted: false },
        { id: 3, x: 45, y: 85, width: 80, height: 50, col: 0, row: 1, page: 1, deleted: false, manualDx: 25, manualDy: -15 },
        { id: 4, x: 120, y: 100, width: 80, height: 50, col: 1, row: 1, page: 1, deleted: true }
      ];

      const collectMarks = (guillOn) => {
        if (chkGuill) chkGuill.checked = guillOn;
        const cSegs = [];
        let lx = 0, ly = 0;
        window.drawCropMarks({
          save() {}, restore() {}, beginPath() {}, stroke() {}, arc() {},
          moveTo(x, y) { lx = x; ly = y; },
          lineTo(x, y) { cSegs.push({ x1: lx, y1: ly, x2: x, y2: y }); lx = x; ly = y; }
        }, false, null, null, slots);

        const sheetH = Number(State.sheetHeight) || 450;
        const pSegs = [];
        window.drawCropMarks(null, true, {
          drawLine(o) {
            pSegs.push({
              x1: o.start.x / mmToPt, y1: sheetH - o.start.y / mmToPt,
              x2: o.end.x / mmToPt, y2: sheetH - o.end.y / mmToPt
            });
          },
          drawCircle() {}
        }, PDFLib.rgb, slots);

        // Moved BL is at (45, 85) .. (125, 135): expect corner ticks at x=45, y=85 and x=125, y=135
        const hasMovedMark = (segs) =>
          segs.some(s => Math.abs(s.y1 - 85) < 0.2 && Math.abs(s.y2 - 85) < 0.2 && Math.min(s.x1, s.x2) < 44) &&
          segs.some(s => Math.abs(s.x1 - 45) < 0.2 && Math.abs(s.x2 - 45) < 0.2 && Math.min(s.y1, s.y2) < 84) &&
          segs.some(s => Math.abs(s.y1 - 135) < 0.2 && Math.abs(s.y2 - 135) < 0.2 && Math.max(s.x1, s.x2) > 126);
        // Deleted BR was at y2 = 150: must have ZERO ghost ticks at y = 150
        const hasGhostDeleted = (segs) => segs.some(s => Math.abs(s.y1 - 150) < 0.2 || Math.abs(s.y2 - 150) < 0.2);

        return {
          parity: cSegs.length === pSegs.length && cSegs.length > 0,
          cMoved: hasMovedMark(cSegs),
          pMoved: hasMovedMark(pSegs),
          noGhost: !hasGhostDeleted(cSegs) && !hasGhostDeleted(pSegs),
          count: cSegs.length
        };
      };

      const resOff = collectMarks(false);
      const resOn = collectMarks(true);

      // Extra check: 3x3 grid where right-column item in Row 2 is deleted and Row 3 is manually moved away ->
      // ZERO stray horizontal ticks on empty right edge (x > 250) for Row 2 or Row 3 in Canvas & PDF
      if (chkGuill) chkGuill.checked = true;
      const slots3x3 = [
        { id: 11, x: 20, y: 20, width: 70, height: 50, col: 0, row: 0, page: 1, deleted: false },
        { id: 12, x: 100, y: 20, width: 70, height: 50, col: 1, row: 0, page: 1, deleted: false },
        { id: 13, x: 180, y: 20, width: 70, height: 50, col: 2, row: 0, page: 1, deleted: false }, // right edge = 250
        { id: 21, x: 20, y: 90, width: 70, height: 50, col: 0, row: 1, page: 1, deleted: false },
        { id: 22, x: 100, y: 90, width: 70, height: 50, col: 1, row: 1, page: 1, deleted: false }, // row 2 right edge = 170
        { id: 23, x: 180, y: 90, width: 70, height: 50, col: 2, row: 1, page: 1, deleted: true },  // deleted!
        { id: 31, x: 20, y: 160, width: 70, height: 50, col: 0, row: 2, page: 1, deleted: false },
        { id: 32, x: 100, y: 160, width: 70, height: 50, col: 1, row: 2, page: 1, deleted: false },
        { id: 33, x: 30, y: 260, width: 70, height: 50, col: 2, row: 2, page: 1, deleted: false, manualDx: -150, manualDy: 100 } // moved away!
      ];
      const c3Segs = [], p3Segs = [];
      let lx3 = 0, ly3 = 0;
      window.drawCropMarks({
        save() {}, restore() {}, beginPath() {}, stroke() {}, arc() {},
        moveTo(x, y) { lx3 = x; ly3 = y; },
        lineTo(x, y) { c3Segs.push({ x1: lx3, y1: ly3, x2: x, y2: y }); lx3 = x; ly3 = y; }
      }, false, null, null, slots3x3);
      const sheetH3 = Number(State.sheetHeight) || 450;
      window.drawCropMarks(null, true, {
        drawLine(o) {
          p3Segs.push({
            x1: o.start.x / mmToPt, y1: sheetH3 - o.start.y / mmToPt,
            x2: o.end.x / mmToPt, y2: sheetH3 - o.end.y / mmToPt
          });
        },
        drawCircle() {}
      }, PDFLib.rgb, slots3x3);

      const hasStrayRightEdge = (segs) => segs.some(s =>
        Math.min(s.x1, s.x2) > 240 && Math.max(s.y1, s.y2) >= 85 && Math.min(s.y1, s.y2) <= 215
      );
      const hasRow2RightAdjacent = (segs) => segs.some(s =>
        Math.abs(s.y1 - 90) < 0.2 && Math.abs(s.y2 - 90) < 0.2 && Math.min(s.x1, s.x2) > 170 && Math.max(s.x1, s.x2) < 180
      );
      const noStrayRight = !hasStrayRightEdge(c3Segs) && !hasStrayRightEdge(p3Segs) && hasRow2RightAdjacent(c3Segs) && hasRow2RightAdjacent(p3Segs) && c3Segs.length === p3Segs.length;

      // Restore
      if (chkCrop) chkCrop.checked = prevCrop;
      if (chkGuill) chkGuill.checked = prevGuill;
      if (chkMin) chkMin.checked = prevMin;
      State.bleedArtwork = true; State.bleedMm = 2;

      return {
        ok: resOff.parity && resOff.cMoved && resOff.pMoved && resOff.noGhost &&
            resOn.parity && resOn.cMoved && resOn.pMoved && resOn.noGhost && noStrayRight,
        offCount: resOff.count,
        onCount: resOn.count,
        noGhost: resOff.noGhost && resOn.noGhost,
        noStrayRight
      };
    });
    record('Live Crop Marks Follow Moved/Deleted Items', liveCropFollowCheck.ok, `guillOff=${liveCropFollowCheck.offCount}, guillOn=${liveCropFollowCheck.onCount}, noGhost=${liveCropFollowCheck.noGhost}, noStrayRight=${liveCropFollowCheck.noStrayRight}`);

    // 5e15. Bilingual (EN / LT) Floating Hover Tooltips across Layout, Marks & Cut tabs
    const tooltipCheck = await page.evaluate(async () => {
      const tip = document.getElementById('impozerFloatingTooltip');
      if (!tip) return { ok: false, reason: 'missing tooltip element' };
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const prevLang = State.lang;

      const testTargets = [
        { tab: 'tabLayout', sel: '#btnAutoFitMax' },
        { tab: 'tabMarks', sel: '#marksStyle' },
        { tab: 'tabCut', sel: '#selectContourMode' }
      ];

      let allOk = true;
      const samples = [];

      for (const item of testTargets) {
        document.getElementById(item.tab)?.click();
        const el = document.querySelector(item.sel);
        if (!el) { allOk = false; continue; }

        // Test EN
        State.lang = 'en';
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await wait(160);
        const enText = tip.textContent.trim();
        const enRect = tip.getBoundingClientRect();
        const enInBounds = tip.style.display === 'block' && enText.length > 10 &&
          enRect.left >= 0 && enRect.top >= 0 &&
          enRect.right <= window.innerWidth + 1 && enRect.bottom <= window.innerHeight + 1;
        el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));

        // Test LT
        State.lang = 'lt';
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await wait(160);
        const ltText = tip.textContent.trim();
        const ltRect = tip.getBoundingClientRect();
        const ltInBounds = tip.style.display === 'block' && ltText.length > 10 &&
          ltRect.left >= 0 && ltRect.top >= 0 &&
          ltRect.right <= window.innerWidth + 1 && ltRect.bottom <= window.innerHeight + 1;
        el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));

        if (!enInBounds || !ltInBounds || enText === ltText) allOk = false;
        samples.push(`${item.sel}:${enInBounds && ltInBounds && enText !== ltText}`);
      }

      const hiddenAfterOut = tip.style.display === 'none';

      // Verify top-bar '?' toggle OFF suppresses tooltips & persists to localStorage, then ON restores them
      const toggleBtn = document.getElementById('btnToggleTooltips');
      const autoFitEl = document.getElementById('btnAutoFitMax');
      document.getElementById('tabLayout')?.click();
      let toggleOffWorks = false, toggleOnWorks = false;
      if (toggleBtn && autoFitEl) {
        toggleBtn.click(); // turn OFF
        const savedOff = localStorage.getItem('impozer_tooltips_enabled');
        autoFitEl.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await wait(160);
        toggleOffWorks = (toggleBtn.getAttribute('aria-pressed') === 'false' && savedOff === 'false' && tip.style.display === 'none');
        autoFitEl.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));

        toggleBtn.click(); // turn back ON
        const savedOn = localStorage.getItem('impozer_tooltips_enabled');
        autoFitEl.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await wait(160);
        toggleOnWorks = (toggleBtn.getAttribute('aria-pressed') === 'true' && savedOn === 'true' && tip.style.display === 'block' && tip.textContent.trim().length > 10);
        autoFitEl.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      }

      document.getElementById('tabLayout')?.click();
      State.lang = prevLang;

      return { ok: allOk && hiddenAfterOut && toggleOffWorks && toggleOnWorks, hiddenAfterOut, toggleOffWorks, toggleOnWorks, samples: samples.join(', ') };
    });
    record('Bilingual Hover Tooltips (EN/LT, Clamp & Toggle)', tooltipCheck.ok, `hiddenAfterOut=${tooltipCheck.hiddenAfterOut}, off=${tooltipCheck.toggleOffWorks}, on=${tooltipCheck.toggleOnWorks} (${tooltipCheck.samples})`);

    // 5e16. Layout Tab Fits Without Vertical Scrolling (1280x820 CEP & 1920x1080 desktop)
    const origViewport = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 820 });
    const layoutFit820 = await page.evaluate(() => {
      document.getElementById('tabLayout')?.click();
      const sc = document.getElementById('inspectorScrollContainer');
      if (!sc) return { ok: false, scrollH: 0, clientH: 0 };
      return { ok: sc.scrollHeight <= sc.clientHeight + 1, scrollH: sc.scrollHeight, clientH: sc.clientHeight };
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    const layoutFit1080 = await page.evaluate(() => {
      const sc = document.getElementById('inspectorScrollContainer');
      if (!sc) return { ok: false, scrollH: 0, clientH: 0 };
      return { ok: sc.scrollHeight <= sc.clientHeight + 1, scrollH: sc.scrollHeight, clientH: sc.clientHeight };
    });
    if (origViewport) await page.setViewportSize(origViewport);
    record('Layout Tab Zero Vertical Overflow', layoutFit820.ok && layoutFit1080.ok, `1280x820=${layoutFit820.scrollH}/${layoutFit820.clientH}px, 1920x1080=${layoutFit1080.scrollH}/${layoutFit1080.clientH}px`);

    // 5e17. Single-Row Product Size (Proportional Lock + Orig) & Auto-Fit Max on Scaled Sizes
    const productSizeCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([120 * mmToPt, 70 * mmToPt]);
      pg.drawRectangle({ x: 4, y: 4, width: 120 * mmToPt - 8, height: 70 * mmToPt - 8, color: PDFLib.rgb(0.2, 0.5, 0.8) });
      const file = new File([await doc.save()], '11_product_size_test.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      document.getElementById('tabLayout')?.click();

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.gutterX = 4; State.gutterY = 4;
      const gxEl = document.getElementById('gutterX'); const gyEl = document.getElementById('gutterY');
      if (gxEl) gxEl.value = '4'; if (gyEl) gyEl.value = '4';
      State.cutContourEnabled = false;
      State.bleedMm = 0; State.autoBleed = false;

      const noPresetPills = document.querySelectorAll('.quick-page-size').length === 0;
      const lockDefaultOn = Boolean(State.productAspectLocked);
      const wIn = document.getElementById('inputPageWidth');
      const hIn = document.getElementById('inputPageHeight');
      const btnOrig = document.getElementById('btnSizeOriginal');
      const btnAutoFit = document.getElementById('btnAutoFitMax');
      const firstSlot = () => (window.getActiveSheetSlots ? window.getActiveSheetSlots()[0] : State.slots[0]);

      // 1. Baseline Auto-Fit Max at 120x70
      btnAutoFit?.click();
      const origCount = (window.getActiveSheetSlots ? window.getActiveSheetSlots().length : State.slots.length);

      // 2. Scale Width from 120 -> 60 with Aspect Lock ON -> Height scales proportionally to 35
      if (wIn) { wIn.value = '60'; wIn.dispatchEvent(new Event('input', { bubbles: true })); }
      const scaledH = Number(hIn?.value);
      const okProportional = Math.abs(scaledH - 35) < 0.2;

      // 3. Click Auto-Fit Max on scaled 60x35 -> slot count increases significantly
      btnAutoFit?.click();
      const scaledCount = (window.getActiveSheetSlots ? window.getActiveSheetSlots().length : State.slots.length);
      const sScaled = firstSlot();
      const dims = sScaled ? [Math.min(sScaled.width, sScaled.height), Math.max(sScaled.width, sScaled.height)] : [0, 0];
      const okAutoFitScaled = scaledCount > origCount * 2 && Math.abs(dims[0] - 35) < 0.5 && Math.abs(dims[1] - 60) < 0.5;

      // 4. Verify exported PDF draws all scaled items at 0.5x scale (60x35)
      let pdfDraws = 0, pdfScaleSeen = 0;
      const origDrawPage = PDFLib.PDFPage.prototype.drawPage;
      PDFLib.PDFPage.prototype.drawPage = function(emb, opts) {
        pdfDraws++;
        if (opts && typeof opts.xScale === 'number') pdfScaleSeen = opts.xScale;
        return origDrawPage.call(this, emb, opts);
      };
      let capturedBlob = null;
      const origDl = window.triggerRealDownload;
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFPage.prototype.drawPage = origDrawPage;
        window.triggerRealDownload = origDl;
      }
      const okPdf = Boolean(capturedBlob) && pdfDraws === scaledCount && Math.abs(pdfScaleSeen - 0.5) < 0.03;

      // 5. Click Orig -> restores native 120x70 dimensions
      btnOrig?.click();
      const sOrig = firstSlot();
      const okOrig = Math.abs(Number(wIn?.value) - 120) < 0.5 && Math.abs(Number(hIn?.value) - 70) < 0.5 &&
        Math.abs((sOrig?.width || 0) - 120) < 0.5 && Math.abs((sOrig?.height || 0) - 70) < 0.5;

      return {
        ok: noPresetPills && lockDefaultOn && okProportional && okAutoFitScaled && okPdf && okOrig,
        origCount,
        scaledCount,
        pdfDraws,
        pdfScale: +pdfScaleSeen.toFixed(3),
        okOrig
      };
    });
    record('Product Size Scaling & Auto-Fit Max', productSizeCheck.ok, `origCount=${productSizeCheck.origCount}, scaledCount=${productSizeCheck.scaledCount}, pdfDraws=${productSizeCheck.pdfDraws}, pdfScale=${productSizeCheck.pdfScale}, origRestored=${productSizeCheck.okOrig}`);

    // 5e18. Gutters = 2x Bleed Toggle Save & Restore Previous Gutter X/Y
    const gutterToggleCheck = await page.evaluate(() => {
      const btn = document.getElementById('btnMatchGuttersToBleed');
      const gx = document.getElementById('gutterX');
      const gy = document.getElementById('gutterY');
      if (!btn || !gx || !gy) return { ok: false };

      State.bleedMm = 2; State.bleed = 2; State.bleedAsymmetric = false;
      State._gutters2xBleedActive = false;
      State.gutterX = 2; State.gutterY = 2;
      gx.value = '2'; gy.value = '2';

      // Toggle ON -> 4x4
      btn.click();
      const onOk = Number(State.gutterX) === 4 && Number(State.gutterY) === 4 &&
        Number(gx.value) === 4 && Number(gy.value) === 4 && btn.getAttribute('aria-pressed') === 'true';

      // Toggle OFF -> restores 2x2
      btn.click();
      const offOk = Number(State.gutterX) === 2 && Number(State.gutterY) === 2 &&
        Number(gx.value) === 2 && Number(gy.value) === 2 && btn.getAttribute('aria-pressed') === 'false';

      // Toggle ON then manual edit -> disengages without overwriting typed value
      btn.click();
      gx.value = '6'; gx.dispatchEvent(new Event('input', { bubbles: true }));
      const manualDisengageOk = Number(State.gutterX) === 6 && btn.getAttribute('aria-pressed') === 'false';

      // Restore
      State.gutterX = 2; State.gutterY = 2; gx.value = '2'; gy.value = '2';
      return { ok: onOk && offOk && manualDisengageOk, onOk, offOk, manualDisengageOk };
    });
    record('Gutters = 2x Bleed Save & Restore', gutterToggleCheck.ok, `on=${gutterToggleCheck.onOk}, offRestore=${gutterToggleCheck.offOk}, manualDisengage=${gutterToggleCheck.manualDisengageOk}`);

    // 5e19. Sidebar Dropdowns Single-Line Truncation (Zero Overflow on Long Preset Labels)
    const selectTruncCheck = await page.evaluate(() => {
      document.getElementById('tabLayout')?.click();
      const presetSel = document.getElementById('selectPreset');
      const prevVal = presetSel ? presetSel.value : '';
      let addedOpt = null;
      if (presetSel) {
        addedOpt = document.createElement('option');
        addedOpt.value = '__long_test__';
        addedOpt.textContent = 'A5 Booklet SRA3 (Saddle Stitch — Very Long Preset Label)';
        presetSel.appendChild(addedOpt);
        presetSel.value = '__long_test__';
      }
      const selects = Array.from(document.querySelectorAll('#settingsArea select')).filter(s => s.offsetParent !== null);
      const bad = [];
      for (const s of selects) {
        const cs = window.getComputedStyle(s);
        const okCss = cs.whiteSpace === 'nowrap' && (cs.overflow === 'hidden' || cs.overflow === 'clip' || cs.overflowX === 'hidden' || cs.overflowX === 'clip') && cs.textOverflow === 'ellipsis';
        const okHeight = s.scrollHeight <= s.clientHeight + 2 && s.getBoundingClientRect().height <= 30;
        if (!okCss || !okHeight) bad.push(`${s.id}:ws=${cs.whiteSpace},sh=${s.scrollHeight}/${s.clientHeight}`);
      }
      if (presetSel && addedOpt) {
        presetSel.removeChild(addedOpt);
        presetSel.value = prevVal;
      }
      return { ok: selects.length >= 4 && bad.length === 0, checked: selects.length, bad: bad.join(';') };
    });
    record('Sidebar Dropdowns Single-Line Truncation', selectTruncCheck.ok, `checked=${selectTruncCheck.checked}, bad=${selectTruncCheck.bad || 'none'}`);

    // 5e20. Import Preview Modal Scale-First -> Crop in Scaled mm + Apply
    const cropModalCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const doc = await PDFLib.PDFDocument.create();
      const pg = doc.addPage([120 * mmToPt, 70 * mmToPt]);
      pg.drawRectangle({ x: 10 * mmToPt, y: 10 * mmToPt, width: 100 * mmToPt, height: 50 * mmToPt, color: PDFLib.rgb(0.3, 0.6, 0.4) });
      const file = new File([await doc.save()], '12_crop_modal_test.pdf', { type: 'application/pdf' });
      await window.handleFileUpload([file]);
      window.openImportCropModal(0);
      await new Promise(r => setTimeout(r, 120));

      const modal = document.getElementById('importCropModal');
      const sidePanel = document.getElementById('importCropSidePanel');
      const blockSize = document.getElementById('cropModalBlockSize');
      const blockCrop = document.getElementById('cropModalBlockCrop');
      const badge = document.getElementById('cropLiveSizeBadge');
      const pctBadge = document.getElementById('cropScalePctBadge');
      const elTrimW = document.getElementById('cropTrimW');
      const elTrimH = document.getElementById('cropTrimH');
      const elW = document.getElementById('cropResultW');
      const elH = document.getElementById('cropResultH');
      const elLeft = document.getElementById('cropMarginLeft');
      const btnLock = document.getElementById('btnLockCropAspect');
      const btnApply = document.getElementById('btnApplyImportCrop');

      // 1. Scale block sits ABOVE Crop block, zero overflow, initial 120x70
      const orderOk = Boolean(blockSize && blockCrop && blockSize.getBoundingClientRect().top < blockCrop.getBoundingClientRect().top);
      const initOk = Boolean(modal && !modal.classList.contains('hidden')) &&
        btnLock?.getAttribute('aria-pressed') === 'true' &&
        Math.abs(Number(elW?.value) - 120) < 0.2 && Math.abs(Number(elH?.value) - 70) < 0.2 &&
        Math.abs(Number(elTrimW?.value) - 120) < 0.2 && Math.abs(Number(elTrimH?.value) - 70) < 0.2 &&
        (!sidePanel || sidePanel.scrollHeight <= sidePanel.clientHeight + 1);

      // 2. Scale Artwork Size from 120x70 -> 90x52.5 (75%) -> Crop (Trim) immediately updates to 90 x 52.5
      if (elW) { elW.value = '90'; elW.dispatchEvent(new Event('input', { bubbles: true })); elW.dispatchEvent(new Event('change', { bubbles: true })); }
      const scaleFirstOk = Math.abs(Number(elW?.value) - 90) < 0.2 && Math.abs(Number(elH?.value) - 52.5) < 0.2 &&
        Math.abs(Number(elTrimW?.value) - 90) < 0.2 && Math.abs(Number(elTrimH?.value) - 52.5) < 0.2 &&
        pctBadge?.textContent.trim() === '75%' &&
        Boolean(badge?.textContent.includes('90.0×52.5'));

      // 3. Add 5mm Left crop margin -> Crop (Trim) Width becomes 85 while Artwork Size stays 90x52.5
      if (elLeft) { elLeft.value = '5'; elLeft.dispatchEvent(new Event('input', { bubbles: true })); }
      const cropSecondOk = Math.abs(Number(elTrimW?.value) - 85) < 0.2 && Math.abs(Number(elTrimH?.value) - 52.5) < 0.2 &&
        Math.abs(Number(elW?.value) - 90) < 0.2 && Math.abs(Number(elH?.value) - 52.5) < 0.2 &&
        Boolean(badge?.textContent.includes('85.0×52.5'));

      // 4. Apply & Impose -> sheet Product Size = 85 x 52.5 mm and source clipBoxPt.left ~ 6.67mm (5 * 120/90)
      btnApply?.click();
      const slot0 = window.getActiveSheetSlots ? window.getActiveSheetSlots()[0] : State.slots[0];
      const p0 = State.pdfPages?.[0];
      const srcLeftMm = p0?.clipBoxPt ? (p0.clipBoxPt.left / mmToPt) : -1;
      const sMax = Math.max(slot0?.width || 0, slot0?.height || 0);
      const sMin = Math.min(slot0?.width || 0, slot0?.height || 0);
      const appliedOk = Boolean(modal?.classList.contains('hidden')) &&
        Math.abs(Number(State.sourcePageWidth) - 85) < 0.2 && Math.abs(Number(State.sourcePageHeight) - 52.5) < 0.2 &&
        Math.abs(Number(document.getElementById('inputPageWidth')?.value) - 85) < 0.2 &&
        Math.abs(Number(document.getElementById('inputPageHeight')?.value) - 52.5) < 0.2 &&
        Math.abs(sMax - 85) < 0.2 && Math.abs(sMin - 52.5) < 0.2 &&
        Math.abs(srcLeftMm - (5 * 120 / 90)) < 0.2;

      return { ok: orderOk && initOk && scaleFirstOk && cropSecondOk && appliedOk, orderOk, scaleFirstOk, cropSecondOk, appliedOk, srcLeftMm: +srcLeftMm.toFixed(2) };
    });
    record('Import Modal Scale-First -> Crop (Scaled mm)', cropModalCheck.ok, `order=${cropModalCheck.orderOk}, scale=${cropModalCheck.scaleFirstOk}, crop=${cropModalCheck.cropSecondOk}, applied=${cropModalCheck.appliedOk}, srcLeft=${cropModalCheck.srcLeftMm}mm`);

    // 5e21. Live Inline Page Quantities + Duplex Front/Back Pairing + 1x1 Auto-Expand + PDF Export
    const prevVpQty = page.viewportSize();
    await page.setViewportSize({ width: 1920, height: 1080 });
    const qtyCopiesCheck = await page.evaluate(async () => {
      const mmToPt = 72 / 25.4;
      const section = document.getElementById('inlinePageQtySection');
      const layoutTab = document.getElementById('tabPanelLayout');
      const noApplyBtnOk = !document.getElementById('btnApplyLayout');

      // Part A: 1-page PDF in Step & Repeat (Single-sided) -> live input updates 4 items on 2x6 & auto-expands 1x1
      const doc1 = await PDFLib.PDFDocument.create();
      const pg1 = doc1.addPage([90 * mmToPt, 50 * mmToPt]);
      pg1.drawRectangle({ x: 8, y: 8, width: 70, height: 34, color: PDFLib.rgb(0.85, 0.2, 0.2) });
      await window.handleFileUpload([new File([await doc1.save()], '13a_single_page.pdf', { type: 'application/pdf' })]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      document.getElementById('tabLayout')?.click();

      State.sheetPreset = 'SRA3'; State.sheetWidth = 320; State.sheetHeight = 450;
      State.printStyle = 'single'; State.duplexEnabled = false;
      const selStyle = document.getElementById('selectPrintStyle');
      if (selStyle) selStyle.value = 'single';
      State.mode = 'step_repeat'; State.impositionMode = 'step_repeat';
      if (window.state) { state.mode = 'step_repeat'; state.impositionMode = 'step_repeat'; }
      State.cols = 2; State.rows = 6; State.gutterX = 2; State.gutterY = 2;
      State.bleedMm = 0; State.autoBleed = false; State.bleedArtwork = false;
      State.cutContourEnabled = false; State.plotterMarks = false;
      recalculateImposition();
      if (typeof window.syncInlineQtyUI === 'function') window.syncInlineQtyUI(true);

      const sInp = Array.from(section?.querySelectorAll('.qty-page-input') || []);
      if (sInp[0]) { sInp[0].value = '4'; sInp[0].dispatchEvent(new Event('input', { bubbles: true })); }
      const sr4Slots = (window.getActiveSheetSlots ? window.getActiveSheetSlots() : State.slots) || [];
      const sr4Ok = sr4Slots.length === 4 && (window.renderedItemHitboxes?.length === 4) && sr4Slots.every(s => s.page === 1);

      // 1x1 auto-expand on live input
      document.getElementById('btnQtyResetAll')?.click();
      State.cols = 1; State.rows = 1;
      if (window.state) { state.cols = 1; state.rows = 1; }
      recalculateImposition();
      const sInp1 = Array.from(section?.querySelectorAll('.qty-page-input') || []);
      if (sInp1[0]) { sInp1[0].value = '4'; sInp1[0].dispatchEvent(new Event('input', { bubbles: true })); }
      const expSlots = (window.getActiveSheetSlots ? window.getActiveSheetSlots() : State.slots) || [];
      const exp1x1Ok = (State.cols * State.rows >= 4) && expSlots.length === 4 && (window.renderedItemHitboxes?.length === 4);

      // Part B: 2-page PDF in Sheetwise (Front / Back) -> displays pair "1–2"; typing 4 live -> 4x P.1 Front, 4x P.2 Back
      const doc2 = await PDFLib.PDFDocument.create();
      doc2.addPage([90 * mmToPt, 50 * mmToPt]).drawRectangle({ x: 8, y: 8, width: 70, height: 34, color: PDFLib.rgb(0.9, 0.2, 0.2) });
      doc2.addPage([90 * mmToPt, 50 * mmToPt]).drawRectangle({ x: 8, y: 8, width: 70, height: 34, color: PDFLib.rgb(0.2, 0.4, 0.9) });
      await window.handleFileUpload([new File([await doc2.save()], '13b_duplex_2page.pdf', { type: 'application/pdf' })]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      if (selStyle) { selStyle.value = 'sheetwise'; selStyle.dispatchEvent(new Event('change')); }
      State.cols = 2; State.rows = 6; State.gutterX = 2; State.gutterY = 2;
      recalculateImposition();
      if (typeof window.syncInlineQtyUI === 'function') window.syncInlineQtyUI(true);

      const d2Labels = Array.from(section?.querySelectorAll('#qtyPagesList span') || []).map(el => el.textContent.trim());
      const d2Inputs = Array.from(section?.querySelectorAll('.qty-page-input') || []);
      if (d2Inputs[0]) { d2Inputs[0].value = '4'; d2Inputs[0].dispatchEvent(new Event('input', { bubbles: true })); }
      const d2Front = (State.slots || []).filter(s => s.sheetIndex === 0 && s.side === 'front' && !s.deleted);
      const d2Back = (State.slots || []).filter(s => s.sheetIndex === 0 && s.side === 'back' && !s.deleted);
      const duplex2Ok = d2Inputs.length === 1 && d2Labels[0] === '1–2' &&
        d2Front.length === 4 && d2Front.every(s => s.page === 1) &&
        d2Back.length === 4 && d2Back.every(s => s.page === 2);

      // Part C: 4-page PDF in Sheetwise (Front / Back) -> pairs "1–2" & "3–4"; setting 4 & 4 -> Front: 4xP1+4xP3, Back: 4xP2+4xP4 + PDF parity
      const doc4 = await PDFLib.PDFDocument.create();
      for (let i = 0; i < 4; i++) {
        doc4.addPage([90 * mmToPt, 50 * mmToPt]).drawRectangle({ x: 8, y: 8, width: 70, height: 34, color: PDFLib.rgb(0.2 * (i + 1), 0.3, 0.8 - 0.15 * i) });
      }
      await window.handleFileUpload([new File([await doc4.save()], '13c_duplex_4page.pdf', { type: 'application/pdf' })]);
      document.getElementById('importCropModal')?.classList.add('hidden');
      if (selStyle) { selStyle.value = 'sheetwise'; selStyle.dispatchEvent(new Event('change')); }
      State.cols = 2; State.rows = 6; State.gutterX = 2; State.gutterY = 2;
      recalculateImposition();
      if (typeof window.syncInlineQtyUI === 'function') window.syncInlineQtyUI(true);

      const d4Labels = Array.from(section?.querySelectorAll('#qtyPagesList span') || []).map(el => el.textContent.trim());
      const d4Inputs = Array.from(section?.querySelectorAll('.qty-page-input') || []);
      if (d4Inputs[0]) { d4Inputs[0].value = '4'; d4Inputs[0].dispatchEvent(new Event('input', { bubbles: true })); }
      if (d4Inputs[1]) { d4Inputs[1].value = '4'; d4Inputs[1].dispatchEvent(new Event('input', { bubbles: true })); }
      const d4FrontPages = (State.slots || []).filter(s => s.sheetIndex === 0 && s.side === 'front' && !s.deleted).map(s => s.page);
      const d4BackPages = (State.slots || []).filter(s => s.sheetIndex === 0 && s.side === 'back' && !s.deleted).map(s => s.page);
      const expF = [1, 1, 1, 1, 3, 3, 3, 3];
      const expB = [2, 2, 2, 2, 4, 4, 4, 4];
      const duplex4Ok = d4Inputs.length === 2 && d4Labels[0] === '1–2' && d4Labels[1] === '3–4' &&
        d4FrontPages.length === 8 && expF.every((v, i) => d4FrontPages[i] === v) &&
        d4BackPages.length === 8 && expB.every((v, i) => d4BackPages[i] === v);

      // Verify exported PDF for 4-page duplex (Page 1 Front: 4xP1+4xP3, Page 2 Back: 4xP2+4xP4)
      const embeddedMap = new WeakMap();
      const pageDraws = new Map();
      const origEmbedPage = PDFLib.PDFDocument.prototype.embedPage;
      const origDrawPage = PDFLib.PDFPage.prototype.drawPage;
      const origDl = window.triggerRealDownload;
      let capturedBlob = null;
      PDFLib.PDFDocument.prototype.embedPage = async function(srcPage, ...rest) {
        const res = await origEmbedPage.call(this, srcPage, ...rest);
        const srcDoc = srcPage && srcPage.doc;
        const idx = srcDoc ? srcDoc.getPages().indexOf(srcPage) : -1;
        embeddedMap.set(res, idx + 1);
        return res;
      };
      PDFLib.PDFPage.prototype.drawPage = function(embedded, ...rest) {
        if (embeddedMap.has(embedded)) {
          const arr = pageDraws.get(this) || [];
          arr.push(embeddedMap.get(embedded));
          pageDraws.set(this, arr);
        }
        return origDrawPage.call(this, embedded, ...rest);
      };
      window.triggerRealDownload = (blob) => { capturedBlob = blob; };
      try {
        await window.downloadImpositionPDF();
      } finally {
        PDFLib.PDFDocument.prototype.embedPage = origEmbedPage;
        PDFLib.PDFPage.prototype.drawPage = origDrawPage;
        window.triggerRealDownload = origDl;
      }
      const pdfPagesDrawn = Array.from(pageDraws.values());
      const pdfFront = pdfPagesDrawn[0] || [];
      const pdfBack = pdfPagesDrawn[1] || [];
      const pdfDuplex4Ok = Boolean(capturedBlob) && pdfPagesDrawn.length === 2 &&
        pdfFront.filter(n => n === 1).length === 4 && pdfFront.filter(n => n === 3).length === 4 &&
        pdfBack.filter(n => n === 2).length === 4 && pdfBack.filter(n => n === 4).length === 4;

      // Switching Print Style to single immediately updates inputs to 4 individual pages (P.1..P.4)
      if (selStyle) { selStyle.value = 'single'; selStyle.dispatchEvent(new Event('change')); }
      const simplexSwitchOk = (section?.querySelectorAll('.qty-page-input').length === 4);

      // Verify Layout tab zero vertical overflow on 1920x1080
      const sc = document.getElementById('inspectorScrollContainer');
      const layoutNoOverflow1080 = sc ? (sc.scrollHeight <= sc.clientHeight + 1) : true;

      // Clean up
      document.getElementById('btnQtyResetAll')?.click();

      return {
        ok: noApplyBtnOk && sr4Ok && exp1x1Ok && duplex2Ok && duplex4Ok && pdfDuplex4Ok && simplexSwitchOk && layoutNoOverflow1080,
        noApplyBtnOk, sr4Ok, exp1x1Ok, duplex2Ok, duplex4Ok, pdfDuplex4Ok, simplexSwitchOk, layoutNoOverflow1080
      };
    });
    if (prevVpQty) await page.setViewportSize(prevVpQty);
    record('Live Page Quantities & Duplex Front/Back Pairing', qtyCopiesCheck.ok, `noApply=${qtyCopiesCheck.noApplyBtnOk}, sr4=${qtyCopiesCheck.sr4Ok}, exp1x1=${qtyCopiesCheck.exp1x1Ok}, dup2=${qtyCopiesCheck.duplex2Ok}, dup4=${qtyCopiesCheck.duplex4Ok}, pdfDup4=${qtyCopiesCheck.pdfDuplex4Ok}, simplexSw=${qtyCopiesCheck.simplexSwitchOk}, ov1080=${qtyCopiesCheck.layoutNoOverflow1080}`);

    // 5f. i18n EN/LT regression test
    await page.evaluate(() => {
      const tc = document.getElementById('toastContainer');
      if (tc) tc.innerHTML = '';
    });
    await page.click('#btnLangEn');
    await page.evaluate(() => {
      if (typeof window.fitSheetToFile === 'function') window.fitSheetToFile(false);
    });
    const enLeaks = await page.evaluate(() => {
      const ltRe = /[ąčęėįšųūžĄČĘĖĮŠŲŪŽ]/;
      const out = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const t = n.textContent.trim();
        if (!t || !ltRe.test(t)) continue;
        const el = n.parentElement;
        if (!el || el.closest('script, style, .hidden')) continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        out.push(`${el.id || el.tagName}:${t.slice(0, 30)}`);
      }
      return out;
    });
    await page.click('#btnLangLt');
    const ltCheck = await page.evaluate(() => {
      const lbl = document.getElementById('lblMatchSheetToFile')?.textContent?.trim() || '';
      return lbl.includes('Lankas');
    });
    record(
      'i18n EN/LT Switch',
      enLeaks.length === 0 && ltCheck,
      `enLeaks=${enLeaks.length}${enLeaks.length ? ' (' + enLeaks.slice(0, 3).join(', ') + ')' : ''}, ltOk=${ltCheck}`
    );

    // 6. Console & page errors
    record(
      'Console & Runtime Errors',
      pageErrors.length === 0 && consoleErrors.length === 0,
      `pageerror=${pageErrors.length}, console.error=${consoleErrors.length}`
    );
  } catch (err) {
    record('Unhandled Exception', false, err?.message || String(err));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await fs.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
  }

  process.exitCode = results.some((r) => !r.passed) ? 1 : 0;
}

run();
