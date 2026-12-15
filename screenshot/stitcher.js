/**
 * FUTURE XY AdBlocker - screenshot stitcher (offscreen document).
 *
 * Chrome allows one offscreen document per extension, so this module shares the
 * recorder's document (recorder/offscreen.html) and only answers messages tagged
 * `target: 'screenshot'`. Nothing here touches the page or storage:
 *
 *   · decode every captured section,
 *   · paint them onto one canvas at their real page offset (crop, scrollbar and
 *     device-pixel-ratio aware),
 *   · emit PNG, JPG or a one-page PDF,
 *   · return a blob URL for chrome.downloads plus a small preview for the popup.
 *
 * The canvas is allocated at the smallest safe resolution: very long pages are scaled
 * down to stay under the browser canvas limits instead of failing.
 */

const FXY = globalThis.FXY;
if (!FXY) {
  throw new Error('FUTURE XY constants missing in the screenshot stitcher.');
}

const MSG = FXY.MSG;
const SHOT = FXY.SCREENSHOT;

/** Blob URLs this document created; only those may be revoked. */
const owned = new Set();

// ------------------------------------------------------------------ helpers ----

function base64ToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) throw new Error('The captured image was empty.');
  const header = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  const mimeMatch = /data:([^;]+)/.exec(header);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime });
}

async function loadShot(dataUrl) {
  const blob = dataUrl.startsWith('data:') ? base64ToBlob(dataUrl) : await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function readDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('The preview image could not be read.'));
    reader.readAsDataURL(blob);
  });
}

function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}

/** One-page PDF that embeds the JPEG as a DCTDecode image XObject. */
function buildPdf(jpegBytes, width, height) {
  const ptWidth = Math.max(1, Math.round(width * 0.75 * 100) / 100);
  const ptHeight = Math.max(1, Math.round(height * 0.75 * 100) / 100);
  const encoder = new TextEncoder();
  const parts = [];
  let length = 0;
  const offsets = [];

  const pushText = (text) => {
    const bytes = encoder.encode(text);
    parts.push(bytes);
    length += bytes.length;
  };
  const pushBytes = (bytes) => {
    parts.push(bytes);
    length += bytes.length;
  };

  pushText('%PDF-1.4\n');
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const begin = (id, body) => {
    offsets[id] = length;
    pushText(`${id} 0 obj\n${body}\nendobj\n`);
  };

  begin(1, '<< /Type /Catalog /Pages 2 0 R >>');
  begin(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  begin(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptWidth} ${ptHeight}] /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>`
  );

  offsets[4] = length;
  pushText(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
  );
  pushBytes(jpegBytes);
  pushText('\nendstream\nendobj\n');

  const content = encoder.encode(`q\n${ptWidth} 0 0 ${ptHeight} 0 0 cm\n/Im0 Do\nQ\n`);
  offsets[5] = length;
  pushText(`5 0 obj\n<< /Length ${content.length} >>\nstream\n`);
  pushBytes(content);
  pushText('\nendstream\nendobj\n');

  const xref = length;
  let table = 'xref\n0 6\n0000000000 65535 f \n';
  for (let id = 1; id <= 5; id += 1) {
    table += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  table += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  pushText(table);

  return new Blob(parts, { type: 'application/pdf' });
}

// ------------------------------------------------------------------- stitch ----

async function stitch(payload) {
  const shots = Array.isArray(payload.shots) ? payload.shots : [];
  if (!shots.length) throw new Error('No page sections were captured.');

  const format = SHOT.FORMATS.includes(payload.format) ? payload.format : 'png';
  const quality = clamp(Number(payload.quality) || 92, 40, 100) / 100;
  const viewportWidth = Math.max(1, Number(payload.viewportWidth) || 1);
  const viewportHeight = Math.max(1, Number(payload.viewportHeight) || 1);
  const rangeTop = Number(payload.rangeTop) || 0;
  const rangeHeight = Math.max(1, Number(payload.rangeHeight) || 1);
  const cropLeft = Math.max(0, Number(payload.cropLeft) || 0);
  const cropWidth = Math.max(1, Number(payload.cropWidth) || viewportWidth);

  const bitmaps = [];
  try {
    for (const shot of shots) {
      bitmaps.push(await loadShot(String(shot.dataUrl || '')));
    }

    const first = bitmaps[0];
    if (!first || !first.width || !first.height) throw new Error('The captured image could not be decoded.');

    // Device pixels per CSS pixel, taken from the real capture so browser zoom,
    // page zoom and device pixel ratio all resolve to the same factor.
    const scaleX = first.width / viewportWidth;
    const scaleY = first.height / viewportHeight;

    let outWidth = Math.max(1, Math.round(cropWidth * scaleX));
    let outHeight = Math.max(1, Math.round(rangeHeight * scaleY));

    const shrink = Math.min(
      1,
      SHOT.MAX_DIM / outWidth,
      SHOT.MAX_DIM / outHeight,
      Math.sqrt(SHOT.MAX_AREA / (outWidth * outHeight))
    );
    const scaled = shrink < 0.999;
    const factor = scaled ? Math.max(0.05, shrink) : 1;

    outWidth = Math.max(1, Math.round(outWidth * factor));
    outHeight = Math.max(1, Math.round(outHeight * factor));

    let canvas;
    try {
      canvas = new OffscreenCanvas(outWidth, outHeight);
    } catch (error) {
      throw new Error('This page is too large to stitch into one image. Try Capture element or Select area.');
    }
    const context = canvas.getContext('2d', { alpha: format === 'png' });
    if (!context) throw new Error('Chrome could not create the stitching canvas.');

    context.fillStyle = payload.background || '#ffffff';
    context.fillRect(0, 0, outWidth, outHeight);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    const drawWidth = first.width * factor;
    const drawHeight = first.height * factor;
    const offsetX = -(cropLeft * scaleX) * factor;

    for (let index = 0; index < bitmaps.length; index += 1) {
      const bitmap = bitmaps[index];
      const top = Number(shots[index].top) || 0;
      const y = (top - rangeTop) * scaleY * factor;
      // Later sections overwrite the overlap, which matches what the viewport showed.
      context.drawImage(bitmap, offsetX, y, drawWidth, drawHeight);
    }

    const previewWidth = Math.max(1, Math.min(420, outWidth));
    const previewHeight = Math.max(1, Math.round(outHeight * (previewWidth / outWidth)));
    const previewCanvas = new OffscreenCanvas(previewWidth, previewHeight);
    const previewContext = previewCanvas.getContext('2d');
    if (previewContext) {
      previewContext.fillStyle = format === 'png' ? 'rgba(0,0,0,0)' : payload.background || '#ffffff';
      if (format !== 'png') previewContext.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
      previewContext.drawImage(canvas, 0, 0, previewCanvas.width, previewCanvas.height);
    }
    const previewBlob = previewContext
      ? await previewCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 })
      : null;
    const preview = previewBlob ? await readDataUrl(previewBlob) : '';

    let blob;
    let extension;
    let mime;
    if (format === 'pdf') {
      const jpegCanvas = new OffscreenCanvas(outWidth, outHeight);
      const jpegContext = jpegCanvas.getContext('2d');
      if (!jpegContext) throw new Error('Chrome could not build the PDF image.');
      jpegContext.fillStyle = '#ffffff';
      jpegContext.fillRect(0, 0, outWidth, outHeight);
      jpegContext.drawImage(canvas, 0, 0);
      const jpegBlob = await jpegCanvas.convertToBlob({ type: 'image/jpeg', quality });
      const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
      blob = buildPdf(bytes, outWidth, outHeight);
      extension = 'pdf';
      mime = 'application/pdf';
    } else if (format === 'jpg') {
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      extension = 'jpg';
      mime = 'image/jpeg';
    } else {
      blob = await canvas.convertToBlob({ type: 'image/png' });
      extension = 'png';
      mime = 'image/png';
    }

    if (!blob || !blob.size) throw new Error('The stitched image was empty.');

    const url = URL.createObjectURL(blob);
    owned.add(url);

    return {
      ok: true,
      url,
      mime,
      extension,
      size: blob.size,
      width: outWidth,
      height: outHeight,
      scaled,
      scaleFactor: factor,
      preview,
      shots: bitmaps.length
    };
  } finally {
    for (const bitmap of bitmaps) {
      try {
        bitmap.close();
      } catch (error) {
        /* already closed */
      }
    }
  }
}

function release(url) {
  const target = String(url || '');
  if (!owned.has(target)) return { released: false };
  owned.delete(target);
  try {
    URL.revokeObjectURL(target);
  } catch (error) {
    /* already revoked */
  }
  return { released: true };
}

// --------------------------------------------------------------- messaging ----

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'screenshot') return false;

  if (message.type === MSG.SCREENSHOT_STITCH) {
    stitch(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: (error && error.message) || 'Stitching failed.' }));
    return true;
  }

  if (message.type === MSG.SCREENSHOT_RELEASE) {
    sendResponse({ ok: true, ...release(message.payload && message.payload.url) });
    return false;
  }

  return false;
});
