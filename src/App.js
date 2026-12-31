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

// JPEGバイナリからEXIF（APP1セグメント）を抽出する
const extractExifSegment = (arrayBuffer) => {
  const view = new DataView(arrayBuffer)
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return null

  let offset = 2
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false)
    if (marker === 0xffda || marker === 0xffd9) break

    const length = view.getUint16(offset + 2, false)
    if (offset + 2 + length > view.byteLength) break

    if (
      marker === 0xffe1 &&
      length >= 8 &&
      view.getUint32(offset + 4, false) === 0x45786966 &&
      view.getUint16(offset + 8, false) === 0x0000
    ) {
      const segBytes = new Uint8Array(arrayBuffer.slice(offset, offset + 2 + length))
      resetExifOrientation(segBytes)
      return segBytes
    }
    offset += 2 + length
  }
  return null
}

// EXIF内のOrientationタグを 1（通常）にリセット
const resetExifOrientation = (segBytes) => {
  try {
    const view = new DataView(segBytes.buffer, segBytes.byteOffset, segBytes.byteLength)
    const tiffStart = 10
    if (tiffStart + 8 > view.byteLength) return

    const byteOrder = view.getUint16(tiffStart, false)
    const littleEndian = byteOrder === 0x4949
    if (!littleEndian && byteOrder !== 0x4d4d) return

    const ifdOffset = view.getUint32(tiffStart + 4, littleEndian)
    const dirStart = tiffStart + ifdOffset
    if (dirStart + 2 > view.byteLength) return

    const entries = view.getUint16(dirStart, littleEndian)
    for (let i = 0; i < entries; i++) {
      const entryOffset = dirStart + 2 + i * 12
      if (entryOffset + 12 > view.byteLength) break
      const tag = view.getUint16(entryOffset, littleEndian)
      if (tag === 0x0112) {
        view.setUint16(entryOffset + 8, 1, littleEndian)
        break
      }
    }
  } catch {
    // 解析に失敗してもそのままEXIFを返す
  }
}

// 書き出したJPEGのBlobにEXIF（APP1）を先頭へ挿入する
const insertExifIntoJpegBlob = async (blob, exifSegment) => {
  if (!exifSegment) return blob
  const outBuf = await blob.arrayBuffer()
  const outView = new DataView(outBuf)
  if (outView.byteLength < 2 || outView.getUint16(0, false) !== 0xffd8) return blob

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
  { label: '上', x: 0, y: -100 },
  { label: '下', x: 0, y: 100 },
  { label: '左', x: -100, y: 0 },
  { label: '右', x: 100, y: 0 },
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
  const exifCount = images.filter((i) => !!i.exifSegment).length

  return (
    <div
      className="wb-root min-h-screen lg:h-screen flex flex-col bg-[#0B0B0D] text-[#E4E4E7] overflow-x-hidden lg:overflow-hidden"
      onDrop={onDrop}
      onDragOver={(e) => e.preventDefault()}
      onDragEnter={() => setDragging(true)}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
    >
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+JP:wght@400;500;600&display=swap');
        .wb-root {
          font-family: 'Inter', 'Noto Sans JP', -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        .wb-grid-bg {
          background-color: #0E0E11;
          background-image:
            linear-gradient(rgba(255, 255, 255, 0.025) 1px, transparent 1px),
            linear-gradient(90deg, rgba(255, 255, 255, 0.025) 1px, transparent 1px);
          background-size: 28px 28px;
        }
        .wb-slider {
          -webkit-appearance: none;
          appearance: none;
          width: 100%;
          height: 4px;
          border-radius: 999px;
          background: #27272A;
          outline: none;
        }
        .wb-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 14px;
          height: 14px;
          border-radius: 999px;
          background: #FFFFFF;
          border: 2px solid #3B82F6;
          box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.4);
          cursor: pointer;
          transition: transform 0.12s ease;
        }
        .wb-slider::-webkit-slider-thumb:hover { transform: scale(1.15); }
        .wb-slider::-moz-range-thumb {
          width: 14px;
          height: 14px;
          border-radius: 999px;
          background: #FFFFFF;
          border: 2px solid #3B82F6;
          cursor: pointer;
        }
        .wb-scroll::-webkit-scrollbar { width: 5px; height: 5px; }
        .wb-scroll::-webkit-scrollbar-thumb { background: #3F3F46; border-radius: 999px; }
        .wb-scroll::-webkit-scrollbar-track { background: transparent; }
      `}</style>

      {/* 非表示ファイル入力 */}
      <input
        id="fileInput"
        type="file"
        accept="image/*"
        multiple
        onClick={(e) => (e.target.value = null)}
        className="hidden"
        onChange={(e) => handleFiles(e.target.files)}
      />

      {/* ローディングオーバーレイ */}
      {loading && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center">
          <div className="bg-[#18181B] border border-[#27272A] rounded-xl px-8 py-6 flex flex-col items-center gap-3 shadow-2xl">
            <div className="w-7 h-7 rounded-full border-2 border-[#3F3F46] border-t-[#3B82F6] animate-spin" />
            <p className="text-sm font-medium text-white">
              {progress.total > 1 ? `ZIPを作成中… ${progress.done} / ${progress.total}` : '書き出し中…'}
            </p>
          </div>
        </div>
      )}

      {/* ドラッグオーバー時の全画面ガイド */}
      {dragging && (
        <div className="fixed inset-0 z-40 bg-[#3B82F6]/15 backdrop-blur-[2px] border-2 border-dashed border-[#3B82F6] pointer-events-none flex items-center justify-center">
          <div className="bg-[#18181B]/95 border border-[#3B82F6]/60 px-8 py-5 rounded-2xl shadow-2xl">
            <p className="text-base font-semibold text-white">ここにドロップして画像を読み込む</p>
          </div>
        </div>
      )}

      {/* トップバー */}
      <header className="h-14 shrink-0 px-4 sm:px-6 border-b border-[#27272A] bg-[#131316] flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[#3B82F6] flex items-center justify-center shrink-0">
            <div className="w-3.5 h-3.5 border-2 border-white rounded-[2px]" />
          </div>
          <div className="flex items-baseline gap-2 truncate">
            <span className="text-sm font-semibold tracking-tight text-white">TIALA Frame</span>
            <span className="hidden sm:inline text-[11px] text-[#71717A]">Studio</span>
          </div>
          {images.length > 0 && (
            <span className="hidden md:inline-flex items-center gap-1.5 ml-2 px-2 py-0.5 rounded-md bg-[#27272A] text-[11px] text-[#A1A1AA]">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              {format === 'jpeg' ? `EXIF保持 (${exifCount}/${images.length})` : 'PNG出力'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <label className="hidden sm:flex items-center gap-2 text-xs text-[#A1A1AA] cursor-pointer select-none pr-2 border-r border-[#27272A]">
            <input
              type="checkbox"
              checked={autoDownload}
              onChange={(e) => setAutoDownload(e.target.checked)}
              className="accent-[#3B82F6] w-3.5 h-3.5 rounded"
            />
            自動DL
          </label>

          <button
            type="button"
            onClick={() => document.getElementById('fileInput').click()}
            className="h-9 px-3.5 rounded-lg bg-[#27272A] hover:bg-[#3F3F46] text-xs font-medium text-white transition"
          >
            + 画像を追加
          </button>

          <button
            type="button"
            onClick={runDownload}
            disabled={images.length === 0 || loading}
            className="h-9 px-4 rounded-lg bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-white transition flex items-center gap-2"
          >
            <span>書き出し</span>
            {images.length > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-white/20 text-[10px] leading-none">
                {images.length}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* メイン領域：左＝作業台キャンバス ／ 右＝インスペクタパネル */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0">
        {/* 左：プレビュー作業台 */}
        <main className="wb-grid-bg flex-1 flex flex-col min-w-0 min-h-[420px] lg:min-h-0">
          {/* キャンバス中央エリア */}
          <div className="flex-1 flex flex-col items-center justify-center p-6 sm:p-10 relative overflow-hidden">
            {images.length === 1 ? (
              <>
                <div
                  className="relative w-full max-w-[520px] max-h-full flex items-center justify-center shadow-[0_24px_70px_rgba(0,0,0,0.65)] ring-1 ring-white/10"
                  style={{ aspectRatio: `${ratio.w} / ${ratio.h}` }}
                >
                  <canvas
                    ref={canvasRef}
                    onPointerDown={onPreviewPointerDown}
                    onPointerMove={onPreviewPointerMove}
                    onPointerUp={onPreviewPointerUp}
                    onPointerCancel={onPreviewPointerUp}
                    className="w-full h-full object-contain touch-none bg-white"
                    style={{ cursor: isPositioning ? 'grabbing' : canDrag ? 'grab' : 'default' }}
                  />
                </div>
                <div className="mt-4 flex items-center gap-3 text-[11px] text-[#71717A]">
                  <span>{ratio.label}</span>
                  <span>•</span>
                  <span>余白 {framePct}%</span>
                  <span>•</span>
                  <span className={isPositioning ? 'text-[#60A5FA]' : ''}>
                    {isPositioning ? '位置を調整中…' : '画像をドラッグで位置調整'}
                  </span>
                </div>
              </>
            ) : images.length > 1 ? (
              <div className="bg-[#18181B]/90 border border-[#27272A] rounded-2xl px-8 py-10 text-center max-w-sm shadow-xl">
                <p className="text-3xl font-bold text-white mb-1">{images.length} 枚</p>
                <p className="text-xs text-[#A1A1AA] leading-relaxed">
                  一括モードで選択中です。<br />右の設定がすべての画像に適用され、ZIPで書き出されます。
                </p>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => document.getElementById('fileInput').click()}
                className="group w-full max-w-md aspect-[4/3] rounded-2xl border border-dashed border-[#3F3F46] hover:border-[#3B82F6] bg-[#18181B]/50 hover:bg-[#18181B]/80 transition flex flex-col items-center justify-center p-8 text-center"
              >
                <div className="w-12 h-12 rounded-xl bg-[#27272A] group-hover:bg-[#3B82F6]/20 flex items-center justify-center mb-4 transition">
                  <span className="text-2xl font-light text-[#A1A1AA] group-hover:text-[#60A5FA]">+</span>
                </div>
                <p className="text-sm font-medium text-white mb-1">
                  画像をドロップ、またはクリックして選択
                </p>
                <p className="text-xs text-[#71717A]">
                  Ctrl+V (⌘V) の貼り付けにも対応 • JPEG / PNG
                </p>
              </button>
            )}
          </div>

          {/* 下部フィルムストリップ */}
          {images.length > 0 && (
            <div className="shrink-0 h-24 px-4 sm:px-6 border-t border-[#27272A] bg-[#131316]/90 flex items-center gap-3">
              <div className="wb-scroll flex-1 flex items-center gap-2.5 overflow-x-auto py-2">
                {images.map((it) => (
                  <div
                    key={it.id}
                    className="relative group shrink-0 w-14 h-14 rounded-lg overflow-hidden border border-[#27272A] bg-[#09090B]"
                  >
                    <img src={it.url} alt="" className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => removeImage(it.id)}
                      aria-label="この画像を削除"
                      className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/75 text-white text-[10px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition flex items-center justify-center hover:bg-red-500"
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={clearAll}
                className="shrink-0 text-[11px] font-medium text-[#A1A1AA] hover:text-red-400 px-3 py-1.5 rounded-lg border border-[#27272A] hover:border-red-400/40 transition"
              >
                全消去
              </button>
            </div>
          )}
        </main>

        {/* 右：インスペクタパネル */}
        <aside className="wb-scroll w-full lg:w-[320px] xl:w-[340px] shrink-0 bg-[#131316] border-t lg:border-t-0 lg:border-l border-[#27272A] overflow-y-auto p-5 flex flex-col gap-6">
          {/* モバイル用自動DL */}
          <label className="sm:hidden flex items-center justify-between text-xs text-[#A1A1AA] bg-[#18181B] px-3 py-2.5 rounded-lg border border-[#27272A]">
            <span>選択したら自動でダウンロード</span>
            <input
              type="checkbox"
              checked={autoDownload}
              onChange={(e) => setAutoDownload(e.target.checked)}
              className="accent-[#3B82F6] w-4 h-4"
            />
          </label>

          {/* テンプレ */}
          <section>
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A] mb-2.5">
              テンプレ
            </h2>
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
                    className={[
                      'px-3 py-1.5 rounded-lg text-xs font-medium transition border',
                      active
                        ? 'bg-[#3B82F6]/15 border-[#3B82F6] text-[#60A5FA]'
                        : 'bg-[#18181B] border-[#27272A] text-[#D4D4D8] hover:border-[#3F3F46]',
                    ].join(' ')}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>
          </section>

          {/* 比率 */}
          <section>
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A] mb-2.5">
              アスペクト比
            </h2>
            <div className="grid grid-cols-5 gap-1.5">
              {RATIO_PRESETS.map((r) => {
                const active = ratio.label === r.label
                return (
                  <button
                    key={r.label}
                    type="button"
                    onClick={() => setRatio(r)}
                    className={[
                      'py-2 rounded-lg text-[11px] font-medium transition border',
                      active
                        ? 'bg-white text-[#09090B] border-white'
                        : 'bg-[#18181B] border-[#27272A] text-[#A1A1AA] hover:text-white hover:border-[#3F3F46]',
                    ].join(' ')}
                  >
                    {r.label}
                  </button>
                )
              })}
            </div>
          </section>

          {/* フレーム厚さ */}
          <section>
            <div className="flex items-center justify-between mb-2.5">
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
                フレーム厚さ
              </h2>
              <span className="text-xs font-semibold text-white tabular-nums">{framePct}%</span>
            </div>
            <div className="grid grid-cols-5 gap-1.5 mb-3">
              {FRAME_PRESETS.map((p) => {
                const active = framePct === p.pct
                return (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setFramePct(p.pct)}
                    className={[
                      'py-1.5 rounded-lg text-[11px] font-medium transition border',
                      active
                        ? 'bg-white text-[#09090B] border-white'
                        : 'bg-[#18181B] border-[#27272A] text-[#A1A1AA] hover:text-white hover:border-[#3F3F46]',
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
              className="wb-slider"
            />
          </section>

          {/* 配置 */}
          <section>
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A] mb-2.5">
              画像の配置
            </h2>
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
                    className={[
                      'py-1.5 rounded-lg text-[11px] font-medium transition border',
                      active
                        ? 'bg-white text-[#09090B] border-white'
                        : 'bg-[#18181B] border-[#27272A] text-[#A1A1AA] hover:text-white hover:border-[#3F3F46]',
                    ].join(' ')}
                  >
                    {p.label}
                  </button>
                )
              })}
            </div>
          </section>

          <div className="h-px bg-[#27272A]" />

          {/* 書き出し設定 */}
          <section className="flex flex-col gap-4">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
              書き出し設定
            </h2>

            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#A1A1AA]">長辺サイズ</span>
                <select
                  value={outputSize}
                  onChange={(e) => setOutputSize(Number(e.target.value))}
                  className="h-9 px-2.5 rounded-lg bg-[#18181B] border border-[#27272A] text-xs text-white focus:outline-none focus:border-[#3B82F6]"
                >
                  <option value={1200}>1200 px</option>
                  <option value={1600}>1600 px</option>
                  <option value={2000}>2000 px</option>
                  <option value={3000}>3000 px</option>
                </select>
              </label>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#A1A1AA]">フォーマット</span>
                <div className="h-9 p-0.5 rounded-lg bg-[#18181B] border border-[#27272A] grid grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setFormat('jpeg')}
                    className={[
                      'rounded-md text-[11px] font-medium transition',
                      format === 'jpeg' ? 'bg-[#3B82F6] text-white' : 'text-[#A1A1AA] hover:text-white',
                    ].join(' ')}
                  >
                    JPEG
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormat('png')}
                    className={[
                      'rounded-md text-[11px] font-medium transition',
                      format === 'png' ? 'bg-[#3B82F6] text-white' : 'text-[#A1A1AA] hover:text-white',
                    ].join(' ')}
                  >
                    PNG
                  </button>
                </div>
              </div>
            </div>

            {format === 'jpeg' && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] text-[#A1A1AA]">JPEG 画質</span>
                  <span className="text-xs font-semibold text-white tabular-nums">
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
                  className="wb-slider"
                />
              </div>
            )}
          </section>

          <p className="mt-auto pt-4 text-[10px] text-[#52525B] text-center">
            © 2025 TIALA Frame Studio
          </p>
        </aside>
      </div>
    </div>
  )
}