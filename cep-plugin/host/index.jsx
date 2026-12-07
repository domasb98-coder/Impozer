// Impozer Pro - Adobe Illustrator ExtendScript Host Bridge (ES3)

function _impozerEscapeJson(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function _impozerJsonResult(ok, fields) {
  var parts = ['"ok":' + (ok ? 'true' : 'false')];
  for (var k in fields) {
    if (fields.hasOwnProperty(k)) {
      parts.push('"' + _impozerEscapeJson(k) + '":"' + _impozerEscapeJson(fields[k]) + '"');
    }
  }
  return '{' + parts.join(',') + '}';
}

/**
 * Exports a copy of the active Illustrator document to Folder.temp + "/impozer_ai_input.pdf"
 * without modifying or overwriting the user's open .ai file.
 */
function exportActiveDocToTempPdf() {
  var prevInteraction = app.userInteractionLevel;
  try {
    if (!app.documents || app.documents.length === 0) {
      return _impozerJsonResult(false, { error: 'No open Illustrator document.' });
    }

    var activeDoc = app.activeDocument;
    var docName = activeDoc.name || 'Untitled.ai';
    var docFolder = '';
    var origFile = null;
    try {
      if (activeDoc.fullName && activeDoc.fullName.exists) {
        origFile = activeDoc.fullName;
        docFolder = origFile.parent ? origFile.parent.fsName : '';
      }
    } catch (_) {}

    if (!origFile || !origFile.exists) {
      return _impozerJsonResult(false, {
        error: 'Please save your Illustrator document (Ctrl+S) first so Impozer Pro can export a clean PDF copy without altering your open file.'
      });
    }

    if (!activeDoc.saved) {
      return _impozerJsonResult(false, {
        error: 'Document has unsaved changes. Press Ctrl+S first so Impozer Pro loads your latest edits.'
      });
    }

    var tempPdfPath = Folder.temp.fsName + '/impozer_ai_input.pdf';
    var tempPdfFile = new File(tempPdfPath);
    if (tempPdfFile.exists) {
      try { tempPdfFile.remove(); } catch (_) {}
    }

    // Copy the saved .ai file to a temporary file so saveAs(PDF) never touches the user's open .ai document
    var extMatch = origFile.name.match(/\.[^\.]+$/);
    var copyExt = extMatch ? extMatch[0] : '.ai';
    var tempCopyFile = new File(Folder.temp.fsName + '/impozer_ai_work_copy' + copyExt);
    if (tempCopyFile.exists) {
      try { tempCopyFile.remove(); } catch (_) {}
    }
    if (!origFile.copy(tempCopyFile)) {
      return _impozerJsonResult(false, { error: 'Failed to copy active document to temp folder.' });
    }

    app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
    var workDoc = null;
    try {
      workDoc = app.open(tempCopyFile);
      var pdfOpts = new PDFSaveOptions();
      pdfOpts.compatibility = PDFCompatibility.ACROBAT7;
      pdfOpts.preserveEditability = false;
      pdfOpts.trimMarks = false;
      pdfOpts.registrationMarks = false;
      pdfOpts.colorBars = false;
      pdfOpts.pageInformation = false;
      pdfOpts.viewAfterSaving = false;
      try {
        if (activeDoc.documentBleedOffsetRect) {
          pdfOpts.bleedOffsetRect = activeDoc.documentBleedOffsetRect;
        }
      } catch (_) {}

      workDoc.saveAs(tempPdfFile, pdfOpts);
    } finally {
      if (workDoc) {
        try { workDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (_) {}
      }
      try { if (tempCopyFile.exists) tempCopyFile.remove(); } catch (_) {}
      try { activeDoc.activate(); } catch (_) {}
      app.userInteractionLevel = prevInteraction;
    }

    if (!tempPdfFile.exists) {
      return _impozerJsonResult(false, { error: 'Temporary PDF export failed.' });
    }

    return _impozerJsonResult(true, {
      path: tempPdfFile.fsName,
      docName: docName,
      docFolder: docFolder
    });
  } catch (err) {
    try { app.userInteractionLevel = prevInteraction; } catch (_) {}
    return _impozerJsonResult(false, { error: String(err && err.message ? err.message : err) });
  }
}

/**
 * Opens an exported PDF file inside Adobe Illustrator.
 */
function openPdfInIllustrator(filePath) {
  try {
    var f = new File(filePath);
    if (!f.exists) {
      return _impozerJsonResult(false, { error: 'File not found: ' + filePath });
    }
    app.open(f);
    return _impozerJsonResult(true, { path: f.fsName });
  } catch (err) {
    return _impozerJsonResult(false, { error: String(err && err.message ? err.message : err) });
  }
}
