import React, { useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useNavigationConfirmPrompt } from '../../hooks/useNavigationHistory';

/**
 * Global in-app confirmation modal displayed whenever browser Back or tab switching
 * is intercepted by an active unsaved-changes guard (avoids blocked window.confirm in iframes).
 */
export const NavigationConfirmDialog: React.FC = () => {
  const prompt = useNavigationConfirmPrompt();

  useEffect(() => {
    if (!prompt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        prompt.onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [prompt]);

  if (!prompt) return null;

  return (
    <div
      className="fixed inset-0 z-[120] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={prompt.onCancel}
    >
      <div
        className="bg-white w-full max-w-md rounded-2xl border border-slate-200 shadow-2xl p-6 space-y-4"
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="nav-guard-title"
        aria-describedby="nav-guard-desc"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h3 id="nav-guard-title" className="text-base font-bold text-slate-900">
              Cảnh báo thay đổi chưa lưu
            </h3>
            <p id="nav-guard-desc" className="text-sm text-slate-600 leading-relaxed">
              {prompt.message}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            onClick={prompt.onCancel}
            className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold transition-colors"
          >
            Ở lại trang này
          </button>
          <button
            type="button"
            onClick={prompt.onConfirm}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold shadow-xs transition-colors"
          >
            Vẫn quay lại
          </button>
        </div>
      </div>
    </div>
  );
};
