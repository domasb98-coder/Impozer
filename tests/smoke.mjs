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
        { rawW: 90, rawH: 50, rotate: 0, label: '90x50 #1' },
        { rawW: 90, rawH: 50, rotate: 0, label: '90x50 #2' },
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

    // Spy on PDFLib.PDFPage.prototype.drawPage to verify uniform xScale === yScale
    await page.evaluate(() => {
      window.__drawPageCalls = [];
      const proto = window.PDFLib?.PDFPage?.prototype;
      if (proto && !proto.__smokeWrapped) {
        const origDrawPage = proto.drawPage;
        proto.drawPage = function(embeddedPage, options = {}) {
          window.__drawPageCalls.push({
            hasWidth: options && Object.prototype.hasOwnProperty.call(options, 'width') && options.width !== undefined,
            hasHeight: options && Object.prototype.hasOwnProperty.call(options, 'height') && options.height !== undefined,
            xScale: options?.xScale,
            yScale: options?.yScale,
          });
          return origDrawPage.call(this, embeddedPage, options);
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
        pdfPagesMeta: (s.pdfPages || []).map((p) => ({
          pageNumber: p.pageNumber,
          widthMm: Number(p.widthMm ?? p.width),
          heightMm: Number(p.heightMm ?? p.height),
        })),
        slots: (s.slots || []).map((sl) => ({
          id: sl.id,
          page: sl.page,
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

    // 4. Reset check (no confirm(), pages/slots == 0, counter == "1 / 1")
    const dialogsBefore = dialogs.length;
    const resetSel = (await page.locator('#btnTopReset').count()) > 0 ? '#btnTopReset' : '#btnResetAll';
    await page.locator(resetSel).click({ timeout: 10000 });
    await page.waitForTimeout(300);

    const resetDialogs = dialogs.slice(dialogsBefore);
    const postReset = await page.evaluate(() => {
      const s = window.State || {};
      const counter =
        document.getElementById('sheetDisplay') ||
        document.getElementById('currentSheetLabel') ||
        document.querySelector('.sheet-counter');
      return {
        pdfPagesLen: Array.isArray(s.pdfPages) ? s.pdfPages.length : 0,
        docPagesLen: Array.isArray(s.docPages) ? s.docPages.length : 0,
        slotsLen: Array.isArray(s.slots) ? s.slots.length : 0,
        counterText: (counter?.textContent || '').trim(),
      };
    });

    record(
      'Reset State & Counter',
      resetDialogs.length === 0 &&
        postReset.pdfPagesLen === 0 &&
        postReset.docPagesLen === 0 &&
        postReset.slotsLen === 0 &&
        postReset.counterText === '1 / 1',
      `dialogs=${resetDialogs.length}, pdfPages=${postReset.pdfPagesLen}, slots=${postReset.slotsLen}, counter="${postReset.counterText}"`
    );

    // 5. Console & page errors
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
