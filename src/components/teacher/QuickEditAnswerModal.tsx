import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Edit3,
  Eye,
  FileCheck2,
  FlaskConical,
  HelpCircle,
  Loader2,
  RotateCcw,
  Save,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { Exam, Question, StudentSubmission } from '../../types';
import { GRADE_LABELS } from '../../constants/subjects';
import { ChemRenderer } from '../../utils/chemRenderer';
import {
  isMultiSelectQuestion,
  normalizeOptionIdList,
  resolveQuestionCorrectOptionIds,
} from '../../utils/gradingEngine';
import { getUnifiedExamCode } from '../../utils/urlHelper';
import { useQuickEditExamAnswers } from '../../hooks/useQuickEditExamAnswers';
import { useModalBack } from '../../hooks/useNavigationHistory';

export interface QuickEditAnswerModalProps {
  isOpen: boolean;
  exam: Exam | null;
  examSubmissions: StudentSubmission[];
  currentUserId?: string;
  onClose: () => void;
  onSaved: (payload: {
    updatedExam: Exam;
    regradedSubmissions?: StudentSubmission[];
    regradedCount: number;
    changedScoreCount: number;
  }) => void;
  onShowToast?: (message: string, type?: 'success' | 'error') => void;
}

type ModalMode = 'view' | 'edit';
type PartFilter = 'all' | 'part1' | 'part2' | 'part3';

function deepCloneQuestions(questions: Question[]): Question[] {
  return (questions || []).map((q) => ({
    ...q,
    options: Array.isArray(q.options) ? q.options.map((opt) => ({ ...opt })) : undefined,
    correctOptionIds: Array.isArray(q.correctOptionIds) ? [...q.correctOptionIds] : undefined,
    statements: Array.isArray(q.statements) ? q.statements.map((st) => ({ ...st })) : undefined,
    shortAnswerConfig: q.shortAnswerConfig
      ? {
          ...q.shortAnswerConfig,
          acceptableAnswers: Array.isArray(q.shortAnswerConfig.acceptableAnswers)
            ? [...q.shortAnswerConfig.acceptableAnswers]
            : [],
        }
      : undefined,
  }));
}

function getShortAnswerDisplayValue(q: Question): string {
  const cfg = q.shortAnswerConfig;
  if (!cfg) return '';
  if (Array.isArray(cfg.acceptableAnswers) && cfg.acceptableAnswers.length > 0) {
    const first = String(cfg.acceptableAnswers[0] ?? '').trim();
    if (first) return first;
  }
  if (cfg.isNumeric && typeof cfg.numericValue === 'number' && Number.isFinite(cfg.numericValue)) {
    return String(cfg.numericValue);
  }
  return '';
}

function serializeQuestionEditableSignature(q: Question): string {
  const correctIds = resolveQuestionCorrectOptionIds(q);
  const stAnswers = (q.statements || []).map((s) => `${s.id}:${Boolean(s.correctAnswer)}`).join('|');
  const shortVal = getShortAnswerDisplayValue(q).trim();
  const explanation = (q.explanation || '').trim();
  return JSON.stringify({
    correctIds,
    stAnswers,
    shortVal,
    explanation,
  });
}

function getQuestionPartKey(q: Question): 'part1' | 'part2' | 'part3' {
  if (q.type === 'part2_true_false') return 'part2';
  if (q.type === 'part3_short_answer') return 'part3';
  return 'part1';
}

function getPartBadgeLabel(q: Question): string {
  if (q.type === 'part2_true_false') return 'Phần II · Đúng / Sai';
  if (q.type === 'part3_short_answer') return 'Phần III · Trả lời ngắn';
  if (q.type === 'part1_multiple_choice' || isMultiSelectQuestion(q)) {
    return 'Phần I · Nhiều đáp án';
  }
  return 'Phần I · Trắc nghiệm 4 lựa chọn';
}

export const QuickEditAnswerModal: React.FC<QuickEditAnswerModalProps> = ({
  isOpen,
  exam,
  examSubmissions,
  currentUserId,
  onClose,
  onSaved,
  onShowToast,
}) => {
  const { isSaving, savingStage, error, clearError, saveQuickEditAnswers } =
    useQuickEditExamAnswers();

  const [mode, setMode] = useState<ModalMode>('view');
  const [partFilter, setPartFilter] = useState<PartFilter>('all');
  const [draftQuestions, setDraftQuestions] = useState<Question[]>([]);
  const [openSolutionIds, setOpenSolutionIds] = useState<Record<string, boolean>>({});
  const [showRegradePrompt, setShowRegradePrompt] = useState(false);
  const [showDiscardPrompt, setShowDiscardPrompt] = useState(false);

  // Sync draft state whenever modal opens or target exam changes
  useEffect(() => {
    if (isOpen && exam) {
      setDraftQuestions(deepCloneQuestions(exam.questions || []));
      setMode('view');
      setPartFilter('all');
      setOpenSolutionIds({});
      setShowRegradePrompt(false);
      setShowDiscardPrompt(false);
      clearError();
    }
  }, [isOpen, exam?.id, exam?.updatedAt]);

  // Close with Escape key (with unsaved-change protection)
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) {
        if (showRegradePrompt) {
          setShowRegradePrompt(false);
        } else if (showDiscardPrompt) {
          setShowDiscardPrompt(false);
        } else {
          handleRequestClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const originalSignatures = useMemo(() => {
    const map = new Map<string, string>();
    (exam?.questions || []).forEach((q) => {
      map.set(q.id, serializeQuestionEditableSignature(q));
    });
    return map;
  }, [exam]);

  const modifiedQuestionIds = useMemo(() => {
    const changed = new Set<string>();
    draftQuestions.forEach((q) => {
      const origSig = originalSignatures.get(q.id);
      if (origSig !== serializeQuestionEditableSignature(q)) {
        changed.add(q.id);
      }
    });
    return changed;
  }, [draftQuestions, originalSignatures]);

  const changedCount = modifiedQuestionIds.size;
  const hasChanges = changedCount > 0;

  // Browser Back / mobile swipe-Back closes modal (or shows discard prompt if answers were edited)
  useModalBack({
    isOpen: isOpen && Boolean(exam),
    modalId: `quick-edit-answers-${exam?.id || 'none'}`,
    onClose: () => {
      if (!isSaving) onClose();
    },
    hasUnsavedChanges: hasChanges || isSaving,
    onBackBlocked: () => {
      if (!isSaving && hasChanges) {
        setShowDiscardPrompt(true);
      }
    },
  });

  const partCounts = useMemo(() => {
    let part1 = 0;
    let part2 = 0;
    let part3 = 0;
    draftQuestions.forEach((q) => {
      const k = getQuestionPartKey(q);
      if (k === 'part1') part1++;
      else if (k === 'part2') part2++;
      else part3++;
    });
    return { part1, part2, part3 };
  }, [draftQuestions]);

  const visibleEntries = useMemo(() => {
    return draftQuestions
      .map((q, idx) => ({ question: q, orderIndex: idx + 1 }))
      .filter((entry) => {
        if (partFilter === 'all') return true;
        return getQuestionPartKey(entry.question) === partFilter;
      });
  }, [draftQuestions, partFilter]);

  if (!isOpen || !exam) return null;

  const roomCode = getUnifiedExamCode(exam);
  const subjectLabel = exam.subjectName?.trim() || 'Hóa học';
  const gradeLabel = GRADE_LABELS[exam.grade] || `Lớp ${exam.grade}`;
  const submissionCount = examSubmissions.length;

  const handleRequestClose = () => {
    if (isSaving) return;
    if (hasChanges) {
      setShowDiscardPrompt(true);
      return;
    }
    onClose();
  };

  const handleResetChanges = () => {
    setDraftQuestions(deepCloneQuestions(exam.questions || []));
    setOpenSolutionIds({});
    clearError();
  };

  // --- Interactive Edit Handlers for 3 GDPT 2018 Formats ---

  const handleSelectMcqAnswer = (questionId: string, optionId: string) => {
    setDraftQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== questionId) return q;
        const isMulti = q.type === 'part1_multiple_choice';
        let nextCorrectIds: string[];

        if (isMulti) {
          const current = resolveQuestionCorrectOptionIds(q);
          if (current.includes(optionId)) {
            nextCorrectIds = current.filter((id) => id !== optionId);
          } else {
            nextCorrectIds = normalizeOptionIdList([...current, optionId]);
          }
          if (nextCorrectIds.length === 0) {
            nextCorrectIds = [optionId];
          }
        } else {
          nextCorrectIds = [optionId];
        }

        const nextOptions = (q.options || []).map((opt) => ({
          ...opt,
          isCorrect: nextCorrectIds.includes(opt.id),
        }));

        return {
          ...q,
          options: nextOptions,
          correctOptionId: nextCorrectIds[0],
          correctOptionIds: nextCorrectIds,
        };
      })
    );
  };

  const handleToggleTrueFalseStatement = (
    questionId: string,
    statementId: string,
    nextValue: boolean
  ) => {
    setDraftQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== questionId) return q;
        return {
          ...q,
          statements: (q.statements || []).map((st) =>
            st.id === statementId ? { ...st, correctAnswer: nextValue } : st
          ),
        };
      })
    );
  };

  const handleShortAnswerChange = (questionId: string, rawInput: string) => {
    // Allow up to 4 characters per GDPT 2018 standard short-answer grid
    const trimmedMax = rawInput.slice(0, 4);
    const cleaned = trimmedMax.trim();
    const numericCandidate = cleaned.replace(',', '.');
    const isValidNumeric = /^-?\d+(?:\.\d+)?$/.test(numericCandidate);
    const parsedNum = isValidNumeric ? Number.parseFloat(numericCandidate) : undefined;

    setDraftQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== questionId) return q;
        const prevCfg = q.shortAnswerConfig || {
          acceptableAnswers: [],
          isNumeric: false,
        };

        const acceptableAnswers = cleaned
          ? Array.from(
              new Set([
                cleaned,
                ...(cleaned.includes(',') ? [cleaned.replace(',', '.')] : []),
                ...(cleaned.includes('.') ? [cleaned.replace('.', ',')] : []),
              ])
            )
          : [];

        return {
          ...q,
          shortAnswerConfig: {
            ...prevCfg,
            acceptableAnswers,
            isNumeric: isValidNumeric,
            numericValue: isValidNumeric ? parsedNum : undefined,
            tolerance: isValidNumeric ? (prevCfg.tolerance ?? 0.01) : prevCfg.tolerance,
          },
        };
      })
    );
  };

  const handleExplanationChange = (questionId: string, nextExplanation: string) => {
    setDraftQuestions((prev) =>
      prev.map((q) => (q.id === questionId ? { ...q, explanation: nextExplanation } : q))
    );
  };

  const toggleSolutionEditor = (questionId: string) => {
    setOpenSolutionIds((prev) => ({ ...prev, [questionId]: !prev[questionId] }));
  };

  const executeSave = async (regradeExistingSubmissions: boolean) => {
    setShowRegradePrompt(false);
    const res = await saveQuickEditAnswers({
      exam,
      updatedQuestions: draftQuestions,
      existingSubmissions: examSubmissions,
      regradeExistingSubmissions,
      ownerId: currentUserId || exam.ownerId,
    });

    if (!res.ok || !res.updatedExam) {
      onShowToast?.(res.errorMessage || 'Lưu thay đổi thất bại. Vui lòng thử lại.', 'error');
      return;
    }

    onSaved({
      updatedExam: res.updatedExam,
      regradedSubmissions: res.regradedSubmissions,
      regradedCount: res.regradedCount,
      changedScoreCount: res.changedScoreCount,
    });

    if (regradeExistingSubmissions && res.regradedCount > 0) {
      onShowToast?.(
        `Đã lưu đáp án mới và chấm lại ${res.regradedCount} bài nộp (${res.changedScoreCount} bài thay đổi điểm).`,
        'success'
      );
    } else {
      onShowToast?.(
        `Đã cập nhật đáp án cho ${changedCount} câu hỏi trong đề ${roomCode}.`,
        'success'
      );
    }

    onClose();
  };

  const handleSaveButtonClick = () => {
    if (!hasChanges || isSaving) return;
    if (submissionCount > 0) {
      setShowRegradePrompt(true);
    } else {
      void executeSave(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-0 sm:p-4 lg:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={`Xem và sửa đáp án đề thi ${exam.title}`}
    >
      <div className="bg-slate-50 w-full h-full sm:h-[94vh] sm:max-w-6xl sm:rounded-3xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden relative">
        {/* === STICKY HEADER & TOOLBAR === */}
        <header className="sticky top-0 z-20 bg-white border-b border-slate-200 px-4 sm:px-6 py-4 space-y-3.5 shrink-0 shadow-2xs">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            {/* Exam Identity */}
            <div className="min-w-0 flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-teal-600 text-white flex items-center justify-center shrink-0 shadow-xs mt-0.5">
                <FileCheck2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base sm:text-lg font-extrabold text-slate-900 truncate max-w-full sm:max-w-xl">
                    {exam.title}
                  </h2>
                  {hasChanges && (
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-lg bg-amber-100 text-amber-900 border border-amber-300 tabular-nums">
                      Đã sửa {changedCount} câu
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 mt-1 tabular-nums">
                  <span className="font-mono font-bold px-2 py-0.5 rounded-md bg-teal-50 text-teal-800 border border-teal-200">
                    Mã phòng: {roomCode}
                  </span>
                  <span className="inline-flex items-center gap-1 font-medium">
                    <BookOpen className="w-3.5 h-3.5 text-slate-400" />
                    <span>
                      {subjectLabel} · {gradeLabel}
                    </span>
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                    <HelpCircle className="w-3.5 h-3.5 text-slate-400" />
                    <span>{draftQuestions.length} câu hỏi</span>
                  </span>
                  {submissionCount > 0 && (
                    <>
                      <span aria-hidden="true" className="text-slate-300">
                        ·
                      </span>
                      <span className="inline-flex items-center gap-1 font-semibold text-indigo-700">
                        <Users className="w-3.5 h-3.5 text-indigo-500" />
                        <span>{submissionCount} bài đã nộp</span>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Sticky Right Controls: Save CTA + Reset + Close */}
            <div className="flex flex-wrap items-center gap-2 self-end lg:self-auto shrink-0">
              {hasChanges && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleResetChanges}
                  title="Hoàn tác toàn bộ thay đổi chưa lưu"
                  className="min-h-[38px] px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-600 text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Hoàn tác</span>
                </button>
              )}

              <button
                type="button"
                disabled={!hasChanges || isSaving}
                onClick={handleSaveButtonClick}
                className={`min-h-[38px] px-4 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-2 transition-all tabular-nums ${
                  hasChanges && !isSaving
                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-md shadow-emerald-600/20 ring-2 ring-emerald-500/20'
                    : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed'
                }`}
              >
                {isSaving ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Đang lưu...</span>
                  </>
                ) : (
                  <>
                    <Save className="w-4 h-4" />
                    <span>
                      {hasChanges ? `Lưu thay đổi (${changedCount})` : 'Lưu thay đổi'}
                    </span>
                  </>
                )}
              </button>

              <button
                type="button"
                disabled={isSaving}
                onClick={handleRequestClose}
                aria-label="Đóng cửa sổ"
                className="min-h-[38px] w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-500 hover:text-slate-800 inline-flex items-center justify-center transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Second Toolbar Row: Mode Switcher + Part Filter */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2.5 border-t border-slate-100">
            {/* Toggle Mode: View vs Quick-Edit */}
            <div
              className="inline-flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200 self-start"
              role="tablist"
              aria-label="Chế độ xem hoặc sửa đáp án"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'view'}
                onClick={() => setMode('view')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition-all ${
                  mode === 'view'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Eye className="w-3.5 h-3.5 text-teal-600" />
                <span>Chế độ Xem</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'edit'}
                onClick={() => setMode('edit')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition-all ${
                  mode === 'edit'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Chế độ Sửa đáp án</span>
              </button>
            </div>

            {/* Part Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
              {(
                [
                  { id: 'all', label: `Tất cả (${draftQuestions.length})`, show: true },
                  { id: 'part1', label: `Phần I (${partCounts.part1})`, show: partCounts.part1 > 0 },
                  { id: 'part2', label: `Phần II (${partCounts.part2})`, show: partCounts.part2 > 0 },
                  { id: 'part3', label: `Phần III (${partCounts.part3})`, show: partCounts.part3 > 0 },
                ] as const
              )
                .filter((item) => item.show)
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setPartFilter(item.id)}
                    className={`px-2.5 py-1.5 rounded-lg font-bold border transition-colors ${
                      partFilter === item.id
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
            </div>
          </div>

          {mode === 'edit' && (
            <div className="px-3.5 py-2 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-indigo-600 shrink-0" />
              <span>
                <strong>Chế độ Sửa nhanh đang bật:</strong> Bấm trực tiếp vào nút <strong>A/B/C/D</strong>, nút chuyển <strong>[Đúng]/[Sai]</strong>, ô nhập <strong>Trả lời ngắn</strong> hoặc nút <strong>Sửa lời giải</strong> để cập nhật ngay lập tức.
              </span>
            </div>
          )}

          {savingStage && (
            <div className="px-3.5 py-2 rounded-xl bg-teal-50 border border-teal-200 text-xs font-semibold text-teal-900 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-teal-600 shrink-0" />
              <span>{savingStage}</span>
            </div>
          )}

          {error && (
            <div className="px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800 flex items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{error}</span>
              </span>
              <button
                type="button"
                onClick={clearError}
                className="text-rose-600 hover:text-rose-800 font-bold"
              >
                Đóng
              </button>
            </div>
          )}
        </header>

        {/* === SCROLLABLE QUESTIONS LIST === */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4">
          {visibleEntries.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-sm font-semibold text-slate-500">
              Đề thi chưa có câu hỏi nào trong phần đã chọn.
            </div>
          ) : (
            visibleEntries.map(({ question: q, orderIndex }) => {
              const isModified = modifiedQuestionIds.has(q.id);
              const isPart1 =
                q.type === 'part1_single_choice' || q.type === 'part1_multiple_choice';
              const isPart2 = q.type === 'part2_true_false';
              const isPart3 = q.type === 'part3_short_answer';
              const correctIds = resolveQuestionCorrectOptionIds(q);
              const shortValue = getShortAnswerDisplayValue(q);
              const isSolutionEditing = Boolean(openSolutionIds[q.id]);

              return (
                <article
                  key={`${q.id}_${orderIndex}`}
                  className={`bg-white rounded-2xl border-2 p-4 sm:p-5 shadow-2xs space-y-4 transition-colors ${
                    isModified
                      ? 'border-amber-300 ring-2 ring-amber-100'
                      : 'border-slate-200/90'
                  }`}
                >
                  {/* Question Meta Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-white font-mono text-xs font-extrabold tabular-nums">
                        Câu {orderIndex}
                      </span>
                      <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-lg bg-blue-50 text-blue-800 border border-blue-200">
                        {getPartBadgeLabel(q)}
                      </span>
                      {q.code && (
                        <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                          {q.code}
                        </span>
                      )}
                      {isModified && (
                        <span className="text-[11px] font-bold px-2 py-0.5 rounded-lg bg-amber-100 text-amber-900 border border-amber-300">
                          Đã thay đổi
                        </span>
                      )}
                    </div>

                    {/* Quick Circular A/B/C/D Answer Selector in Header for Part I */}
                    {isPart1 && Array.isArray(q.options) && q.options.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] font-semibold text-slate-500 mr-1">
                          Đáp án đúng:
                        </span>
                        {q.options.map((opt) => {
                          const isCorrect = correctIds.includes(opt.id);
                          return (
                            <button
                              key={`quick-circle-${q.id}-${opt.id}`}
                              type="button"
                              disabled={mode !== 'edit'}
                              onClick={() => handleSelectMcqAnswer(q.id, opt.id)}
                              title={
                                mode === 'edit'
                                  ? `Chọn ${opt.id} làm đáp án đúng`
                                  : 'Chuyển sang Chế độ Sửa đáp án để thay đổi'
                              }
                              className={`w-8 h-8 rounded-full font-mono text-xs font-extrabold border-2 inline-flex items-center justify-center transition-all ${
                                isCorrect
                                  ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                                  : mode === 'edit'
                                  ? 'bg-white text-slate-700 border-slate-300 hover:border-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 cursor-pointer'
                                  : 'bg-slate-50 text-slate-400 border-slate-200 cursor-default'
                              }`}
                            >
                              {opt.id}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Question Stem */}
                  <div className="text-sm sm:text-[15px] font-semibold text-slate-900 leading-relaxed">
                    <ChemRenderer text={q.content} />
                  </div>

                  {q.imageUrl && (
                    <div className="rounded-xl overflow-hidden border border-slate-200 bg-slate-50 p-2 max-w-md">
                      <img
                        src={q.imageUrl}
                        alt={`Hình minh họa Câu ${orderIndex}`}
                        className="w-full max-h-64 object-contain rounded-lg"
                      />
                    </div>
                  )}

                  {/* === FORMAT 1: PART I MCQ (4 OPTIONS) === */}
                  {isPart1 && Array.isArray(q.options) && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-sm">
                      {q.options.map((opt) => {
                        const isCorrect = correctIds.includes(opt.id);
                        return (
                          <div
                            key={opt.id}
                            onClick={() => {
                              if (mode === 'edit') handleSelectMcqAnswer(q.id, opt.id);
                            }}
                            role={mode === 'edit' ? 'button' : undefined}
                            tabIndex={mode === 'edit' ? 0 : undefined}
                            onKeyDown={(e) => {
                              if (mode === 'edit' && (e.key === 'Enter' || e.key === ' ')) {
                                e.preventDefault();
                                handleSelectMcqAnswer(q.id, opt.id);
                              }
                            }}
                            className={`p-3 rounded-xl border-2 flex items-start justify-between gap-2.5 transition-all ${
                              isCorrect
                                ? 'bg-emerald-50 border-emerald-400 text-emerald-950 font-semibold'
                                : mode === 'edit'
                                ? 'bg-white border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/40 text-slate-800 cursor-pointer'
                                : 'bg-slate-50 border-slate-200 text-slate-800'
                            }`}
                          >
                            <div className="flex items-start gap-2.5 min-w-0">
                              <span
                                className={`w-6 h-6 rounded-full text-xs font-extrabold inline-flex items-center justify-center shrink-0 mt-0.5 ${
                                  isCorrect
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-slate-200/80 text-slate-700'
                                }`}
                              >
                                {opt.id}
                              </span>
                              <div className="min-w-0 leading-relaxed">
                                <ChemRenderer text={opt.text} />
                              </div>
                            </div>
                            {isCorrect && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-600 text-white text-[10px] font-extrabold shrink-0 whitespace-nowrap">
                                <Check className="w-3 h-3" />
                                <span>Đúng</span>
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* === FORMAT 2: PART II TRUE / FALSE (a, b, c, d) === */}
                  {isPart2 && Array.isArray(q.statements) && (
                    <div className="space-y-2">
                      {q.statements.map((st) => {
                        const isTrue = Boolean(st.correctAnswer);
                        return (
                          <div
                            key={st.id}
                            className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                              isTrue
                                ? 'bg-emerald-50/50 border-emerald-200'
                                : 'bg-rose-50/40 border-rose-200'
                            }`}
                          >
                            <div className="flex items-start gap-2 text-sm text-slate-900 min-w-0 flex-1 leading-relaxed">
                              <span className="font-extrabold text-indigo-700 shrink-0">
                                {st.id})
                              </span>
                              <div className="min-w-0">
                                <ChemRenderer text={st.statement} />
                              </div>
                            </div>

                            {mode === 'edit' ? (
                              <div
                                className="inline-flex items-center rounded-xl border border-slate-200 bg-white p-0.5 shrink-0 self-end sm:self-center"
                                role="group"
                                aria-label={`Đáp án ý ${st.id}`}
                              >
                                <button
                                  type="button"
                                  onClick={() => handleToggleTrueFalseStatement(q.id, st.id, true)}
                                  className={`px-3 py-1 rounded-lg text-xs font-extrabold transition-colors ${
                                    isTrue
                                      ? 'bg-emerald-600 text-white shadow-2xs'
                                      : 'text-slate-500 hover:text-emerald-700 hover:bg-emerald-50'
                                  }`}
                                >
                                  Đúng
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleToggleTrueFalseStatement(q.id, st.id, false)}
                                  className={`px-3 py-1 rounded-lg text-xs font-extrabold transition-colors ${
                                    !isTrue
                                      ? 'bg-rose-600 text-white shadow-2xs'
                                      : 'text-slate-500 hover:text-rose-700 hover:bg-rose-50'
                                  }`}
                                >
                                  Sai
                                </button>
                              </div>
                            ) : (
                              <span
                                className={`px-3 py-1 rounded-lg text-xs font-extrabold shrink-0 self-end sm:self-center ${
                                  isTrue
                                    ? 'bg-emerald-100 text-emerald-900 border border-emerald-300'
                                    : 'bg-rose-100 text-rose-900 border border-rose-300'
                                }`}
                              >
                                {isTrue ? 'ĐÚNG' : 'SAI'}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* === FORMAT 3: PART III SHORT ANSWER (MAX 4 CHARS) === */}
                  {isPart3 && (
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <span className="text-xs font-bold text-slate-700 block">
                          Đáp án chuẩn (Trả lời ngắn · tối đa 4 ký tự)
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Hỗ trợ số nguyên, số thập phân (dấu phẩy hoặc chấm) hoặc ký hiệu ngắn tối đa 4 ký tự.
                        </span>
                      </div>

                      {mode === 'edit' ? (
                        <div className="flex items-center gap-2 shrink-0">
                          <input
                            type="text"
                            maxLength={4}
                            value={shortValue}
                            onChange={(e) => handleShortAnswerChange(q.id, e.target.value)}
                            placeholder="VD: 12,5"
                            className="w-28 px-3 py-2 rounded-xl border-2 border-indigo-300 bg-white focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 font-mono text-sm font-extrabold text-center text-slate-900 tracking-wider"
                          />
                          <span className="text-[11px] font-mono font-bold text-slate-400 tabular-nums">
                            {shortValue.length}/4
                          </span>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-2 shrink-0">
                          <span className="px-4 py-1.5 rounded-xl bg-emerald-100 border border-emerald-300 font-mono text-sm font-extrabold text-emerald-950 tracking-wider">
                            {shortValue || 'Chưa có đáp án'}
                          </span>
                          {q.shortAnswerConfig?.unit && (
                            <span className="text-xs font-semibold text-slate-600">
                              ({q.shortAnswerConfig.unit})
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* === DETAILED SOLUTION / EXPLANATION SECTION === */}
                  <div className="pt-2 border-t border-slate-100 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-blue-900 inline-flex items-center gap-1.5">
                        <FlaskConical className="w-3.5 h-3.5 text-blue-600" />
                        <span>Hướng dẫn giải chi tiết</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          if (!isSolutionEditing && mode === 'view') {
                            setMode('edit');
                          }
                          toggleSolutionEditor(q.id);
                        }}
                        className="px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-800 text-[11px] font-bold inline-flex items-center gap-1 transition-colors"
                      >
                        <Edit3 className="w-3 h-3" />
                        <span>
                          {isSolutionEditing
                            ? 'Thu gọn khung sửa'
                            : q.explanation?.trim()
                            ? 'Sửa lời giải'
                            : 'Thêm lời giải'}
                        </span>
                      </button>
                    </div>

                    {isSolutionEditing ? (
                      <div className="space-y-2.5">
                        <textarea
                          rows={3}
                          value={q.explanation || ''}
                          onChange={(e) => handleExplanationChange(q.id, e.target.value)}
                          placeholder="Nhập phương pháp giải, công thức hóa học / LaTeX (VD: $n_{CO_2} = \\frac{4,48}{22,4} = 0,2\\text{ mol}$, H_2SO_4)..."
                          className="w-full p-3 rounded-xl border border-indigo-300 bg-white focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 text-xs sm:text-sm text-slate-800 leading-relaxed"
                        />
                        {q.explanation?.trim() && (
                          <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200/80 text-xs sm:text-sm text-blue-950">
                            <span className="text-[10px] font-extrabold uppercase tracking-wider text-blue-700 block mb-1">
                              Xem trước hiển thị KaTeX / Công thức Hóa học
                            </span>
                            <ChemRenderer text={q.explanation} />
                          </div>
                        )}
                      </div>
                    ) : q.explanation?.trim() ? (
                      <div className="p-3.5 rounded-xl bg-blue-50/60 border border-blue-200/70 text-xs sm:text-sm text-blue-950 leading-relaxed">
                        <ChemRenderer text={q.explanation} />
                      </div>
                    ) : (
                      <p className="text-xs italic text-slate-400">
                        Chưa có hướng dẫn giải cho câu này. Nhấn &ldquo;Thêm lời giải&rdquo; để bổ sung nhanh.
                      </p>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* === RE-GRADE CONFIRMATION OVERLAY === */}
        {showRegradePrompt && (
          <div className="fixed inset-0 z-[80] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white w-full max-w-lg rounded-2xl shadow-2xl border border-slate-200 p-6 space-y-4">
              <div className="flex items-start gap-3.5">
                <div className="w-11 h-11 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-base font-extrabold text-slate-900">
                    Tự động chấm lại bài làm đã nộp?
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                    Đề thi này đã có{' '}
                    <strong className="text-slate-900">{submissionCount} học sinh nộp bài</strong>. Bạn có muốn tự động{' '}
                    <strong className="text-emerald-700">CHẤM LẠI TOÀN BỘ</strong> bài làm đã nộp theo đáp án mới không?
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 space-y-1">
                <p>
                  • <strong>Chọn Có:</strong> Cập nhật đáp án mới lên Firestore và tính lại điểm cho toàn bộ {submissionCount} bài nộp hiện có.
                </p>
                <p>
                  • <strong>Chọn Không:</strong> Chỉ cập nhật đáp án mới cho các lượt thi tiếp theo, giữ nguyên điểm cũ của học sinh đã nộp.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setShowRegradePrompt(false)}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold"
                >
                  Quay lại
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void executeSave(false)}
                  className="px-4 py-2.5 rounded-xl border border-slate-300 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold"
                >
                  Không, chỉ lưu đề
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void executeSave(true)}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 shadow-sm"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Có, lưu &amp; chấm lại toàn bộ</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* === UNSAVED CHANGES DISCARD PROMPT === */}
        {showDiscardPrompt && (
          <div className="fixed inset-0 z-[80] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl border border-slate-200 p-6 space-y-4">
              <div className="space-y-1.5">
                <h3 className="text-base font-extrabold text-slate-900">
                  Bỏ các thay đổi chưa lưu?
                </h3>
                <p className="text-xs sm:text-sm text-slate-600">
                  Bạn đang có <strong>{changedCount} câu hỏi</strong> đã chỉnh sửa đáp án/lời giải nhưng chưa bấm lưu. Bạn muốn tiếp tục chỉnh sửa hay đóng và hủy thay đổi?
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowDiscardPrompt(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold"
                >
                  Tiếp tục sửa
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowDiscardPrompt(false);
                    onClose();
                  }}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold"
                >
                  Hủy thay đổi &amp; Đóng
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
