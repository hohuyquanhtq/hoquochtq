import React, { useState, useEffect } from 'react';
import { Repeat, Infinity as InfinityIcon } from 'lucide-react';
import { normalizeMaxAttempts } from '../../utils/examAttempts';

interface MaxAttemptsControlProps {
  value: number; // 0 = unlimited, >= 1 = finite attempts
  onChange: (nextValue: number) => void;
  compact?: boolean;
}

type AttemptPresetMode = '1' | '2' | '3' | 'custom' | 'unlimited';

function resolveMode(val: number): AttemptPresetMode {
  const normalized = normalizeMaxAttempts(val);
  if (normalized === 0) return 'unlimited';
  if (normalized === 1) return '1';
  if (normalized === 2) return '2';
  if (normalized === 3) return '3';
  return 'custom';
}

export const MaxAttemptsControl: React.FC<MaxAttemptsControlProps> = ({
  value,
  onChange,
  compact = false,
}) => {
  const normalizedValue = normalizeMaxAttempts(value);
  const [mode, setMode] = useState<AttemptPresetMode>(() => resolveMode(normalizedValue));
  const [customInput, setCustomInput] = useState<string>(
    normalizedValue > 3 ? String(normalizedValue) : '5'
  );

  useEffect(() => {
    const nextMode = resolveMode(value);
    setMode((prev) => {
      if (prev === 'custom' && normalizeMaxAttempts(value) >= 1) {
        return 'custom';
      }
      return nextMode;
    });
    if (normalizeMaxAttempts(value) > 0) {
      setCustomInput(String(normalizeMaxAttempts(value)));
    }
  }, [value]);

  const handleSelectMode = (nextMode: AttemptPresetMode) => {
    setMode(nextMode);
    if (nextMode === 'unlimited') {
      onChange(0);
    } else if (nextMode === '1' || nextMode === '2' || nextMode === '3') {
      onChange(Number(nextMode));
    } else {
      const parsed = Number.parseInt(customInput, 10);
      const safeCustom = Number.isFinite(parsed) && parsed >= 1 ? Math.min(1000, parsed) : 5;
      setCustomInput(String(safeCustom));
      onChange(safeCustom);
    }
  };

  const handleCustomChange = (raw: string) => {
    setCustomInput(raw);
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      onChange(Math.min(1000, parsed));
    }
  };

  const handleCustomBlur = () => {
    const parsed = Number.parseInt(customInput, 10);
    const safe = Number.isFinite(parsed) && parsed >= 1 ? Math.min(1000, parsed) : 1;
    setCustomInput(String(safe));
    onChange(safe);
  };

  const options: { id: AttemptPresetMode; label: string }[] = [
    { id: '1', label: '1 lần' },
    { id: '2', label: '2 lần' },
    { id: '3', label: '3 lần' },
    { id: 'custom', label: 'Tùy chỉnh' },
    { id: 'unlimited', label: 'Không giới hạn' },
  ];

  return (
    <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
      <div className="flex items-center justify-between gap-2">
        <label className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
          <Repeat className="w-3.5 h-3.5 text-teal-600 shrink-0" />
          <span>Số lần học sinh được phép làm bài</span>
        </label>
        <span className="text-[11px] font-bold text-teal-700 tabular-nums">
          {normalizedValue === 0 ? 'Không giới hạn' : `Tối đa ${normalizedValue} lần`}
        </span>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
        {options.map((opt) => {
          const active = mode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => handleSelectMode(opt.id)}
              className={`px-2 py-2 rounded-xl border text-[11px] font-bold transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                active
                  ? 'bg-teal-600 border-teal-600 text-white shadow-xs'
                  : 'bg-white border-slate-200 text-slate-700 hover:border-teal-300 hover:bg-teal-50/50'
              }`}
            >
              {opt.id === 'unlimited' && <InfinityIcon className="w-3.5 h-3.5 shrink-0" />}
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>

      {mode === 'custom' && (
        <div className="flex items-center gap-2 pt-0.5">
          <span className="text-xs text-slate-600 font-medium">Nhập số lượt tối đa:</span>
          <input
            type="number"
            min={1}
            max={1000}
            step={1}
            value={customInput}
            onChange={(e) => handleCustomChange(e.target.value)}
            onBlur={handleCustomBlur}
            className="w-24 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-900 text-center focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
          <span className="text-[11px] text-slate-500">lần (1 – 1000)</span>
        </div>
      )}

      <p className="text-[11px] text-slate-500 leading-relaxed">
        {normalizedValue === 0
          ? 'Học sinh có thể làm lại đề thi nhiều lần để luyện tập mà không bị giới hạn lượt.'
          : normalizedValue === 1
          ? 'Mặc định: mỗi tài khoản học sinh chỉ được nộp bài duy nhất 1 lần.'
          : `Mỗi tài khoản học sinh được làm và nộp bài tối đa ${normalizedValue} lần; hệ thống sẽ chặn khi hết lượt.`}
      </p>
    </div>
  );
};
