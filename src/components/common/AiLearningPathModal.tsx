import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  X,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  BookOpen,
  Gamepad2,
  Award,
  Target,
  Mail,
  ShieldCheck,
  Clock,
} from 'lucide-react';
import { AiLearningPathRecord, HubAccountSyncStatus, HubTestResult } from '../../types';
import { generateStudentAiLearningPath } from '../../services/geminiService';
import { saveAiLearningPathToHubProfile } from '../../services/hubService';
import { useModalBack } from '../../hooks/useNavigationHistory';

export interface AiLearningPathTarget {
  studentName: string;
  studentEmail: string;
  studentCode?: string;
  classId?: string;
  classCode?: string;
  className?: string;
  hubProfileDocId?: string;
  syncStatus: HubAccountSyncStatus;
  hqtestCount: number;
  hqtestAvgScore: number | null;
  playgroundCount: number;
  playgroundScore: number;
  totalXp: number;
  badgeCount: number;
  wrongTopics: string[];
  testResults: HubTestResult[];
  existingPath?: AiLearningPathRecord;
}

interface AiLearningPathModalProps {
  isOpen: boolean;
  target: AiLearningPathTarget | null;
  onClose: () => void;
  onPathSaved?: (profileDocId: string, path: AiLearningPathRecord) => void;
}

export const AiLearningPathModal: React.FC<AiLearningPathModalProps> = ({
  isOpen,
  target,
  onClose,
  onPathSaved,
}) => {
  const [pathData, setPathData] = useState<AiLearningPathRecord | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && target) {
      setPathData(target.existingPath || null);
      setErrorMsg(null);
    }
  }, [isOpen, target]);

  useModalBack({
    isOpen: isOpen && Boolean(target),
    modalId: 'ai-learning-path',
    onClose,
  });

  if (!isOpen || !target) return null;

  const handleGenerate = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await generateStudentAiLearningPath({
        studentEmail: target.studentEmail,
        studentCode: target.studentCode,
        studentName: target.studentName,
        classId: target.classId,
        classCode: target.classCode,
        className: target.className,
        testResults: target.testResults,
        playgroundCount: target.playgroundCount,
        playgroundScore: target.playgroundScore,
        xp: target.totalXp,
        wrongTopics: target.wrongTopics,
      });

      if (!res.ok || !res.learningPath) {
        setErrorMsg(res.error || 'Không thể tạo lộ trình AI cá nhân. Vui lòng thử lại.');
        return;
      }

      setPathData(res.learningPath);
      if (target.hubProfileDocId) {
        void saveAiLearningPathToHubProfile(target.hubProfileDocId, res.learningPath).then(
          (saved) => {
            if (saved && onPathSaved) {
              onPathSaved(target.hubProfileDocId!, res.learningPath!);
            }
          }
        );
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 text-[11px] font-bold">
                <Sparkles className="w-3.5 h-3.5" />
                Hồ sơ học tập &amp; Lộ trình AI cá nhân
              </span>
              {target.syncStatus === 'synced' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-200 text-[10px] font-bold">
                  <ShieldCheck className="w-3 h-3" />
                  Đã đồng bộ tài khoản
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-200 text-[10px] font-bold">
                  <Clock className="w-3 h-3" />
                  Chờ đăng ký (pending_registration)
                </span>
              )}
            </div>
            <h3 className="text-lg font-extrabold mt-1.5 truncate">{target.studentName}</h3>
            <div className="flex items-center gap-3 text-xs text-slate-300 mt-0.5 flex-wrap">
              <span className="inline-flex items-center gap-1 font-mono">
                <Mail className="w-3.5 h-3.5 text-amber-400" />
                {target.studentEmail || 'Chưa gắn email'}
              </span>
              {target.studentCode && (
                <span className="font-mono text-emerald-300">Mã HS: {target.studentCode}</span>
              )}
              {target.className && <span>Lớp: {target.className}</span>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-300 hover:bg-white/10 hover:text-white transition-colors"
            title="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1">
          {/* 3-Platform Synchronized Metrics Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-sky-50 border border-sky-200">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-sky-700">
                <BookOpen className="w-3.5 h-3.5" />
                <span>HQTest</span>
              </div>
              <p className="text-lg font-extrabold text-slate-900 mt-1">{target.hqtestCount} bài</p>
              <p className="text-[10px] text-slate-500">
                {target.hqtestAvgScore !== null
                  ? `Điểm TB: ${target.hqtestAvgScore.toFixed(2)}/10`
                  : 'Chưa có điểm'}
              </p>
            </div>

            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-emerald-700">
                <Gamepad2 className="w-3.5 h-3.5" />
                <span>Sân chơi Hóa học</span>
              </div>
              <p className="text-lg font-extrabold text-slate-900 mt-1">
                {target.playgroundCount} lượt
              </p>
              <p className="text-[10px] text-slate-500">
                Điểm tích lũy: {target.playgroundScore.toFixed(1)}
              </p>
            </div>

            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-amber-700">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Tổng XP Hub</span>
              </div>
              <p className="text-lg font-extrabold text-slate-900 mt-1">{target.totalXp} XP</p>
              <p className="text-[10px] text-slate-500">{target.badgeCount} huy hiệu</p>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-700">
                <Target className="w-3.5 h-3.5" />
                <span>Chế độ lộ trình</span>
              </div>
              <p className="text-xs font-extrabold text-slate-900 mt-1.5">
                {target.hqtestCount === 0 && target.playgroundCount === 0
                  ? 'Hóa học Nền tảng'
                  : 'Cá nhân hóa 3 nền tảng'}
              </p>
              <p className="text-[10px] text-slate-500">Đồng bộ qua Email chuẩn hóa</p>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
            <div className="text-xs text-slate-600">
              {target.hqtestCount === 0 && target.playgroundCount === 0 ? (
                <span>
                  Học sinh chưa có bài làm nào — hệ thống vẫn tạo <strong>lộ trình Hóa học nền tảng</strong> theo khối lớp (không báo lỗi 404).
                </span>
              ) : (
                <span>
                  Tổng hợp tự động dữ liệu từ <strong>HQTest</strong> ({target.hqtestCount} bài) &amp;{' '}
                  <strong>Sân chơi Hóa học</strong> ({target.playgroundCount} lượt) theo email.
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={isLoading || !target.studentEmail}
              onClick={() => void handleGenerate()}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 shrink-0 shadow-xs transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>
                {isLoading
                  ? 'Đang phân tích & tạo lộ trình...'
                  : pathData
                  ? 'Cập nhật lộ trình AI cá nhân'
                  : 'Tạo lộ trình AI cá nhân'}
              </span>
            </button>
          </div>

          {/* Generated Learning Path Content */}
          {!pathData ? (
            <div className="p-8 rounded-2xl border border-dashed border-slate-300 bg-slate-50/70 text-center space-y-2">
              <Sparkles className="w-8 h-8 text-emerald-600 mx-auto" />
              <p className="text-sm font-bold text-slate-800">
                Chưa có lộ trình AI cá nhân được lưu cho học sinh này
              </p>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Nhấn nút <strong>&ldquo;Tạo lộ trình AI cá nhân&rdquo;</strong> để AI phân tích kết quả HQTest, câu sai và số lượt Sân chơi Hóa học (hoặc gợi ý lộ trình nền tảng nếu học sinh mới tham gia).
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-emerald-900 uppercase tracking-wider">
                    {pathData.mode === 'foundational'
                      ? `Lộ trình nền tảng Hóa học lớp ${pathData.grade} (GDPT 2018)`
                      : `Lộ trình cá nhân hóa Hóa học lớp ${pathData.grade}`}
                  </span>
                  <span className="text-[10px] font-semibold text-emerald-700">
                    Cập nhật: {new Date(pathData.generatedAt).toLocaleString('vi-VN')}
                  </span>
                </div>
                <p className="text-xs text-slate-700 leading-relaxed">{pathData.summary}</p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-1.5">
                  <h4 className="text-xs font-bold text-emerald-800 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Điểm mạnh ghi nhận
                  </h4>
                  <ul className="space-y-1 text-xs text-slate-600 list-disc pl-4">
                    {pathData.strengths.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>

                <div className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-1.5">
                  <h4 className="text-xs font-bold text-amber-800 flex items-center gap-1.5">
                    <Target className="w-3.5 h-3.5" />
                    Trọng tâm cần cải thiện
                  </h4>
                  <ul className="space-y-1 text-xs text-slate-600 list-disc pl-4">
                    {pathData.gapsToImprove.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>

              {/* Weekly Steps */}
              <div className="space-y-2.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Kế hoạch hành động theo từng tuần ({pathData.steps.length} chặng)
                </h4>
                <div className="space-y-2.5">
                  {pathData.steps.map((step, idx) => (
                    <div
                      key={idx}
                      className="p-4 rounded-xl bg-white border border-slate-200 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="px-2 py-0.5 rounded-md bg-slate-900 text-amber-300 font-bold text-[11px]">
                          {step.week}
                        </span>
                        <span className="text-xs font-extrabold text-slate-900 flex-1">
                          {step.title}
                        </span>
                      </div>
                      {step.focusTopics.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {step.focusTopics.map((topic, tIdx) => (
                            <span
                              key={tIdx}
                              className="px-2 py-0.5 rounded-md bg-sky-50 border border-sky-200 text-sky-800 text-[11px] font-semibold"
                            >
                              {topic}
                            </span>
                          ))}
                        </div>
                      )}
                      <ul className="space-y-1 text-xs text-slate-600 list-disc pl-4">
                        {step.activities.map((act, aIdx) => (
                          <li key={aIdx}>{act}</li>
                        ))}
                      </ul>
                      <p className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-1.5 rounded-lg">
                        Mục tiêu đầu ra: {step.targetOutcome}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              {pathData.recommendedPlaygroundMissions.length > 0 && (
                <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2">
                  <h4 className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                    <Award className="w-3.5 h-3.5" />
                    Nhiệm vụ gợi ý trên Sân chơi Hóa học (chemistryhtq)
                  </h4>
                  <div className="flex flex-wrap gap-2">
                    {pathData.recommendedPlaygroundMissions.map((m, idx) => (
                      <span
                        key={idx}
                        className="px-2.5 py-1 rounded-lg bg-white border border-amber-200 text-xs font-semibold text-amber-900"
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
