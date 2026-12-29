import React, { useState } from 'react';
import { Pill, Check, BookOpen, AlertCircle, Sparkles, Search, FileText } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';

interface MedicineManagerProps {
  apiBase: string;
  token: string;
  reminders: any[];
  adherenceToday: any[];
  onRefresh: () => void;
}

declare global {
  interface Window {
    Tesseract?: any;
  }
}

async function compressImageToJpegDataUrl(file: File, maxDim = 1280): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image format'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(reader.result as string);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

async function createSampleStripFile(title: string, subtitle: string, filename: string): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 280;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.strokeRect(16, 16, canvas.width - 32, canvas.height - 32);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 48px Arial, sans-serif';
  ctx.fillText(title, 48, 120);
  ctx.font = '28px Arial, sans-serif';
  ctx.fillStyle = '#334155';
  ctx.fillText(subtitle, 48, 185);

  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((b) => resolve(b!), 'image/png')
  );
  return new File([blob], filename, { type: 'image/png' });
}

async function loadTesseract(): Promise<any> {
  if (window.Tesseract) return window.Tesseract;
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-tesseract-cdn="true"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Tesseract OCR')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.async = true;
    script.dataset.tesseractCdn = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Tesseract OCR'));
    document.head.appendChild(script);
  });
  if (!window.Tesseract) throw new Error('Tesseract OCR unavailable');
  return window.Tesseract;
}

const MedicineManager: React.FC<MedicineManagerProps> = ({ apiBase, token, reminders, adherenceToday, onRefresh }) => {
  const { language } = useLanguage();

  // Scanner state
  const [scanning, setScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState('Running Strip Recognition...');
  const [scanError, setScanError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [scannedResult, setScannedResult] = useState<any | null>(null);
  const [manualQuery, setManualQuery] = useState('');
  const [isDragging, setIsDragging] = useState(false);

  // New Reminder Form
  const [medName, setMedName] = useState('');
  const [dosage, setDosage] = useState('');
  const [times, setTimes] = useState({ morning: false, afternoon: false, evening: false, night: false });
  const [showAddForm, setShowAddForm] = useState(false);

  const handleAddReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (medName.trim().length < 2) {
      alert('Please enter at least 2 characters for the medicine name.');
      return;
    }
    try {
      const res = await fetch(`${apiBase}/patient/reminders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          medicineName: medName.trim(),
          dosage: dosage.trim() || '1 tablet',
          morning: times.morning,
          afternoon: times.afternoon,
          evening: times.evening,
          night: times.night
        })
      });
      if (res.ok) {
        setMedName('');
        setDosage('');
        setTimes({ morning: false, afternoon: false, evening: false, night: false });
        setShowAddForm(false);
        onRefresh();
      } else {
        const d = await res.json().catch(() => ({}));
        alert(d.error || 'Failed to schedule medicine reminder');
      }
    } catch (e) {
      console.error(e);
      alert('Network error scheduling medicine reminder');
    }
  };

  const toggleAdherence = async (reminderId: string, currentlyTaken: boolean) => {
    const todayStr = new Date().toISOString().split('T')[0];
    try {
      const res = await fetch(`${apiBase}/patient/adherence`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          reminderId,
          date: todayStr,
          taken: !currentlyTaken
        })
      });
      if (res.ok) {
        onRefresh();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const isTaken = (reminderId: string) => {
    return adherenceToday.some(log => log.reminder_id === reminderId && log.taken);
  };

  const handleScanStrip = async (file: File) => {
    setScanning(true);
    setScanError(null);
    setScannedResult(null);
    setScanStatus('Preparing medicine strip image...');

    try {
      const dataUrl = await compressImageToJpegDataUrl(file);
      setPreviewUrl(dataUrl);

      setScanStatus('Analyzing medicine strip with AI Vision...');
      const firstRes = await fetch(`${apiBase}/ai/scan-medicine`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          imageBase64: dataUrl,
          mimeType: 'image/jpeg',
          filename: file.name,
          language
        })
      });

      if (!firstRes.ok) {
        const errData = await firstRes.json().catch(() => ({}));
        throw new Error(errData.error || 'Medicine scan request failed');
      }

      const firstData = await firstRes.json();

      // If server doesn't have GEMINI_API_KEY configured yet, run real browser Tesseract OCR
      if (firstData?.needsClientOcr) {
        setScanStatus('Loading OCR engine to read image text...');
        let ocrText = '';
        try {
          const Tesseract = await loadTesseract();
          const ocrResult = await Tesseract.recognize(dataUrl, 'eng', {
            logger: (m: any) => {
              if (m?.status === 'recognizing text' && typeof m.progress === 'number') {
                setScanStatus(`Extracting text from strip (OCR)... ${Math.round(m.progress * 100)}%`);
              }
            }
          });
          ocrText = (ocrResult?.data?.text || '').trim();
        } catch (ocrErr) {
          console.warn('Browser OCR failed:', ocrErr);
        }

        setScanStatus('Matching extracted text with medicine database...');
        const secondRes = await fetch(`${apiBase}/ai/scan-medicine`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({
            extractedText: ocrText || ' ',
            filename: file.name,
            language
          })
        });

        if (!secondRes.ok) {
          throw new Error('Failed to lookup extracted medicine text');
        }
        const secondData = await secondRes.json();
        setScannedResult(secondData);
      } else {
        setScannedResult(firstData);
      }
    } catch (err: any) {
      console.error('Strip scan error:', err);
      setScanError(err?.message || 'Failed to scan medicine image. Please try again or enter the medicine name below.');
    } finally {
      setScanning(false);
    }
  };

  const handleManualLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualQuery.trim()) return;
    setScanning(true);
    setScanError(null);
    setScanStatus(`Looking up "${manualQuery.trim()}"...`);
    try {
      const res = await fetch(`${apiBase}/ai/scan-medicine`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          extractedText: manualQuery.trim(),
          filename: `${manualQuery.trim()}.txt`,
          language
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to look up medicine');
      setScannedResult(data);
    } catch (err: any) {
      setScanError(err?.message || 'Failed to look up medicine');
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      {/* Col 1: Medicine Scanner Dropzone */}
      <div className="space-y-6">
        <div className="glass-panel rounded-3xl p-6 shadow-md border border-slate-100 dark:border-slate-850 space-y-4">
          <div>
            <h3 className="text-sm font-bold text-primary mb-2 flex items-center gap-1.5">
              <BookOpen className="h-5 w-5 text-indigo-400" /> Strip OCR Scanner
            </h3>
            <p className="text-[11px] text-secondary">Upload or drag a photo of your medicine strip. AI OCR will read the label and extract medicine usage and safety alerts.</p>
          </div>

          {scanning ? (
            <div className="relative border-2 border-dashed border-indigo-500/30 rounded-2xl p-8 text-center bg-indigo-950/10 min-h-[180px] flex flex-col items-center justify-center overflow-hidden">
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-transparent via-brand-500 to-transparent shadow-[0_0_12px_#3b82f6] animate-[scan_2s_ease-in-out_infinite]" />
              <div className="h-10 w-10 rounded-full border-2 border-indigo-500/20 border-t-indigo-500 animate-spin mb-3" />
              <span className="text-xs text-primary font-bold animate-pulse">{scanStatus}</span>
            </div>
          ) : (
            <div
              onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const droppedFile = e.dataTransfer.files?.[0];
                if (droppedFile && droppedFile.type.startsWith('image/')) {
                  handleScanStrip(droppedFile);
                }
              }}
              className={`border-2 border-dashed rounded-2xl p-6 text-center text-xs text-secondary min-h-[180px] flex flex-col items-center justify-center transition ${
                isDragging
                  ? 'border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/20'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/10'
              }`}
            >
              <input
                type="file"
                id="medScan"
                className="hidden"
                accept="image/*"
                onChange={e => {
                  if (e.target.files && e.target.files[0]) {
                    handleScanStrip(e.target.files[0]);
                  }
                }}
              />
              <label
                htmlFor="medScan"
                className="cursor-pointer rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white px-4 py-2 font-bold mb-2 shadow transition"
              >
                Scan Strip Image
              </label>
              <p className="text-[10px] text-slate-400">Drag & drop or browse PNG, JPG, JPEG</p>

              <div className="flex gap-2 mt-4">
                <button
                  type="button"
                  onClick={async () => {
                    const f = await createSampleStripFile('DOLO 650', 'Paracetamol Tablets IP 650 mg', 'dolo650.png');
                    handleScanStrip(f);
                  }}
                  className="rounded-lg border border-slate-200 dark:border-slate-800 px-2.5 py-1 text-[10px] font-bold hover:bg-slate-100 dark:hover:bg-slate-900"
                >
                  ⚡ Test Dolo
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const f = await createSampleStripFile('AMOXICILLIN 500mg', 'Amoxycillin Capsules IP', 'amoxicillin.png');
                    handleScanStrip(f);
                  }}
                  className="rounded-lg border border-slate-200 dark:border-slate-800 px-2.5 py-1 text-[10px] font-bold hover:bg-slate-100 dark:hover:bg-slate-900"
                >
                  ⚡ Test Amox
                </button>
              </div>
            </div>
          )}

          {scanError && (
            <div className="rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 p-3 text-[11px] font-semibold text-red-600 dark:text-red-400">
              {scanError}
            </div>
          )}

          {/* Manual Medicine Lookup Fallback */}
          <form onSubmit={handleManualLookup} className="pt-2 border-t border-slate-100 dark:border-slate-800 flex gap-2">
            <input
              type="text"
              value={manualQuery}
              onChange={(e) => setManualQuery(e.target.value)}
              placeholder="Or type medicine name..."
              className="flex-1 rounded-xl border border-slate-200 bg-white/50 px-3 py-2 text-xs focus:outline-none dark:border-slate-800 dark:bg-slate-950 text-slate-700 dark:text-slate-200"
            />
            <button
              type="submit"
              disabled={scanning}
              className="rounded-xl bg-slate-800 hover:bg-slate-700 text-white px-3 py-2 text-xs font-bold flex items-center gap-1 disabled:opacity-50"
            >
              <Search size={13} /> Lookup
            </button>
          </form>
        </div>
      </div>

      {/* Col 2 & 3: Results or Reminders schedule */}
      <div className="lg:col-span-2 space-y-6">
        {/* Scanned Result display */}
        {scannedResult && (
          <div className="glass-panel rounded-3xl p-6 shadow-md border border-slate-100 dark:border-slate-850 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2 gap-3">
              <div>
                <h3 className="font-bold text-primary text-md flex items-center gap-1.5">
                  <Sparkles size={16} className="text-indigo-400 animate-spin-slow shrink-0" />
                  <span>Identified: {scannedResult.name}</span>
                </h3>
                {scannedResult.activeIngredients && (
                  <p className="text-[11px] text-indigo-500 font-semibold mt-0.5">{scannedResult.activeIngredients}</p>
                )}
              </div>
              <button
                onClick={() => { setScannedResult(null); setPreviewUrl(null); }}
                className="text-xs font-bold text-red-500 hover:opacity-80 shrink-0"
              >
                Reset Scanner
              </button>
            </div>

            {(previewUrl || scannedResult.extractedText) && (
              <div className="flex flex-col sm:flex-row gap-3 items-start rounded-2xl bg-slate-50/70 dark:bg-slate-900/40 p-3 border border-slate-200/50 dark:border-slate-800">
                {previewUrl && (
                  <img
                    src={previewUrl}
                    alt="Scanned medicine strip"
                    className="w-28 h-20 object-cover rounded-xl border border-slate-200 dark:border-slate-700 shrink-0"
                  />
                )}
                {scannedResult.extractedText && (
                  <div className="text-[11px] text-secondary space-y-1">
                    <span className="font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 text-[10px]">
                      <FileText size={11} /> Extracted Strip Text
                    </span>
                    <p className="font-mono text-[11px] text-primary break-words">{scannedResult.extractedText}</p>
                  </div>
                )}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2 text-xs">
              <div>
                <span className="font-bold text-indigo-400 block mb-0.5">Indications & Uses</span>
                <p className="text-secondary leading-relaxed">{scannedResult.uses}</p>
              </div>
              <div>
                <span className="font-bold text-indigo-400 block mb-0.5">Recommended Dosage</span>
                <p className="text-secondary leading-relaxed">{scannedResult.dosageInfo}</p>
              </div>
              <div>
                <span className="font-bold text-indigo-400 block mb-0.5">Side Effects</span>
                <p className="text-secondary leading-relaxed">{scannedResult.sideEffects}</p>
              </div>
              <div>
                <span className="font-bold text-indigo-400 block mb-0.5">Storage Advice</span>
                <p className="text-secondary leading-relaxed">{scannedResult.storage}</p>
              </div>
              <div className="sm:col-span-2 rounded-2xl bg-amber-500/10 border border-amber-500/20 p-3 text-amber-600 dark:text-amber-400 flex gap-2">
                <AlertCircle size={16} className="shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block text-[10px] uppercase tracking-wider">Safety Warnings & Drug Interactions</span>
                  <p className="leading-relaxed mt-0.5 text-[11px]">{scannedResult.warnings} {scannedResult.interactions}</p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Reminders List & Add form */}
        <div className="glass-panel rounded-3xl p-6 shadow-md border border-slate-100 dark:border-slate-850 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
            <div className="flex items-center gap-2">
              <Pill className="h-5 w-5 text-indigo-400" />
              <h3 className="text-sm font-bold text-primary">Medicine Schedule Reminders</h3>
            </div>
            <button
              onClick={() => setShowAddForm(!showAddForm)}
              className="rounded-xl px-3 py-1.5 bg-indigo-600/10 text-indigo-400 hover:bg-indigo-600/20 text-xs font-bold transition"
            >
              {showAddForm ? 'Cancel' : 'Add Medicine'}
            </button>
          </div>

          {showAddForm && (
            <form onSubmit={handleAddReminder} className="space-y-4 bg-slate-50/50 dark:bg-slate-900/40 border border-slate-200/40 dark:border-slate-800 p-5 rounded-2xl">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-1">Medicine Name</label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    placeholder="e.g. Lipitor, Metformin"
                    value={medName}
                    onChange={e => setMedName(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 bg-white/50 px-3 py-2 text-xs focus:outline-none dark:border-slate-800 dark:bg-slate-950 text-slate-700 dark:text-slate-200"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-1">Dosage / Note</label>
                  <input
                    type="text"
                    placeholder="e.g. 1 tablet, 500mg post-dinner"
                    value={dosage}
                    onChange={e => setDosage(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 bg-white/50 px-3 py-2 text-xs focus:outline-none dark:border-slate-800 dark:bg-slate-950 text-slate-700 dark:text-slate-200"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">Schedule Time slots</label>
                <div className="grid grid-cols-4 gap-2 text-center text-xs">
                  {['morning', 'afternoon', 'evening', 'night'].map(tKey => (
                    <button
                      key={tKey}
                      type="button"
                      onClick={() => setTimes(prev => ({ ...prev, [tKey]: !prev[tKey as keyof typeof prev] }))}
                      className={`rounded-xl py-2 font-bold transition capitalize ${times[tKey as keyof typeof times] ? 'bg-indigo-600 text-white' : 'bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-secondary'}`}
                    >
                      {tKey}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                className="w-full rounded-xl py-2.5 text-xs font-bold text-white shadow-md transition"
                style={{ background: 'linear-gradient(135deg, #4f46e5, #7c3aed)' }}
              >
                Schedule Medicine Reminder
              </button>
            </form>
          )}

          {/* Schedule list rows */}
          {reminders.length === 0 ? (
            <p className="text-center text-xs text-secondary py-12">No active medicine reminders scheduled.</p>
          ) : (
            <div className="space-y-3">
              {reminders.map(rem => {
                const taken = isTaken(rem.id);
                return (
                  <div
                    key={rem.id}
                    className="glass-panel rounded-2xl border border-slate-100/50 p-4 dark:border-slate-850 flex items-center justify-between gap-4"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-primary">{rem.medicine_name}</span>
                        <span className="text-[10px] text-slate-400">({rem.dosage})</span>
                      </div>
                      <div className="flex gap-2 text-[8px] font-bold text-slate-500 uppercase">
                        {rem.morning && <span>Morning</span>}
                        {rem.afternoon && <span>Afternoon</span>}
                        {rem.evening && <span>Evening</span>}
                        {rem.night && <span>Night</span>}
                      </div>
                    </div>

                    <button
                      onClick={() => toggleAdherence(rem.id, taken)}
                      className={`rounded-xl px-4 py-2 text-xs font-bold flex items-center gap-1.5 transition ${taken ? 'bg-emerald-500 text-white shadow-md shadow-emerald-900/10' : 'bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'}`}
                    >
                      <Check size={14} />
                      {taken ? 'Taken' : 'Mark Taken'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default MedicineManager;
