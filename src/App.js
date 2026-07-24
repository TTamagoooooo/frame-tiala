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

// ワンクリックで「フレーム厚さ + 配置」をまとめて適用するテンプレ
// （出力サイズ／フォーマットとは別枠。用途ごとに増やせる）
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

// 画像1枚ぶんのレイアウトを計算（プレビュー描画とドラッグ操作で共有する）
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

  const [images, setImages] = useState([]) // [{ id, file, image, url }]
  const [framePct, setFramePct] = useState(8)
  const [outputSize, setOutputSize] = useState(2000)
  const [format, setFormat] = useState('jpeg')
  const [quality, setQuality] = useState(0.92)
  const [ratio, setRatio] = useState(RATIO_PRESETS[0])
  const [offsetX, setOffsetX] = useState(0)
  const [offsetY, setOffsetY] = useState(0)
  const [dragging, setDragging] = useState(false) // ファイルのドラッグ&ドロップ
  const [isPositioning, setIsPositioning] = useState(false) // プレビュー上での位置調整
  const [autoDownload, setAutoDownload] = useState(true)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [pendingReady, setPendingReady] = useState(false)

  // ✅ ファイル選択時
  const handleFiles = (files) => {
    if (!files || !files.length) return
    const list = Array.from(files)
    const imgs = []
    list.forEach((f) => {
      const url = URL.createObjectURL(f)
      const img = new Image()
      img.onload = () => {
        imgs.push({ id: `${Date.now()}-${Math.random()}`, file: f, image: img, url })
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

  // ✅ ドラッグ&ドロップ（ファイル）
  const onDrop = (e) => {
    e.preventDefault()
    setDragging(false)
    handleFiles(e.dataTransfer.files)
  }

  // ✅ 白枠合成を指定 canvas に描画
  const drawFrameToCanvas = (canvas, img, ox = offsetX, oy = offsetY) => {
    const ctx = canvas.getContext('2d')
    const { canvasW, canvasH, x, y, w, h } = computeLayout(img, outputSize, framePct, ox, oy, ratio)
    canvas.width = canvasW
    canvas.height = canvasH
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvasW, canvasH)
    ctx.drawImage(img, x, y, w, h)
  }

  const drawToBlob = (img) => {
    return new Promise((resolve) => {
      const canvas = document.createElement('canvas')
      drawFrameToCanvas(canvas, img)
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png'
      canvas.toBlob((blob) => resolve(blob), mime, format === 'jpeg' ? quality : undefined)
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
  const downloadSingle = async (img) => {
    const blob = await drawToBlob(img)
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
      for (const { image } of imageList) {
        const blob = await drawToBlob(image)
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
      await downloadSingle(images[0].image)
      setLoading(false)
    } else {
      await downloadZip(images)
    }
    setPendingReady(false)
  }

  // ✅ 自動ダウンロード（新しい画像セットが揃ったときのみ）
  useEffect(() => {
    if (!autoDownload || !pendingReady || images.length === 0) return
    const timer = setTimeout(() => {
      runDownload()
    }, 400)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingReady, autoDownload])

  // ✅ プレビュー上でドラッグして位置調整（1枚選択時のみ）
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
    <div className="tiala-root min-h-screen flex flex-col items-center px-4 py-10 sm:py-16">
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;1,400&family=Zen+Kaku+Gothic+New:wght@400;500;700&family=JetBrains+Mono:wght@400;500&display=swap');
        .tiala-root { background: #FAFAF7; color: #201F1D; font-family: 'Zen Kaku Gothic New', sans-serif; }
        .tiala-display { font-family: 'Cormorant Garamond', serif; }
        .tiala-mono { font-family: 'JetBrains Mono', monospace; letter-spacing: 0.02em; }
        .tiala-hairline { border-color: #E3DFD6; }
        .tiala-corner { position: absolute; width: 14px; height: 14px; border-color: #A8402F; opacity: 0.55; }
        .tiala-corner.tl { top: -1px; left: -1px; border-top: 1.5px solid; border-left: 1.5px solid; }
        .tiala-corner.tr { top: -1px; right: -1px; border-top: 1.5px solid; border-right: 1.5px solid; }
        .tiala-corner.bl { bottom: -1px; left: -1px; border-bottom: 1.5px solid; border-left: 1.5px solid; }
        .tiala-corner.br { bottom: -1px; right: -1px; border-bottom: 1.5px solid; border-right: 1.5px solid; }
        .tiala-chip { transition: all 0.15s ease; }
        .tiala-canvas-wrap:active { cursor: grabbing; }
        @media (prefers-reduced-motion: reduce) {
          .tiala-chip, .tiala-spin { transition: none !important; animation: none !important; }
        }
      `}</style>

      {/* ローディングオーバーレイ */}
      {loading && (
        <div className="fixed inset-0 bg-[#FAFAF7]/85 backdrop-blur-sm flex flex-col items-center justify-center z-50">
          <div className="tiala-spin w-7 h-7 border-[3px] border-[#E3DFD6] border-t-[#201F1D] rounded-full animate-spin mb-4" />
          <p className="tiala-mono text-xs tracking-widest text-[#6B6862] uppercase">
            {progress.total > 1 ? `包んでいます … ${progress.done}/${progress.total}` : '包んでいます …'}
          </p>
        </div>
      )}

      {/* ヘッダー */}
      <header className="w-full max-w-5xl mb-10 sm:mb-14 text-center">
        <p className="tiala-mono text-[11px] tracking-[0.3em] text-[#A8402F] uppercase mb-3">
          TIALA · Frame Studio
        </p>
        <p className="text-xs text-[#6B6862]">
          画像をドラッグ＆ドロップ、ファイル選択、または Ctrl+V(⌘V) で貼り付け。
        </p>
      </header>

      <div
        onDrop={onDrop}
        onDragOver={(e) => e.preventDefault()}
        onDragEnter={() => setDragging(true)}
        onDragLeave={() => setDragging(false)}
        className={[
          'w-full max-w-5xl rounded-sm border transition-colors',
          dragging ? 'border-[#201F1D] bg-white' : 'tiala-hairline bg-white/60',
        ].join(' ')}
      >
        <div className="flex flex-col lg:flex-row">
          {/* プレビュー（マット紙の上に置かれた印画紙、というイメージ） */}
          <div className="lg:w-[52%] p-6 sm:p-10 flex flex-col items-center border-b lg:border-b-0 lg:border-r tiala-hairline">
            <div className="w-full flex items-center justify-between mb-4">
              <p className="tiala-mono text-[10px] tracking-[0.25em] text-[#6B6862] uppercase">Preview</p>
              {canDrag && (
                <p className="tiala-mono text-[10px] text-[#A8402F]">
                  {isPositioning ? 'ドラッグ中 …' : 'ドラッグで位置調整'}
                </p>
              )}
            </div>

            <div
              className="tiala-canvas-wrap relative w-full max-w-md bg-white shadow-[0_1px_0_#E3DFD6] flex items-center justify-center"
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
                <p className="text-xs text-[#6B6862] text-center px-6">
                  {images.length}枚を選択中 — 個別プレビューはありません
                </p>
              ) : (
                <p className="text-xs text-[#B5B0A5] text-center px-6">ここにプレビューが表示されます</p>
              )}
            </div>

            {/* コンタクトシート（複数選択時のサムネイル一覧） */}
            {images.length > 0 && (
              <div className="w-full mt-6">
                <div className="flex items-center justify-between mb-2">
                  <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase">
                    選択中 {images.length}枚
                  </p>
                  <button
                    onClick={clearAll}
                    className="text-[11px] text-[#6B6862] hover:text-[#A8402F] underline underline-offset-2"
                  >
                    すべて消去
                  </button>
                </div>
                <div className="grid grid-cols-5 sm:grid-cols-6 gap-2 max-h-40 overflow-y-auto pr-1">
                  {images.map((it) => (
                    <div key={it.id} className="relative group aspect-square border tiala-hairline bg-white overflow-hidden">
                      <img src={it.url} alt="" className="w-full h-full object-cover" />
                      <button
                        onClick={() => removeImage(it.id)}
                        aria-label="この画像を削除"
                        className="absolute inset-0 bg-black/0 group-hover:bg-black/40 text-white text-[10px] opacity-0 group-hover:opacity-100 transition flex items-center justify-center focus:opacity-100 focus:bg-black/40"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* コントロールパネル */}
          <div className="lg:w-[48%] p-6 sm:p-10 flex flex-col gap-8">
            <div className="flex flex-wrap gap-3">
              <button
                onClick={() => document.getElementById('fileInput').click()}
                className="tiala-chip bg-[#201F1D] text-white text-xs px-5 py-2.5 rounded-sm hover:bg-[#3a3835] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-2"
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
                className="tiala-chip text-xs px-5 py-2.5 rounded-sm border tiala-hairline bg-white hover:bg-[#F4F2EC] disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-2"
              >
                ダウンロード
              </button>
            </div>

            <label className="flex items-center gap-2 text-xs text-[#6B6862] -mt-4">
              <input
                type="checkbox"
                checked={autoDownload}
                onChange={(e) => setAutoDownload(e.target.checked)}
                className="accent-[#201F1D]"
              />
              選択したら自動でダウンロード
            </label>

            {/* 用途テンプレ（フレーム厚さ＋配置をまとめて適用） */}
            <div>
              <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase mb-3">
                テンプレ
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
                        'tiala-chip px-4 py-1.5 rounded-full text-xs border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-1',
                        active
                          ? 'bg-[#A8402F] text-white border-[#A8402F]'
                          : 'bg-white hover:bg-[#F4F2EC] tiala-hairline text-[#201F1D]',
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
              <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase mb-3">比率</p>
              <div className="flex flex-wrap gap-2">
                {RATIO_PRESETS.map((r) => (
                  <button
                    key={r.label}
                    type="button"
                    onClick={() => setRatio(r)}
                    aria-pressed={ratio.label === r.label}
                    className={[
                      'tiala-chip px-3 py-1.5 rounded-full text-xs border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-1',
                      ratio.label === r.label
                        ? 'bg-[#201F1D] text-white border-[#201F1D]'
                        : 'bg-white hover:bg-[#F4F2EC] tiala-hairline text-[#201F1D]',
                    ].join(' ')}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            {/* フレーム厚さ */}
            <div>
              <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase mb-3">
                フレーム厚さ <span className="text-[#A8402F]">{framePct}%</span>
              </p>
              <div className="flex flex-wrap gap-2 mb-3">
                {FRAME_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setFramePct(p.pct)}
                    aria-pressed={framePct === p.pct}
                    className={[
                      'tiala-chip px-3 py-1.5 rounded-full text-xs border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-1',
                      framePct === p.pct
                        ? 'bg-[#201F1D] text-white border-[#201F1D]'
                        : 'bg-white hover:bg-[#F4F2EC] tiala-hairline text-[#201F1D]',
                    ].join(' ')}
                  >
                    {p.label} <span className="opacity-60 tiala-mono">{p.pct}%</span>
                  </button>
                ))}
              </div>
              <input
                type="range"
                min="2"
                max="20"
                value={framePct}
                onChange={(e) => setFramePct(Number(e.target.value))}
                className="w-full accent-[#201F1D]"
              />
            </div>

            {/* 配置 */}
            <div>
              <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase mb-3">配置</p>
              <div className="flex flex-wrap gap-2">
                {POSITION_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      setOffsetX(p.x)
                      setOffsetY(p.y)
                    }}
                    aria-pressed={offsetX === p.x && offsetY === p.y}
                    className={[
                      'tiala-chip px-3 py-1.5 rounded-full text-xs border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F] focus-visible:ring-offset-1',
                      offsetX === p.x && offsetY === p.y
                        ? 'bg-[#201F1D] text-white border-[#201F1D]'
                        : 'bg-white hover:bg-[#F4F2EC] tiala-hairline text-[#201F1D]',
                    ].join(' ')}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {canDrag && (
                <p className="text-[11px] text-[#B5B0A5] mt-2">
                  プレビュー画像を直接ドラッグしても調整できます
                </p>
              )}
            </div>

            {/* 出力サイズ / フォーマット */}
            <div className="grid grid-cols-2 gap-6">
              <label className="text-xs text-[#6B6862]">
                出力サイズ (px)
                <select
                  value={outputSize}
                  onChange={(e) => setOutputSize(Number(e.target.value))}
                  className="w-full mt-2 p-2 border tiala-hairline rounded-sm bg-white text-[#201F1D] tiala-mono text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A8402F]"
                >
                  <option value={1200}>1200</option>
                  <option value={1600}>1600</option>
                  <option value={2000}>2000</option>
                  <option value={3000}>3000</option>
                </select>
              </label>
              <div className="text-xs text-[#6B6862]">
                フォーマット
                <div className="flex gap-4 mt-2">
                  <label className="flex items-center gap-1.5">
                    <input type="radio" checked={format === 'jpeg'} onChange={() => setFormat('jpeg')} className="accent-[#201F1D]" />
                    JPEG
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="radio" checked={format === 'png'} onChange={() => setFormat('png')} className="accent-[#201F1D]" />
                    PNG
                  </label>
                </div>
              </div>
            </div>

            {format === 'jpeg' && (
              <div>
                <p className="tiala-mono text-[10px] tracking-[0.2em] text-[#6B6862] uppercase mb-3">
                  画質 <span className="text-[#A8402F]">{Math.round(quality * 100)}%</span>
                </p>
                <input
                  type="range"
                  min="0.5"
                  max="1"
                  step="0.01"
                  value={quality}
                  onChange={(e) => setQuality(Number(e.target.value))}
                  className="w-full accent-[#201F1D]"
                />
                <div className="flex justify-between text-[10px] text-[#B5B0A5] mt-1">
                  <span>軽量</span>
                  <span>高画質</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <footer className="mt-10 tiala-mono text-[10px] tracking-[0.2em] text-[#B5B0A5] uppercase">
        © 2025 TIALA
      </footer>
    </div>
  )
}