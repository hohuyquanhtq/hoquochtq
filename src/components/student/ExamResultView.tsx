import React, { useState, useEffect } from 'react';
import { StudentSubmission, Exam, ExamAnswerReviewCheck } from '../../types';
import { 
  Award, 
  CheckCircle2, 
  XCircle, 
  Clock, 
  ArrowLeft, 
  Share2, 
  FileText, 
  AlertCircle,
  HelpCircle,
  ShieldCheck,
  FlaskConical,
  Lock,
  Eye,
  RefreshCw,
  RotateCcw,
  BookOpen,
} from 'lucide-react';
import { ChemRenderer } from '../../utils/chemRenderer';
import {
  evaluateLocalAnswerReviewPolicy,
  requestAnswerReviewOnServer,
} from '../../services/examSecurityApi';
import { rehydrateExamWithAnswerKeys } from '../../services/firebase';
import { StudentExamAttemptSummary } from '../../utils/examAttempts';
import {
  extractQuestionGroupClusters,
  hydrateQuestionGroups,
} from '../../utils/questionGroupHelper';

interface ExamResultViewProps {
  submission: StudentSubmission;
  exam?: Exam;
  answerReviewCheck?: ExamAnswerReviewCheck | null;
  attemptSummary?: StudentExamAttemptSummary | null;
  submitSyncError?: string | null;
  isRetryingSubmit?: boolean;
  onRetrySubmit?: () => void;
  onRetakeExam?: () => void;
  isTeacherPreview?: boolean;
  onUnlockAnswers?: (hydratedExam: Exam) => void;
  onBackToHome: () => void;
}

function examHasHydratedAnswerKeys(exam?: Exam): boolean {
  if (!exam || !Array.isArray(exam.questions) || exam.questions.length === 0) return false;
  return exam.questions.some(
    (q) =>
      Boolean(q.correctOptionId) ||
      Boolean(q.shortAnswerConfig?.acceptableAnswers?.length) ||
      Boolean(q.explanation)
  );
}

function cleanInlineOptionText(text?: string): string {
  return (text || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function formatInlineMcqSummary(
  optionIds: string[],
  options: Array<{ id: string; text: string }> | undefined,
  keyColorClass: string
): React.ReactNode {
  if (optionIds.length === 0) {
    return <span className="font-semibold text-slate-500">Chưa trả lời</span>;
  }
  const optMap = new Map((options || []).map((o) => [o.id, o.text]));
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {optionIds.map((id, idx) => {
        const cleanText = cleanInlineOptionText(optMap.get(id));
        return (
          <span key={id} className="inline-flex items-baseline gap-1">
            <span className={`font-semibold ${keyColorClass}`}>{id}.</span>
            {cleanText ? (
              <span className="text-slate-800">
                <ChemRenderer text={cleanText} inline />
              </span>
            ) : null}
            {idx < optionIds.length - 1 ? <span className="text-slate-400">;</span> : null}
          </span>
        );
      })}
    </span>
  );
}

export const ExamResultView: React.FC<ExamResultViewProps> = ({
  submission,
  exam,
  answerReviewCheck,
  attemptSummary,
  submitSyncError,
  isRetryingSubmit = false,
  onRetrySubmit,
  onRetakeExam,
  isTeacherPreview = false,
  onUnlockAnswers,
  onBackToHome,
}) => {
  const [unlockedExam, setUnlockedExam] = useState<Exam | undefined>(undefined);
  const [serverUnlocked, setServerUnlocked] = useState(false);
  const [liveCheck, setLiveCheck] = useState<ExamAnswerReviewCheck | null>(answerReviewCheck || null);
  const [isRequestingAnswers, setIsRequestingAnswers] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  useEffect(() => {
    setUnlockedExam(undefined);
    setServerUnlocked(false);
    setLiveCheck(answerReviewCheck || null);
    setRequestError(null);
  }, [submission.id, answerReviewCheck]);

  const rawActiveExam = unlockedExam || exam;
  const hydratedReviewQuestions = rawActiveExam
    ? hydrateQuestionGroups(rawActiveExam.questions)
    : [];
  const activeExam = rawActiveExam
    ? { ...rawActiveExam, questions: hydratedReviewQuestions }
    : undefined;
  const reviewGroupMeta = extractQuestionGroupClusters(hydratedReviewQuestions);
  const showScore = activeExam ? activeExam.showScoreAfterSubmit !== false : true;

  // Determine whether answer review is authorized AND keys are ready
  const effectivePolicyCheck: ExamAnswerReviewCheck = liveCheck
    ? liveCheck
    : evaluateLocalAnswerReviewPolicy(activeExam, submission.totalScore);

  const hasLocalMasterKeys =
    !submission.gradedByServer && !activeExam?.ownerId && examHasHydratedAnswerKeys(activeExam);

  const canRenderAnswers =
    isTeacherPreview ||
    serverUnlocked ||
    (hasLocalMasterKeys && effectivePolicyCheck.allowed);

  const showSolutions =
    canRenderAnswers && (activeExam ? !!activeExam.showSolutionsAfterSubmit : false);

  const handleRequestAnswerReview = async () => {
    if (isRequestingAnswers) return;
    setRequestError(null);

    if (hasLocalMasterKeys && effectivePolicyCheck.allowed) {
      setServerUnlocked(true);
      return;
    }

    setIsRequestingAnswers(true);
    try {
      const res = await requestAnswerReviewOnServer(submission.examCode);
      setLiveCheck({
        allowed: res.allowed,
        reason: res.reason,
        score: res.score,
        minScore: res.minScore,
        enabledAt: res.enabledAt ?? null,
        message: res.message,
      });

      if (!res.allowed || !res.answerMap) {
        setRequestError(
          res.message ||
            'Bạn chưa đủ điều kiện hoặc bài thi chưa mở chức năng xem đáp án.'
        );
        return;
      }

      const baseExamForHydrate =
        activeExam && Array.isArray(activeExam.questions) && activeExam.questions.length > 0
          ? activeExam
          : res.exam;

      if (baseExamForHydrate) {
        const hydrated = rehydrateExamWithAnswerKeys(
          baseExamForHydrate,
          res.answerMap,
          Boolean(res.showSolutionsAfterSubmit)
        );
        const hydratedWithPolicy: Exam = {
          ...hydrated,
          showSolutionsAfterSubmit: Boolean(res.showSolutionsAfterSubmit),
        };
        setUnlockedExam(hydratedWithPolicy);
        setServerUnlocked(true);
        onUnlockAnswers?.(hydratedWithPolicy);
      } else {
        setServerUnlocked(true);
      }
    } finally {
      setIsRequestingAnswers(false);
    }
  };

  let scoreColor = 'text-blue-700 bg-blue-50 border-blue-200';
  let badgeTitle = 'Đạt Yêu Cầu';
  if (submission.totalScore >= 9.0) {
    scoreColor = 'text-emerald-700 bg-emerald-50 border-emerald-300';
    badgeTitle = 'Xuất Sắc';
  } else if (submission.totalScore >= 8.0) {
    scoreColor = 'text-indigo-700 bg-indigo-50 border-indigo-200';
    badgeTitle = 'Học Lực Giỏi';
  } else if (submission.totalScore < 5.0) {
    scoreColor = 'text-rose-700 bg-rose-50 border-rose-200';
    badgeTitle = 'Cần Cố Gắng Thêm';
  }

  const durationMins = Math.floor(submission.durationSeconds / 60);
  const durationSecs = submission.durationSeconds % 60;

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-12">
      
      {/* Top Navigation */}
      <div className="flex items-center justify-between">
        <button
          onClick={onBackToHome}
          className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center gap-2 shadow-2xs transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Quay lại trang học sinh</span>
        </button>

        <span className="text-xs text-slate-500 font-mono">
          Mã bài thi: {submission.examCode}
        </span>
      </div>

      {/* Server Grading Sync Failure Banner with Retry */}
      {submitSyncError && (
        <div className="p-4 sm:p-5 bg-rose-50 border-2 border-rose-300 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
          <div className="flex items-start gap-3 text-rose-950 text-xs sm:text-sm">
            <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold">Chưa gửi được bài làm lên máy chủ để chấm điểm chính thức</p>
              <p className="text-xs text-rose-800 leading-relaxed">{submitSyncError}</p>
              <p className="text-[11px] text-rose-700 font-medium">
                Bài làm của bạn đã được giữ nguyên trên thiết bị. Nhấn nút bên cạnh để gửi lại ngay.
              </p>
            </div>
          </div>
          {onRetrySubmit && (
            <button
              type="button"
              onClick={onRetrySubmit}
              disabled={isRetryingSubmit}
              className="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-extrabold shadow-md shadow-rose-500/20 flex items-center justify-center gap-2 shrink-0 transition-all"
            >
              <RefreshCw className={`w-4 h-4 ${isRetryingSubmit ? 'animate-spin' : ''}`} />
              <span>{isRetryingSubmit ? 'Đang nộp lại...' : 'Nộp lại lên máy chủ'}</span>
            </button>
          )}
        </div>
      )}

      {/* Hero Score Card */}
      <div className={`p-6 sm:p-8 rounded-3xl border-2 text-center shadow-lg ${scoreColor} space-y-4`}>
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/80 backdrop-blur-xs text-xs font-bold shadow-2xs">
          <Award className="w-4 h-4" />
          <span>{showScore ? `Kết quả thi trực tuyến • ${badgeTitle}` : 'Đã ghi nhận bài làm trực tuyến'}</span>
        </div>

        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900">
            {submission.studentName}
          </h1>
          <p className="text-xs sm:text-sm text-slate-600 mt-1">
            Lớp: {submission.studentClass} • {submission.examTitle}
          </p>
          {!isTeacherPreview && attemptSummary && (
            <p className="text-xs font-semibold text-slate-700 mt-1.5 tabular-nums">
              {attemptSummary.isUnlimited
                ? `Đã hoàn thành ${attemptSummary.usedAttempts} lượt • Đề thi không giới hạn số lần làm lại`
                : attemptSummary.canAttempt
                ? `Lượt làm bài: ${attemptSummary.usedAttempts}/${attemptSummary.maxAttempts} • Còn lại ${attemptSummary.remainingAttempts} lượt`
                : `Lượt làm bài: Đã hoàn thành đủ ${attemptSummary.usedAttempts}/${attemptSummary.maxAttempts} lượt cho phép`}
            </p>
          )}
        </div>

        {/* Big Score Display */}
        {showScore ? (
          <>
            <div className="py-2">
              <span className="text-5xl sm:text-6xl font-black tracking-tight tabular-nums text-slate-900">
                {submission.totalScore.toFixed(2)}
              </span>
              <span className="text-xl font-bold text-slate-500"> / 10.0</span>
              {(typeof submission.totalQuestions === 'number' || typeof submission.wrongQuestionsCount === 'number') && (
                <p className="text-xs font-semibold text-slate-700 mt-2 tabular-nums">
                  Đúng <b className="text-emerald-700">{submission.correctQuestionsCount}</b>
                  {typeof submission.wrongQuestionsCount === 'number' && (
                    <> • Sai <b className="text-rose-700">{submission.wrongQuestionsCount}</b></>
                  )}
                  {typeof submission.unansweredQuestionsCount === 'number' && (
                    <> • Chưa làm <b className="text-slate-700">{submission.unansweredQuestionsCount}</b></>
                  )}
                </p>
              )}
            </div>

            {/* Detailed Breakdown Pill Row */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 max-w-2xl mx-auto text-xs tabular-nums">
              <div className="p-3 bg-white/90 rounded-2xl border border-slate-200/60 shadow-2xs">
                <p className="text-[10px] text-slate-500 font-medium">Phần I (Trắc nghiệm)</p>
                <p className="text-base font-extrabold text-blue-700 mt-0.5">{submission.part1Score.toFixed(2)}đ</p>
              </div>
              <div className="p-3 bg-white/90 rounded-2xl border border-slate-200/60 shadow-2xs">
                <p className="text-[10px] text-slate-500 font-medium">Phần II (Đúng / Sai)</p>
                <p className="text-base font-extrabold text-indigo-700 mt-0.5">{submission.part2Score.toFixed(2)}đ</p>
              </div>
              <div className="p-3 bg-white/90 rounded-2xl border border-slate-200/60 shadow-2xs">
                <p className="text-[10px] text-slate-500 font-medium">Phần III (Trả lời ngắn)</p>
                <p className="text-base font-extrabold text-purple-700 mt-0.5">{submission.part3Score.toFixed(2)}đ</p>
              </div>
              <div className="p-3 bg-white/90 rounded-2xl border border-slate-200/60 shadow-2xs">
                <p className="text-[10px] text-slate-500 font-medium">Thời gian làm</p>
                <p className="text-base font-extrabold text-slate-800 mt-0.5">{durationMins}p {durationSecs}s</p>
              </div>
            </div>
          </>
        ) : (
          <div className="p-4 bg-white/90 rounded-2xl border border-slate-200/80 max-w-xl mx-auto text-xs text-slate-700 font-medium">
            Bài làm của bạn đã được lưu an toàn lúc {new Date(submission.submittedAt).toLocaleTimeString('vi-VN')} (Thời gian làm: {durationMins}p {durationSecs}s).
          </div>
        )}
      </div>

      {/* Floor-score Answer Review Gate */}
      {!canRenderAnswers && (
        <div className="space-y-3">
          {effectivePolicyCheck.allowed ? (
            <div className="p-5 bg-emerald-50 border border-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3 text-emerald-950 text-xs sm:text-sm">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold">Bạn đủ điều kiện xem đáp án chi tiết!</p>
                  <p className="text-xs text-emerald-800">
                    {effectivePolicyCheck.message ||
                      `Điểm bài thi của bạn đạt yêu cầu điểm sàn (≥ ${(
                        effectivePolicyCheck.minScore ?? 8.0
                      ).toFixed(1)} điểm).`}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void handleRequestAnswerReview()}
                disabled={isRequestingAnswers}
                className="px-5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-extrabold shadow-md shadow-emerald-500/20 flex items-center justify-center gap-2 shrink-0 transition-all"
              >
                {isRequestingAnswers ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
                <span>
                  {isRequestingAnswers ? 'Đang xác thực...' : 'XEM ĐÁP ÁN & LỜI GIẢI'}
                </span>
              </button>
            </div>
          ) : (
            <div className="p-5 bg-amber-50 border border-amber-200 rounded-2xl text-amber-950 text-xs sm:text-sm flex items-start gap-3">
              <Lock className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold">Đáp án &amp; lời giải chi tiết hiện đang được khóa</p>
                <p className="text-xs text-amber-900 leading-relaxed">
                  {effectivePolicyCheck.message ||
                    'Đáp án đúng và lời giải chi tiết hiện được bảo mật theo thiết lập của giáo viên.'}
                </p>
              </div>
            </div>
          )}

          {requestError && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{requestError}</span>
            </div>
          )}
        </div>
      )}

      {/* Review Section */}
      {canRenderAnswers && activeExam?.questions && activeExam.questions.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileText className="w-5 h-5 text-blue-600" />
              Chi tiết câu trả lời &amp; Hướng dẫn giải
            </h2>
            <span className="text-xs text-slate-500">
              Đúng {submission.correctQuestionsCount} / {activeExam.questions.length} câu
            </span>
          </div>

          <div className="space-y-4">
            {activeExam.questions.map((q, idx) => {
              const studentAns = submission.answers[q.id];
              let isQuestionCorrect = false;
              const multiCorrectIds =
                Array.isArray(q.correctOptionIds) && q.correctOptionIds.length > 0
                  ? [...q.correctOptionIds].sort()
                  : q.correctOptionId
                  ? [q.correctOptionId]
                  : [];
              const multiStudentIds =
                Array.isArray(studentAns?.selectedOptionIds) && studentAns.selectedOptionIds.length > 0
                  ? [...studentAns.selectedOptionIds].sort()
                  : studentAns?.selectedOptionId
                  ? [studentAns.selectedOptionId]
                  : [];

              if (q.type === 'part1_single_choice') {
                isQuestionCorrect = studentAns?.selectedOptionId === q.correctOptionId;
              } else if (q.type === 'part1_multiple_choice') {
                isQuestionCorrect =
                  multiCorrectIds.length > 0 &&
                  multiStudentIds.length === multiCorrectIds.length &&
                  multiStudentIds.every((id, i) => id === multiCorrectIds[i]);
              } else if (q.type === 'part2_true_false') {
                const countCorrectStmts = q.statements?.filter(
                  st => studentAns?.selectedStatements?.[st.id] === st.correctAnswer
                ).length || 0;
                isQuestionCorrect = countCorrectStmts === (q.statements?.length || 4);
              } else if (q.type === 'part3_short_answer') {
                const val = (studentAns?.textAnswer || '').trim().toLowerCase();
                isQuestionCorrect = (q.shortAnswerConfig?.acceptableAnswers || []).some(
                  a => a.toLowerCase() === val || a.replace(',', '.') === val.replace(',', '.')
                );
              }

              const groupCluster = reviewGroupMeta.clusterByQuestionIndex.get(idx);
              const isFirstInGroup = Boolean(groupCluster && groupCluster.startIndex === idx);

              return (
                <React.Fragment key={q.id}>
                  {isFirstInGroup && groupCluster && (groupCluster.groupContent || groupCluster.groupTitle) && (
                    <details
                      open
                      className="bg-teal-50/40 border border-teal-200 rounded-2xl overflow-hidden"
                    >
                      <summary className="px-5 py-3 cursor-pointer list-none flex items-center justify-between gap-2 text-xs font-bold text-teal-900 select-none">
                        <span className="inline-flex items-center gap-2">
                          <BookOpen className="w-4 h-4 text-teal-600 shrink-0" />
                          <span>
                            Ngữ liệu dùng chung · Câu {groupCluster.startNumber}–{groupCluster.endNumber}
                          </span>
                        </span>
                        <span className="text-[11px] font-semibold text-teal-700">
                          Nhấn để thu gọn / mở rộng
                        </span>
                      </summary>
                      <div className="px-5 pb-4 pt-2 border-t border-teal-100 bg-white space-y-2 text-sm text-slate-800 leading-relaxed">
                        {groupCluster.groupTitle && (
                          <p className="font-semibold text-slate-900">{groupCluster.groupTitle}</p>
                        )}
                        {groupCluster.groupContent && (
                          <ChemRenderer text={groupCluster.groupContent} />
                        )}
                      </div>
                    </details>
                  )}
                  <div
                    className={`bg-white border rounded-2xl p-5 shadow-xs space-y-3 ${
                      isQuestionCorrect ? 'border-emerald-200' : 'border-rose-200'
                    }`}
                  >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className={`w-6 h-6 rounded-lg text-xs font-bold flex items-center justify-center ${
                        isQuestionCorrect ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
                      }`}>
                        {idx + 1}
                      </span>
                      <span className="font-mono text-xs font-bold text-slate-600">Câu {idx + 1}</span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded uppercase bg-slate-100 text-slate-700">
                        {q.type === 'part1_single_choice'
                          ? 'Phần I'
                          : q.type === 'part1_multiple_choice'
                          ? 'Phần I (Nhiều chọn)'
                          : q.type === 'part2_true_false'
                          ? 'Phần II'
                          : 'Phần III'}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-xs font-bold">
                      {isQuestionCorrect ? (
                        <span className="text-emerald-700 flex items-center gap-1">
                          <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Đúng
                        </span>
                      ) : (
                        <span className="text-rose-700 flex items-center gap-1">
                          <XCircle className="w-4 h-4 text-rose-600" /> Chưa đúng
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Question Content */}
                  <div className="text-sm font-medium text-slate-900 leading-relaxed">
                    <ChemRenderer text={q.content} />
                  </div>

                  {/* Part I Options with Choice Verification */}
                  {(q.type === 'part1_single_choice' || q.type === 'part1_multiple_choice') && q.options && (
                    <div className="space-y-3 pt-1">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                        {q.options.map((opt) => {
                          const isStudentChoice = q.type === 'part1_multiple_choice'
                            ? multiStudentIds.includes(opt.id)
                            : studentAns?.selectedOptionId === opt.id;
                          const isCorrectKey = q.type === 'part1_multiple_choice'
                            ? multiCorrectIds.includes(opt.id)
                            : q.correctOptionId === opt.id;

                          let style = 'bg-slate-50 border-slate-200 text-slate-700';
                          if (isCorrectKey) {
                            style = 'bg-emerald-50 border-emerald-400 font-bold text-emerald-900';
                          } else if (isStudentChoice && !isCorrectKey) {
                            style = 'bg-rose-50 border-rose-300 text-rose-800 line-through';
                          }

                          return (
                            <div key={opt.id} className={`p-2.5 rounded-xl border flex items-start gap-2 ${style}`}>
                              <span className="font-bold">{opt.id}.</span>
                              <div className="flex-1">
                                <ChemRenderer text={opt.text} />
                              </div>
                              {isCorrectKey && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-200 text-emerald-900 font-bold shrink-0">
                                  Đáp án đúng
                                </span>
                              )}
                              {isStudentChoice && !isCorrectKey && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-200 text-rose-900 font-bold shrink-0">
                                  Bạn chọn
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {/* Clean Inline Answer Summary */}
                      <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col gap-1.5 text-sm">
                        <div className="flex flex-wrap items-baseline gap-1.5">
                          <span className="text-slate-600 shrink-0">Đáp án bạn chọn:</span>
                          {formatInlineMcqSummary(
                            multiStudentIds,
                            q.options,
                            isQuestionCorrect
                              ? 'text-emerald-700'
                              : multiStudentIds.length === 0
                              ? 'text-slate-500'
                              : 'text-rose-700'
                          )}
                        </div>
                        <div className="flex flex-wrap items-baseline gap-1.5">
                          <span className="text-slate-600 shrink-0">Đáp án đúng:</span>
                          {multiCorrectIds.length > 0 ? (
                            formatInlineMcqSummary(multiCorrectIds, q.options, 'text-emerald-700')
                          ) : (
                            <span className="font-semibold text-slate-500">—</span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="text-slate-600">Kết quả:</span>
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-bold ${
                              isQuestionCorrect
                                ? 'bg-emerald-100 text-emerald-700'
                                : multiStudentIds.length === 0
                                ? 'bg-slate-200 text-slate-600'
                                : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {isQuestionCorrect
                              ? 'ĐÚNG'
                              : multiStudentIds.length === 0
                              ? 'CHƯA TRẢ LỜI'
                              : 'SAI'}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Part II Statements Review */}
                  {q.type === 'part2_true_false' && q.statements && (
                    <div className="space-y-1.5 pt-1 text-xs">
                      {q.statements.map((stmt) => {
                        const studentVal = studentAns?.selectedStatements?.[stmt.id];
                        const isStmtCorrect = studentVal === stmt.correctAnswer;
                        return (
                          <div
                            key={stmt.id}
                            className={`p-2.5 rounded-xl border flex items-center justify-between gap-3 ${
                              isStmtCorrect ? 'bg-emerald-50/50 border-emerald-200' : 'bg-rose-50/50 border-rose-200'
                            }`}
                          >
                            <div className="flex items-baseline gap-2">
                              <span className="font-bold text-indigo-700">{stmt.id})</span>
                              <span><ChemRenderer text={stmt.statement} inline /></span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="text-[11px] text-slate-500">
                                Bạn chọn: <b>{studentVal !== undefined ? (studentVal ? 'Đúng' : 'Sai') : 'Bỏ trống'}</b>
                              </span>
                              <span className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                                stmt.correctAnswer ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                              }`}>
                                Đáp án: {stmt.correctAnswer ? 'Đúng' : 'Sai'}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Part III Short Answer Review */}
                  {q.type === 'part3_short_answer' && q.shortAnswerConfig && (
                    <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <span className="text-slate-500">Câu trả lời của bạn: </span>
                        <b className="font-mono text-slate-900 text-sm">{studentAns?.textAnswer || '(Chưa nhập)'}</b>
                      </div>
                      <div>
                        <span className="text-slate-500">Đáp án chuẩn: </span>
                        <b className="font-mono text-purple-700 text-sm bg-purple-100 px-2 py-0.5 rounded">
                          {q.shortAnswerConfig.acceptableAnswers.join(' / ')}
                        </b>
                      </div>
                    </div>
                  )}

                  {/* Chemistry Explanation */}
                  {showSolutions && q.explanation && (
                    <div className="mt-3 p-3.5 rounded-xl bg-blue-50/80 border border-blue-100 text-blue-950 text-xs">
                      <p className="font-bold text-blue-900 flex items-center gap-1.5 mb-1">
                        <FlaskConical className="w-4 h-4 text-blue-600" />
                        <span>Lời giải & Phương trình hóa học:</span>
                      </p>
                      <ChemRenderer text={q.explanation} />
                    </div>
                  )}
                  </div>
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}

      {/* Bottom Actions */}
      <div className="flex flex-wrap items-center justify-center gap-3 pt-4">
        {!isTeacherPreview && attemptSummary?.canAttempt && onRetakeExam && (
          <button
            type="button"
            onClick={onRetakeExam}
            className="px-6 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl shadow-md shadow-emerald-500/20 inline-flex items-center gap-2 transition-colors"
          >
            <RotateCcw className="w-4 h-4" />
            <span>
              {attemptSummary.isUnlimited
                ? `Làm lại bài thi (Lượt ${attemptSummary.nextAttemptNumber})`
                : `Làm lại bài thi (còn ${attemptSummary.remainingAttempts} lượt)`}
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={onBackToHome}
          className="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-md shadow-blue-500/20"
        >
          Hoàn tất xem bài thi &amp; Trở về trang chính
        </button>
      </div>

    </div>
  );
};
