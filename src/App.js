import React, { useRef, useState, useEffect, useCallback } from 'react'
import JSZip from 'jszip'
import { saveAs } from 'file-saver'

// ───────────────────────────────────────────────────────────
// ユーティリティ
// ───────────────────────────────────────────────────────────
const generateRandomFileName = (ext) => {
  const timestamp = Date.now()
  const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(16)
  return `tiala_${timestamp}_${random}.${ext}`
}

// ★ JPEGバイナリからEXIF（APP1セグメント）を抽出する
const extractExifSegment = (arrayBuffer) => {
  const view = new DataView(arrayBuffer)
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return null // JPEGではない

  let offset = 2
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false)
    if (marker === 0xffda || marker === 0xffd9) break // SOS または EOI に到達

    const length = view.getUint16(offset + 2, false)
    if (offset + 2 + length > view.byteLength) break

    // APP1 (0xFFE1) かつ "Exif\0\0" で始まるセグメントを探す
    if (
      marker === 0xffe1 &&
      length >= 8 &&
      view.getUint32(offset + 4, false) === 0x45786966 && // "Exif"
      view.getUint16(offset + 8, false) === 0x0000
    ) {
      const segBytes = new Uint8Array(arrayBuffer.slice(offset, offset + 2 + length))
      // Canvas描画後は画像が既に正立しているため、二重回転を防ぐ目的でOrientation(0x0112)を1に書き換える
      resetExifOrientation(segBytes)
      return segBytes
    }
    offset += 2 + length
  }
  return null
}

// ★ EXIF内のOrientationタグを 1（通常）にリセット
const resetExifOrientation = (segBytes) => {
  try {
    const view = new DataView(segBytes.buffer, segBytes.byteOffset, segBytes.byteLength)
    const tiffStart = 10 // marker(2) + length(2) + "Exif\0\0"(6)
    if (tiffStart + 8 > view.byteLength) return

    const byteOrder = view.getUint16(tiffStart, false)
    const littleEndian = byteOrder === 0x4949 // "II"
    if (!littleEndian && byteOrder !== 0x4d4d) return // "MM" 以外は無視

    const ifdOffset = view.getUint32(tiffStart + 4, littleEndian)
    const dirStart = tiffStart + ifdOffset
    if (dirStart + 2 > view.byteLength) return

    const entries = view.getUint16(dirStart, littleEndian)
    for (let i = 0; i < entries; i++) {
      const entryOffset = dirStart + 2 + i * 12
      if (entryOffset + 12 > view.byteLength) break
      const tag = view.getUint16(entryOffset, littleEndian)
      if (tag === 0x0112) {
        // Orientation tag (SHORT = 3)
        view.setUint16(entryOffset + 8, 1, littleEndian)
        break
      }
    }
  } catch {
    // 解析に失敗してもそのままEXIFを返す
  }
}

// ★ 書き出したJPEGのBlobにEXIF（APP1）を先頭へ挿入する
const insertExifIntoJpegBlob = async (blob, exifSegment) => {
  if (!exifSegment) return blob
  const outBuf = await blob.arrayBuffer()
  const outView = new DataView(outBuf)
  if (outView.byteLength < 2 || outView.getUint16(0, false) !== 0xffd8) return blob

  // SOI(2バイト)の直後にAPP1(EXIF)を差し込み、残りを続ける
  const soi = outBuf.slice(0, 2)
  const rest = outBuf.slice(2)
  return new Blob([soi, exifSegment, rest], { type: 'image/jpeg' })
}

const FRAME_PRESETS = [
  { label: 'XS', pct: 3 },
  { label: 'S', pct: 5 },
  { label: 'M', pct: 8 },
  { label: 'L', pct: 12 },
  { label: 'XL', pct: 16 },
]

const POSITION_PRESETS = [
  { label: '中央', x: 0, y: 0 },
  { label: '上寄せ', x: 0, y: -100 },
  { label: '下寄せ', x: 0, y: 100 },
  { label: '左寄せ', x: -100, y: 0 },
  { label: '右寄せ', x: 100, y: 0 },
]

const USE_CASE_TEMPLATES = [
  { label: 'インスタ用', framePct: 8, offsetX: 0, offsetY: 0 },
]

const RATIO_PRESETS = [
  { label: '1:1', w: 1, h: 1 },
  { label: '4:5', w: 4, h: 5 },
  { label: '3:4', w: 3, h: 4 },
  { label: '16:9', w: 16, h: 9 },
  { label: '9:16', w: 9, h: 16 },
]

const computeLayout = (img, outputSize, framePct, offsetX, offsetY, ratio) => {
  const canvasW = ratio.w >= ratio.h ? outputSize : Math.round(outputSize * (ratio.w / ratio.h))
  const canvasH = ratio.w >= ratio.h ? Math.round(outputSize * (ratio.h / ratio.w)) : outputSize
  const border = Math.round((framePct / 100) * Math.min(canvasW, canvasH))
  const innerW = canvasW - border * 2
  const innerH = canvasH - border * 2
  const scale = Math.min(innerW / img.width, innerH / img.height)
  const w = img.width * scale
  const h = img.height * scale
  const maxSlackX = (innerW - w) / 2
  const maxSlackY = (innerH - h) / 2
  const dx = maxSlackX * (offsetX / 100)
  const dy = maxSlackY * (offsetY / 100)
  const x = border + (innerW - w) / 2 + dx
  const y = border + (innerH - h) / 2 + dy
  return { canvasW, canvasH, border, innerW, innerH, w, h, x, y, maxSlackX, maxSlackY }
}

export default function PhotoFrameSite() {
  const canvasRef = useRef(null)
  const dragState = useRef(null)

  const [images, setImages] = useState([]) // [{ id, file, image, url, exifSegment }]
  const [framePct, setFramePct] = useState(8)
  const [outputSize, setOutputSize] = useState(2000)
  const [format, setFormat] = useState('jpeg')
  const [quality, setQuality] = useState(0.92)
  const [ratio, setRatio] = useState(RATIO_PRESETS[0])
  const [offsetX, setOffsetX] = useState(0)
  const [offsetY, setOffsetY] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [isPositioning, setIsPositioning] = useState(false)
  const [autoDownload, setAutoDownload] = useState(true)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [pendingReady, setPendingReady] = useState(false)

  // ✅ ファイル選択時（EXIFも同時に読み取る）
  const handleFiles = (files) => {
    if (!files || !files.length) return
    const list = Array.from(files)
    const imgs = []

    list.forEach(async (f) => {
      let exifSegment = null
      try {
        const buf = await f.arrayBuffer()
        exifSegment = extractExifSegment(buf)
      } catch {
        exifSegment = null
      }

      const url = URL.createObjectURL(f)
      const img = new Image()
      img.onload = () => {
        imgs.push({
          id: `${Date.now()}-${Math.random()}`,
          file: f,
          image: img,
          url,
          exifSegment,
        })
        if (imgs.length === list.length) {
          setImages(imgs)
          setPendingReady(true)
        }
      }
      img.src = url
    })
  }

  // ✅ クリップボードからの貼り付け（Ctrl+V / Cmd+V）
  useEffect(() => {
    const onPaste = (e) => {
      const items = e.clipboardData?.items
      if (!items) return
      const files = []
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) files.push(file)
        }
      }
      if (files.length) {
        e.preventDefault()
        handleFiles(files)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const removeImage = (id) => {
    setImages((prev) => {
      const target = prev.find((i) => i.id === id)
      if (target) URL.revokeObjectURL(target.url)
      return prev.filter((i) => i.id !== id)
    })
  }

  const clearAll = () => {
    images.forEach((i) => URL.revokeObjectURL(i.url))
    setImages([])
    setPendingReady(false)
  }

  const onDrop = (e) => {
    e.preventDefault()
    setDragging(false)
    handleFiles(e.dataTransfer.files)
  }

  const drawFrameToCanvas = (canvas, img, ox = offsetX, oy = offsetY) => {
    const ctx = canvas.getContext('2d')
    const { canvasW, canvasH, x, y, w, h } = computeLayout(img, outputSize, framePct, ox, oy, ratio)
    canvas.width = canvasW
    canvas.height = canvasH
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvasW, canvasH)
    ctx.drawImage(img, x, y, w, h)
  }

  const drawToBlob = (item) => {
    return new Promise((resolve) => {
      const canvas = document.createElement('canvas')
      drawFrameToCanvas(canvas, item.image)
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png'
      canvas.toBlob(
        async (blob) => {
          if (blob && format === 'jpeg' && item.exifSegment) {
            const withExif = await insertExifIntoJpegBlob(blob, item.exifSegment)
            resolve(withExif)
          } else {
            resolve(blob)
          }
        },
        mime,
        format === 'jpeg' ? quality : undefined
      )
    })
  }

  const drawPreview = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || images.length !== 1) return
    drawFrameToCanvas(canvas, images[0].image)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [images, framePct, outputSize, format, quality, offsetX, offsetY, ratio])

  useEffect(() => {
    drawPreview()
  }, [drawPreview])

  // ✅ 単体ダウンロード
  const downloadSingle = async (item) => {
    const blob = await drawToBlob(item)
    const ext = format === 'jpeg' ? 'jpg' : 'png'
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = generateRandomFileName(ext)
    a.click()
    URL.revokeObjectURL(url)
  }

  // ✅ 複数 → ZIP（進捗つき）
  const downloadZip = async (imageList) => {
    setLoading(true)
    setProgress({ done: 0, total: imageList.length })
    try {
      const zip = new JSZip()
      let done = 0
      for (const item of imageList) {
        const blob = await drawToBlob(item)
        if (blob) {
          const ext = format === 'jpeg' ? 'jpg' : 'png'
          zip.file(generateRandomFileName(ext), blob)
        }
        done += 1
        setProgress({ done, total: imageList.length })
      }
      const content = await zip.generateAsync({ type: 'blob' })
      saveAs(content, generateRandomFileName('zip'))
    } finally {
      setLoading(false)
    }
  }

  const runDownload = async () => {
    if (images.length === 0) return
    if (images.length === 1) {
      setLoading(true)
      await downloadSingle(images[0])
      setLoading(false)
    } else {
      await downloadZip(images)
    }
    setPendingReady(false)
  }

  useEffect(() => {
    if (!autoDownload || !pendingReady || images.length === 0) return
    const timer = setTimeout(() => {
      runDownload()
    }, 400)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingReady, autoDownload])

  const onPreviewPointerDown = (e) => {
    if (images.length !== 1) return
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const layout = computeLayout(images[0].image, outputSize, framePct, offsetX, offsetY, ratio)
    const displayScale = rect.width / layout.canvasW
    dragState.current = {
      startX: e.clientX,
      startY: e.clientY,
      startOffsetX: offsetX,
      startOffsetY: offsetY,
      maxSlackX: layout.maxSlackX,
      maxSlackY: layout.maxSlackY,
      displayScale,
    }
    setIsPositioning(true)
    canvas.setPointerCapture(e.pointerId)
  }

  const onPreviewPointerMove = (e) => {
    const st = dragState.current
    if (!st) return
    const dxPx = (e.clientX - st.startX) / st.displayScale
    const dyPx = (e.clientY - st.startY) / st.displayScale
    const nextX = st.maxSlackX > 0 ? st.startOffsetX + (dxPx / st.maxSlackX) * 100 : st.startOffsetX
    const nextY = st.maxSlackY > 0 ? st.startOffsetY + (dyPx / st.maxSlackY) * 100 : st.startOffsetY
    setOffsetX(Math.max(-100, Math.min(100, Math.round(nextX))))
    setOffsetY(Math.max(-100, Math.min(100, Math.round(nextY))))
  }

  const onPreviewPointerUp = (e) => {
    dragState.current = null
    setIsPositioning(false)
    const canvas = canvasRef.current
    if (canvas && canvas.hasPointerCapture?.(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId)
    }
  }

  const canDrag = images.length === 1

  return (
    <div className="tiala-root min-h-screen flex flex-col items-center justify-between px-4 py-10 sm:px-8 sm:py-14">
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;1,400&family=Zen+Kaku+Gothic+New:wght@400;500;700&family=JetBrains+Mono:wght@400;500&display=swap');

        .tiala-root {
          background-color: #F4F2EE;
          background-image: radial-gradient(rgba(28, 27, 25, 0.035) 1px, transparent 1px);
          background-size: 24px 24px;
          color: #1C1B19;
          font-family: 'Zen Kaku Gothic New', sans-serif;
        }
        .tiala-display {
          font-family: 'Cormorant Garamond', serif;
        }
        .tiala-mono {
          font-family: 'JetBrains Mono', monospace;
          letter-spacing: 0.04em;
        }
        .tiala-card {
          background: rgba(255, 255, 255, 0.86);
          backdrop-filter: blur(12px);
          border: 1px solid rgba(28, 27, 25, 0.08);
          box-shadow: 0 24px 60px -28px rgba(28, 27, 25, 0.14), 0 4px 16px -6px rgba(28, 27, 25, 0.05);
        }
        .tiala-mat {
          background: #EAE7E0;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.6);
        }
        .tiala-paper {
          background: #FFFFFF;
          box-shadow: 0 18px 40px -16px rgba(28, 27, 25, 0.22), 0 2px 6px rgba(28, 27, 25, 0.06);
          transition: transform 0.25s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.25s ease;
        }
        .tiala-corner {
          position: absolute;
          width: 12px;
          height: 12px;
          border-color: #9C3D2F;
          opacity: 0.55;
          pointer-events: none;
        }
        .tiala-corner.tl { top: -8px; left: -8px; border-top: 1px solid; border-left: 1px solid; }
        .tiala-corner.tr { top: -8px; right: -8px; border-top: 1px solid; border-right: 1px solid; }
        .tiala-corner.bl { bottom: -8px; left: -8px; border-bottom: 1px solid; border-left: 1px solid; }
        .tiala-corner.br { bottom: -8px; right: -8px; border-bottom: 1px solid; border-right: 1px solid; }

        .tiala-btn {
          transition: all 0.18s cubic-bezier(0.22, 1, 0.36, 1);
        }
        .tiala-canvas-wrap:active {
          cursor: grabbing;
        }

        /* カスタムレンジスライダー */
        .tiala-range {
          -webkit-appearance: none;
          appearance: none;
          width: 100%;
          height: 2px;
          background: #D9D5CC;
          border-radius: 999px;
          outline: none;
        }
        .tiala-range::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 14px;
          height: 14px;
          border-radius: 999px;
          background: #1C1B19;
          border: 2px solid #FFFFFF;
          box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
          cursor: pointer;
          transition: transform 0.15s ease, background-color 0.15s ease;
        }
        .tiala-range::-webkit-slider-thumb:hover {
          transform: scale(1.18);
          background: #9C3D2F;
        }
        .tiala-range::-moz-range-thumb {
          width: 14px;
          height: 14px;
          border-radius: 999px;
          background: #1C1B19;
          border: 2px solid #FFFFFF;
          box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
          cursor: pointer;
          transition: transform 0.15s ease, background-color 0.15s ease;
        }
        .tiala-range::-moz-range-thumb:hover {
          transform: scale(1.18);
          background: #9C3D2F;
        }

        /* スクロールバー控えめ化 */
        .tiala-scroll::-webkit-scrollbar { height: 4px; width: 4px; }
        .tiala-scroll::-webkit-scrollbar-thumb { background: #D1CCC2; border-radius: 999px; }

        @media (prefers-reduced-motion: reduce) {
          .tiala-btn, .tiala-paper, .tiala-spin { transition: none !important; animation: none !important; }
        }
      `}</style>

      {/* ローディングオーバーレイ */}
      {loading && (
        <div className="fixed inset-0 bg-[#F4F2EE]/85 backdrop-blur-md flex flex-col items-center justify-center z-50">
          <div className="tiala-spin w-8 h-8 border-[1.5px] border-[#D9D5CC] border-t-[#1C1B19] rounded-full animate-spin mb-5" />
          <p className="tiala-display italic text-xl text-[#1C1B19] tracking-wide mb-1">
            Preparing your print
          </p>
          <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#78736A] uppercase">
            {progress.total > 1 ? `Archiving … ${progress.done} / ${progress.total}` : 'Exporting …'}
          </p>
        </div>
      )}

      <div className="w-full max-w-[1080px] flex flex-col items-center">
        {/* ヘッダー */}
        <header className="w-full flex flex-col items-center text-center mb-9 sm:mb-12">
          <div className="flex items-center gap-3 mb-2">
            <span className="h-px w-6 bg-[#9C3D2F]/45" />
            <span className="tiala-mono text-[10px] tracking-[0.34em] text-[#9C3D2F] uppercase">
              Frame Studio
            </span>
            <span className="h-px w-6 bg-[#9C3D2F]/45" />
          </div>
          <h1 className="tiala-display text-4xl sm:text-5xl font-medium tracking-[0.04em] text-[#1C1B19] leading-none">
            TIALA
          </h1>
          <p className="text-[12px] text-[#78736A] mt-3 tracking-wide">
            ドラッグ＆ドロップ、ファイル選択、または <span className="tiala-mono text-[11px] px-1.5 py-0.5 rounded bg-black/[0.04] text-[#1C1B19]">Ctrl+V</span> で画像を配置
          </p>
        </header>

        {/* メインカード */}
        <main
          onDrop={onDrop}
          onDragOver={(e) => e.preventDefault()}
          onDragEnter={() => setDragging(true)}
          onDragLeave={() => setDragging(false)}
          className={[
            'tiala-card w-full rounded-[6px] overflow-hidden transition-all duration-200',
            dragging ? 'ring-2 ring-[#9C3D2F]/60 scale-[1.005]' : '',
          ].join(' ')}
        >
          <div className="flex flex-col lg:flex-row">
            {/* 左：プレビューステージ（暗室／ギャラリーのマット台） */}
            <section className="tiala-mat lg:w-[54%] p-7 sm:p-12 flex flex-col justify-between relative">
              <div className="w-full flex items-center justify-between mb-6">
                <div className="flex items-center gap-2">
                  <span className={`w-1.5 h-1.5 rounded-full ${images.length > 0 ? 'bg-[#9C3D2F]' : 'bg-[#BDB7AC]'}`} />
                  <p className="tiala-mono text-[10px] tracking-[0.26em] text-[#6B665E] uppercase">
                    Preview
                  </p>
                </div>
                {canDrag ? (
                  <p className="tiala-mono text-[10px] tracking-[0.08em] text-[#9C3D2F]">
                    {isPositioning ? 'Adjusting position…' : 'Drag image to align'}
                  </p>
                ) : (
                  <p className="tiala-mono text-[10px] tracking-[0.14em] text-[#8E8980] uppercase">
                    {ratio.label} · {framePct}%
                  </p>
                )}
              </div>

              <div className="flex-1 flex items-center justify-center py-4 sm:py-8">
                <div
                  className={[
                    'tiala-canvas-wrap tiala-paper relative w-full max-w-[400px] flex items-center justify-center',
                    dragging ? 'ring-1 ring-[#9C3D2F]/40' : '',
                  ].join(' ')}
                  style={{ aspectRatio: `${ratio.w} / ${ratio.h}` }}
                >
                  <div className="tiala-corner tl" />
                  <div className="tiala-corner tr" />
                  <div className="tiala-corner bl" />
                  <div className="tiala-corner br" />

                  {images.length === 1 ? (
                    <canvas
                      ref={canvasRef}
                      onPointerDown={onPreviewPointerDown}
                      onPointerMove={onPreviewPointerMove}
                      onPointerUp={onPreviewPointerUp}
                      onPointerCancel={onPreviewPointerUp}
                      className="w-full h-full object-contain touch-none"
                      style={{ cursor: canDrag ? 'grab' : 'default' }}
                    />
                  ) : images.length > 1 ? (
                    <div className="text-center px-8">
                      <p className="tiala-display italic text-2xl text-[#1C1B19] mb-1">
                        {images.length} prints
                      </p>
                      <p className="text-[11px] text-[#8E8980]">
                        複数枚を選択中 — 個別プレビューは省略されます
                      </p>
                    </div>
                  ) : (
                    <div
                      onClick={() => document.getElementById('fileInput').click()}
                      className="w-full h-full flex flex-col items-center justify-center cursor-pointer group p-6 text-center"
                    >
                      <div className="w-10 h-10 rounded-full border border-[#D4CFC5] flex items-center justify-center mb-4 text-[#8E8980] group-hover:border-[#1C1B19] group-hover:text-[#1C1B19] transition-colors">
                        <span className="text-lg font-light leading-none">+</span>
                      </div>
                      <p className="tiala-display italic text-xl text-[#4B4843] group-hover:text-[#1C1B19] transition-colors">
                        Drop photographs here
                      </p>
                      <p className="tiala-mono text-[10px] tracking-[0.14em] text-[#9A958C] mt-1.5 uppercase">
                        JPEG / PNG · EXIF preserved
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* コンタクトシート（選択中のサムネイル一覧） */}
              <div className="w-full mt-6 min-h-[40px]">
                {images.length > 0 ? (
                  <div>
                    <div className="flex items-center justify-between mb-2.5">
                      <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B665E] uppercase">
                        Contact Sheet — {images.length}
                      </p>
                      <button
                        onClick={clearAll}
                        className="text-[11px] text-[#78736A] hover:text-[#9C3D2F] transition-colors underline underline-offset-4 decoration-[#D4CFC5] hover:decoration-[#9C3D2F]"
                      >
                        すべて消去
                      </button>
                    </div>
                    <div className="tiala-scroll grid grid-cols-5 sm:grid-cols-6 gap-2.5 max-h-36 overflow-y-auto pr-1">
                      {images.map((it) => (
                        <div
                          key={it.id}
                          className="relative group aspect-square bg-white p-[3px] shadow-sm overflow-hidden"
                        >
                          <img src={it.url} alt="" className="w-full h-full object-cover" />
                          <button
                            onClick={() => removeImage(it.id)}
                            aria-label="この画像を削除"
                            className="absolute inset-0 bg-[#1C1B19]/0 group-hover:bg-[#1C1B19]/55 text-white text-[11px] opacity-0 group-hover:opacity-100 transition flex items-center justify-center focus:opacity-100 focus:bg-[#1C1B19]/55"
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between text-[10px] tiala-mono text-[#9A958C] uppercase tracking-[0.16em] pt-2 border-t border-black/[0.06]">
                    <span>Ready</span>
                    <span>EXIF Auto-Keep</span>
                  </div>
                )}
              </div>
            </section>

            {/* 右：コントロールパネル */}
            <section className="lg:w-[46%] p-7 sm:p-10 lg:p-11 flex flex-col gap-7 bg-white/90">
              {/* アクション */}
              <div className="flex flex-col gap-3">
                <div className="flex gap-2.5">
                  <button
                    onClick={() => document.getElementById('fileInput').click()}
                    className="tiala-btn flex-1 bg-[#1C1B19] text-[#FAFAF7] text-[12px] font-medium tracking-wider py-3 px-4 rounded-[4px] hover:bg-[#32302C] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-2"
                  >
                    ファイルを選ぶ
                  </button>
                  <input
                    id="fileInput"
                    type="file"
                    accept="image/*"
                    multiple
                    onClick={(e) => (e.target.value = null)}
                    style={{ display: 'none' }}
                    onChange={(e) => handleFiles(e.target.files)}
                  />
                  <button
                    onClick={runDownload}
                    disabled={images.length === 0 || loading}
                    className="tiala-btn flex-1 text-[12px] font-medium tracking-wider py-3 px-4 rounded-[4px] border border-[#1C1B19]/15 bg-white text-[#1C1B19] hover:border-[#1C1B19] hover:bg-[#F7F5F0] disabled:opacity-35 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-2"
                  >
                    ダウンロード
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-[11px] text-[#78736A] cursor-pointer select-none w-fit">
                  <input
                    type="checkbox"
                    checked={autoDownload}
                    onChange={(e) => setAutoDownload(e.target.checked)}
                    className="accent-[#1C1B19] w-3.5 h-3.5 rounded"
                  />
                  選択したら自動でダウンロード
                </label>
              </div>

              <div className="h-px bg-[#ECE8E0]" />

              {/* テンプレ */}
              <div>
                <p className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase mb-2.5">
                  Preset Template
                </p>
                <div className="flex flex-wrap gap-2">
                  {USE_CASE_TEMPLATES.map((t) => {
                    const active = framePct === t.framePct && offsetX === t.offsetX && offsetY === t.offsetY
                    return (
                      <button
                        key={t.label}
                        type="button"
                        onClick={() => {
                          setFramePct(t.framePct)
                          setOffsetX(t.offsetX)
                          setOffsetY(t.offsetY)
                        }}
                        aria-pressed={active}
                        className={[
                          'tiala-btn px-4 py-1.5 rounded-full text-[11px] border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-1',
                          active
                            ? 'bg-[#9C3D2F] text-white border-[#9C3D2F]'
                            : 'bg-[#F8F6F2] hover:bg-[#EFECE6] border-transparent text-[#3D3A35]',
                        ].join(' ')}
                      >
                        {t.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 比率 */}
              <div>
                <p className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase mb-2.5">
                  Aspect Ratio
                </p>
                <div className="grid grid-cols-5 gap-1.5">
                  {RATIO_PRESETS.map((r) => {
                    const active = ratio.label === r.label
                    return (
                      <button
                        key={r.label}
                        type="button"
                        onClick={() => setRatio(r)}
                        aria-pressed={active}
                        className={[
                          'tiala-btn py-2 rounded-[4px] tiala-mono text-[11px] border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-1',
                          active
                            ? 'bg-[#1C1B19] text-[#FAFAF7] border-[#1C1B19]'
                            : 'bg-white hover:bg-[#F7F5F0] border-[#E6E2DA] text-[#3D3A35]',
                        ].join(' ')}
                      >
                        {r.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* フレーム厚さ */}
              <div>
                <div className="flex items-center justify-between mb-2.5">
                  <p className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase">
                    Mat Width
                  </p>
                  <span className="tiala-mono text-[11px] font-medium text-[#9C3D2F]">
                    {framePct}%
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1.5 mb-4">
                  {FRAME_PRESETS.map((p) => {
                    const active = framePct === p.pct
                    return (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => setFramePct(p.pct)}
                        aria-pressed={active}
                        className={[
                          'tiala-btn py-1.5 rounded-[4px] text-[11px] border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-1',
                          active
                            ? 'bg-[#1C1B19] text-[#FAFAF7] border-[#1C1B19]'
                            : 'bg-white hover:bg-[#F7F5F0] border-[#E6E2DA] text-[#3D3A35]',
                        ].join(' ')}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
                <input
                  type="range"
                  min="2"
                  max="20"
                  value={framePct}
                  onChange={(e) => setFramePct(Number(e.target.value))}
                  className="tiala-range"
                />
              </div>

              {/* 配置 */}
              <div>
                <p className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase mb-2.5">
                  Alignment
                </p>
                <div className="grid grid-cols-5 gap-1.5">
                  {POSITION_PRESETS.map((p) => {
                    const active = offsetX === p.x && offsetY === p.y
                    return (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => {
                          setOffsetX(p.x)
                          setOffsetY(p.y)
                        }}
                        aria-pressed={active}
                        className={[
                          'tiala-btn py-1.5 rounded-[4px] text-[11px] border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9C3D2F] focus-visible:ring-offset-1',
                          active
                            ? 'bg-[#1C1B19] text-[#FAFAF7] border-[#1C1B19]'
                            : 'bg-white hover:bg-[#F7F5F0] border-[#E6E2DA] text-[#3D3A35]',
                        ].join(' ')}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
                {canDrag && (
                  <p className="text-[11px] text-[#9A958C] mt-2">
                    プレビュー上の画像を直接ドラッグしても微調整できます
                  </p>
                )}
              </div>

              <div className="h-px bg-[#ECE8E0]" />

              {/* 出力サイズ / フォーマット */}
              <div className="grid grid-cols-2 gap-4">
                <label className="flex flex-col gap-2">
                  <span className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase">
                    Long Edge (px)
                  </span>
                  <select
                    value={outputSize}
                    onChange={(e) => setOutputSize(Number(e.target.value))}
                    className="w-full px-3 py-2 border border-[#E6E2DA] rounded-[4px] bg-white text-[#1C1B19] tiala-mono text-[12px] focus:outline-none focus:border-[#1C1B19]"
                  >
                    <option value={1200}>1200 px</option>
                    <option value={1600}>1600 px</option>
                    <option value={2000}>2000 px</option>
                    <option value={3000}>3000 px</option>
                  </select>
                </label>

                <div className="flex flex-col gap-2">
                  <span className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase">
                    Format
                  </span>
                  <div className="grid grid-cols-2 p-0.5 rounded-[4px] bg-[#F1EEE8] border border-[#E6E2DA]">
                    <button
                      type="button"
                      onClick={() => setFormat('jpeg')}
                      className={[
                        'tiala-btn py-1.5 rounded-[3px] tiala-mono text-[11px]',
                        format === 'jpeg'
                          ? 'bg-white text-[#1C1B19] shadow-sm font-medium'
                          : 'text-[#78736A] hover:text-[#1C1B19]',
                      ].join(' ')}
                    >
                      JPEG
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormat('png')}
                      className={[
                        'tiala-btn py-1.5 rounded-[3px] tiala-mono text-[11px]',
                        format === 'png'
                          ? 'bg-white text-[#1C1B19] shadow-sm font-medium'
                          : 'text-[#78736A] hover:text-[#1C1B19]',
                      ].join(' ')}
                    >
                      PNG
                    </button>
                  </div>
                </div>
              </div>

              {/* JPEG画質 */}
              {format === 'jpeg' && (
                <div>
                  <div className="flex items-center justify-between mb-2.5">
                    <p className="tiala-mono text-[10px] tracking-[0.22em] text-[#8E8980] uppercase">
                      JPEG Quality
                    </p>
                    <span className="tiala-mono text-[11px] font-medium text-[#9C3D2F]">
                      {Math.round(quality * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="1"
                    step="0.01"
                    value={quality}
                    onChange={(e) => setQuality(Number(e.target.value))}
                    className="tiala-range"
                  />
                  <div className="flex justify-between tiala-mono text-[9px] tracking-[0.14em] text-[#A29D94] uppercase mt-2">
                    <span>Compact</span>
                    <span>Best</span>
                  </div>
                </div>
              )}
            </section>
          </div>
        </main>

        {/* フッター */}
        <footer className="mt-9 flex items-center gap-3 tiala-mono text-[10px] tracking-[0.24em] text-[#9A958C] uppercase">
          <span>© 2025 TIALA</span>
          <span className="w-1 h-1 rounded-full bg-[#C9C3B8]" />
          <span>Frame Studio</span>
        </footer>
      </div>
    </div>
  )
}