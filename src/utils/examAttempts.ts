import { Exam, StudentSubmission } from '../types';
import { doesSubmissionMatchExam } from './submissionMatcher';

/**
 * Chuẩn hóa cấu hình số lượt làm bài của đề thi:
 * - 0: Không giới hạn số lần làm bài
 * - 1..1000: Số lần làm bài tối đa
 * - undefined / null / NaN / âm: Mặc định 1 lần (tương thích ngược với toàn bộ đề cũ)
 */
export function normalizeMaxAttempts(value?: number | null): number {
  if (value === 0) return 0;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(1000, Math.max(1, Math.floor(value)));
  }
  return 1;
}

export function isUnlimitedAttempts(maxAttempts?: number | null): boolean {
  return normalizeMaxAttempts(maxAttempts) === 0;
}

export function formatMaxAttemptsLabel(maxAttempts?: number | null): string {
  const normalized = normalizeMaxAttempts(maxAttempts);
  return normalized === 0 ? 'Không giới hạn' : `${normalized} lần`;
}

export interface StudentExamAttemptSummary {
  maxAttempts: number; // 0 = không giới hạn, >= 1 = số lần tối đa
  isUnlimited: boolean;
  usedAttempts: number;
  remainingAttempts: number | null; // null khi không giới hạn
  canAttempt: boolean;
  nextAttemptNumber: number;
  latestSubmission: StudentSubmission | null;
}

/**
 * Tính toán tổng hợp số lượt làm bài hợp lệ (completed / timed_out) của học sinh cho 1 đề thi.
 * Luôn khử trùng lặp theo submission.id / attemptId để không đếm thừa lượt gửi lại.
 */
export function getStudentExamAttemptSummary(
  exam: Pick<Exam, 'id' | 'examId' | 'code' | 'publicCode' | 'shortId' | 'slug' | 'title' | 'ownerId' | 'maxAttempts'> | null | undefined,
  submissions: StudentSubmission[],
  studentUid?: string | null
): StudentExamAttemptSummary {
  const maxAttempts = normalizeMaxAttempts(exam?.maxAttempts);
  const isUnlimited = maxAttempts === 0;

  if (!exam) {
    return {
      maxAttempts,
      isUnlimited,
      usedAttempts: 0,
      remainingAttempts: isUnlimited ? null : maxAttempts,
      canAttempt: true,
      nextAttemptNumber: 1,
      latestSubmission: null,
    };
  }

  const normalizedUid = (studentUid || '').trim();
  const deduped = new Map<string, StudentSubmission>();

  for (const sub of submissions) {
    if (!sub) continue;
    if (sub.status === 'in_progress') continue;
    if (normalizedUid && sub.studentId && sub.studentId !== normalizedUid) continue;
    if (!doesSubmissionMatchExam(sub, exam as Exam, { ignoreOwnerMismatch: true })) continue;

    const dedupeKey = sub.attemptId || sub.id || `${sub.studentId}_${sub.examCode}_${sub.submittedAt}`;
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, sub);
    }
  }

  const validSubs = Array.from(deduped.values()).sort(
    (a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || '')
  );

  const usedAttempts = validSubs.length;
  const remainingAttempts = isUnlimited ? null : Math.max(0, maxAttempts - usedAttempts);
  const canAttempt = isUnlimited || usedAttempts < maxAttempts;

  return {
    maxAttempts,
    isUnlimited,
    usedAttempts,
    remainingAttempts,
    canAttempt,
    nextAttemptNumber: usedAttempts + 1,
    latestSubmission: validSubs[0] || null,
  };
}
