import { useEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// Served by the pdfjs-assets plugin in vite.config.js. wasmUrl is required for scanned PDFs
// (JBIG2 / JPEG 2000 images); without it those pages render blank.
const PDFJS_BASE = `${import.meta.env.BASE_URL}pdfjs/`;
const PDFJS_ASSETS = {
  wasmUrl: `${PDFJS_BASE}wasm/`,
  cMapUrl: `${PDFJS_BASE}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
  iccUrl: `${PDFJS_BASE}iccs/`,
};

/**
 * Renders every page of a PDF stacked vertically, scaled to the container width.
 * `renderOverlay(pageIndex, pageInfo)` draws absolutely-positioned content over each page;
 * pageInfo = { widthPt, heightPt, scale } is the displayed page size in PDF points (after rotation)
 * and the current CSS pixels per point.
 * `onPageDrop(pageIndex, fx, fy, pageInfo, dataTransfer)` handles a drag-and-drop onto a page,
 * with the drop point as fractions of the page; `dropType` is the dataTransfer type it accepts.
 * Overlay children should be positioned with percentages so they scale with the page.
 */
export default function PdfViewer({ load, renderOverlay, onPagesLoaded, onPageClick, onPageDrop, dropType, maxWidth = 900 }) {
  const [pdf, setPdf] = useState(null);
  const [pages, setPages] = useState([]);
  const [error, setError] = useState('');
  const wrapRef = useRef(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let task;
    (async () => {
      try {
        const data = await load();
        if (cancelled) return;
        task = pdfjs.getDocument({ data: new Uint8Array(data), ...PDFJS_ASSETS });
        const doc = await task.promise;
        const infos = [];
        for (let i = 1; i <= doc.numPages; i++) {
          const p = await doc.getPage(i);
          const vp = p.getViewport({ scale: 1 });
          infos.push({ widthPt: vp.width, heightPt: vp.height });
        }
        if (cancelled) return;
        setPdf(doc);
        setPages(infos);
        onPagesLoaded?.(infos);
      } catch (e) {
        if (!cancelled) setError(e.message || 'Could not load the PDF');
      }
    })();
    return () => {
      cancelled = true;
      task?.destroy().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  useEffect(() => {
    if (!wrapRef.current) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.min(maxWidth, Math.floor(entry.contentRect.width))));
    ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, [maxWidth]);

  if (error) return <div className="alert error">{error}</div>;

  return (
    <div className="pdf-viewer" ref={wrapRef}>
      {!pdf && <div className="center-block"><div className="spinner" /></div>}
      {pdf && width > 0 && pages.map((info, i) => (
        <PdfPage key={i} pdf={pdf} index={i} info={info} width={width} onClick={onPageClick} onDrop={onPageDrop} dropType={dropType}>
          {renderOverlay?.(i, { ...info, scale: width / info.widthPt })}
        </PdfPage>
      ))}
    </div>
  );
}

function PdfPage({ pdf, index, info, width, children, onClick, onDrop, dropType }) {
  const canvasRef = useRef(null);
  const height = Math.round((width * info.heightPt) / info.widthPt);

  useEffect(() => {
    let task;
    let cancelled = false;
    (async () => {
      const page = await pdf.getPage(index + 1);
      if (cancelled) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: (width / info.widthPt) * dpr });
      const canvas = canvasRef.current;
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      task = page.render({ canvas, viewport });
      await task.promise.catch(() => {});
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, index, width, info.widthPt]);

  const handleClick = (e) => {
    if (!onClick || e.target !== e.currentTarget) return;
    const r = e.currentTarget.getBoundingClientRect();
    onClick(index, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, info);
  };

  const accepts = (e) => onDrop && (!dropType || e.dataTransfer.types.includes(dropType));
  const handleDragOver = (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const handleDrop = (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    onDrop(index, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, info, e.dataTransfer);
  };

  return (
    <div className="pdf-page" style={{ width, height }} data-page={index}>
      <canvas ref={canvasRef} style={{ width, height }} />
      <div className="pdf-overlay" onClick={handleClick} onDragOver={handleDragOver} onDrop={handleDrop}>{children}</div>
      <div className="pdf-page-number">Page {index + 1}</div>
    </div>
  );
}
