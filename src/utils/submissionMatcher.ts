import { ClassEnrollment, Exam, HubTestResult, StudentSubmission } from '../types';
import {
  getUnifiedExamCode,
  normalizeExamCode,
  normalizeExamCodeCompact,
  normalizePublicExamCode,
} from './urlHelper';

/**
 * Chuẩn hóa tiêu đề đề thi (NFC, chữ thường, gộp khoảng trắng) để so khớp đối soát
 * các phiên bản đề trùng tên (VD: "BÀI THẾ ĐIỆN CỰC VÀ NGUỒN ĐIỆN HÓA HỌC").
 */
export function normalizeExamTitleKey(rawTitle?: string | null): string {
  if (!rawTitle) return '';
  return String(rawTitle)
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Chuẩn hóa bỏ dấu tiếng Việt (chỉ dùng cho đối soát mềm / cảnh báo nghi ngờ lệch mã).
 */
export function normalizeExamTitleFolded(rawTitle?: string | null): string {
  return normalizeExamTitleKey(rawTitle)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExamCodeCandidateSet {
  ids: Set<string>;
  exactCodes: Set<string>;
  compactCodes: Set<string>;
  normalizedTitle: string;
  foldedTitle: string;
}

export function buildExamCandidateSet(exam: Exam): ExamCodeCandidateSet {
  const ids = new Set<string>();
  const exactCodes = new Set<string>();
  const compactCodes = new Set<string>();

  const pushId = (v?: string | null) => {
    const clean = String(v || '').trim();
    if (clean) ids.add(clean);
  };

  const pushCode = (v?: string | null) => {
    if (!v) return;
    const raw = String(v).trim();
    if (!raw) return;
    const norm = normalizeExamCode(raw);
    if (norm) exactCodes.add(norm);
    const pub = normalizePublicExamCode(raw);
    if (pub) exactCodes.add(pub);
    const compact = normalizeExamCodeCompact(raw);
    if (compact) compactCodes.add(compact);
  };

  pushId(exam.id);
  pushId(exam.examId);
  pushCode(exam.code);
  pushCode(exam.publicCode);
  pushCode(exam.shortId);
  pushCode(exam.slug);
  pushCode(getUnifiedExamCode(exam));

  return {
    ids,
    exactCodes,
    compactCodes,
    normalizedTitle: normalizeExamTitleKey(exam.title),
    foldedTitle: normalizeExamTitleFolded(exam.title),
  };
}

export type SubmissionMatchReason =
  | 'exam_id'
  | 'exam_code'
  | 'public_code'
  | 'compact_code'
  | 'title_fallback'
  | 'none';

export interface SubmissionMatchInfo {
  matched: boolean;
  reason: SubmissionMatchReason;
  ownerMismatch: boolean;
}

export function evaluateSubmissionMatch(
  submission: StudentSubmission,
  exam: Exam,
  options?: {
    allowTitleFallback?: boolean;
    ignoreOwnerMismatch?: boolean;
    candidates?: ExamCodeCandidateSet;
  }
): SubmissionMatchInfo {
  const candidates = options?.candidates || buildExamCandidateSet(exam);
  const subOwner = String(submission.ownerId || '').trim();
  const examOwner = String(exam.ownerId || '').trim();
  const ownerMismatch = Boolean(subOwner && examOwner && subOwner !== examOwner);

  const subExamId = String(submission.examId || '').trim();
  if (subExamId && candidates.ids.has(subExamId)) {
    return {
      matched: true,
      reason: 'exam_id',
      ownerMismatch,
    };
  }

  const subCodeNorm = normalizeExamCode(submission.examCode || '');
  const subCodeCompact = normalizeExamCodeCompact(submission.examCode || '');
  const subPubNorm = normalizePublicExamCode(submission.publicCode || '');
  const subPubCompact = normalizeExamCodeCompact(submission.publicCode || '');

  const allowCrossOwner = Boolean(options?.ignoreOwnerMismatch);

  if (subCodeNorm && candidates.exactCodes.has(subCodeNorm)) {
    if (!ownerMismatch || allowCrossOwner) {
      return { matched: true, reason: 'exam_code', ownerMismatch };
    }
  }

  if (subPubNorm && candidates.exactCodes.has(subPubNorm)) {
    if (!ownerMismatch || allowCrossOwner) {
      return { matched: true, reason: 'public_code', ownerMismatch };
    }
  }

  if (
    (subCodeCompact && candidates.compactCodes.has(subCodeCompact)) ||
    (subPubCompact && candidates.compactCodes.has(subPubCompact))
  ) {
    if (!ownerMismatch || allowCrossOwner) {
      return { matched: true, reason: 'compact_code', ownerMismatch };
    }
  }

  if (options?.allowTitleFallback && candidates.foldedTitle.length >= 6) {
    const subTitleFolded = normalizeExamTitleFolded(submission.examTitle);
    if (subTitleFolded && subTitleFolded === candidates.foldedTitle) {
      return { matched: true, reason: 'title_fallback', ownerMismatch };
    }
  }

  return { matched: false, reason: 'none', ownerMismatch };
}

/**
 * Hàm dùng chung duy nhất giữa TeacherDashboard, ExamFolderExplorer và ExamResults
 * để đảm bảo số lượng bài nộp hiển thị đồng nhất 100% trên toàn ứng dụng.
 */
export function doesSubmissionMatchExam(
  submission: StudentSubmission,
  exam: Exam,
  options?: { ignoreOwnerMismatch?: boolean }
): boolean {
  return evaluateSubmissionMatch(submission, exam, {
    allowTitleFallback: false,
    ignoreOwnerMismatch: options?.ignoreOwnerMismatch ?? false,
  }).matched;
}

export interface OrphanedSubmissionItem {
  submission: StudentSubmission;
  mismatchReason: string;
}

export interface HubOnlyRecordItem {
  enrollmentId: string;
  studentName: string;
  studentEmail: string;
  studentCode?: string;
  classCode: string;
  className: string;
  testResult: HubTestResult;
}

export interface ExamSubmissionReconciliation {
  matchedSubmissions: StudentSubmission[];
  orphanedSubmissions: OrphanedSubmissionItem[];
  hubOnlyRecords: HubOnlyRecordItem[];
  statusCounts: {
    completed: number;
    timedOut: number;
    inProgress: number;
    serverGraded: number;
    localOnly: number;
  };
  ownerMismatchMatchedCount: number;
}

function deduplicateSubmissions(list: StudentSubmission[]): StudentSubmission[] {
  const seen = new Map<string, StudentSubmission>();
  for (const sub of list) {
    const key = sub.id || sub.attemptId || `${sub.studentId}_${sub.examId}_${sub.submittedAt}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, sub);
    } else {
      // Ưu tiên bản ghi đã chấm trên server hoặc mới hơn
      const preferNew =
        (sub.gradedByServer && !existing.gradedByServer) ||
        Date.parse(sub.submittedAt || '') > Date.parse(existing.submittedAt || '');
      if (preferNew) seen.set(key, sub);
    }
  }
  return Array.from(seen.values()).sort(
    (a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || '')
  );
}

function doesHubTestResultMatchExam(
  tr: HubTestResult,
  candidates: ExamCodeCandidateSet
): boolean {
  if (tr.examId && candidates.ids.has(String(tr.examId).trim())) return true;
  const codeNorm = normalizeExamCode(tr.examCode || '');
  const codeCompact = normalizeExamCodeCompact(tr.examCode || '');
  if (codeNorm && candidates.exactCodes.has(codeNorm)) return true;
  if (codeCompact && candidates.compactCodes.has(codeCompact)) return true;
  if (candidates.foldedTitle.length >= 6) {
    const trFolded = normalizeExamTitleFolded(tr.examTitle);
    if (trFolded && trFolded === candidates.foldedTitle) return true;
  }
  return false;
}

/**
 * Đối soát toàn diện dữ liệu bài nộp cho 1 đề thi:
 * 1. Bài nộp khớp trực tiếp (`examId` / `examCode` / `publicCode` / mã chuẩn hóa rút gọn).
 * 2. Bài nộp nghi ngờ lệch phiên bản / lệch `ownerId` / lệch mã đề nhưng trùng tiêu đề (VD: tạo lại đề cùng tên).
 * 3. Bản ghi học sinh đã làm bài trên Hub (`hub_learning_profiles.testResults`) nhưng thiếu bản ghi tương ứng ở `submissions`.
 */
export function reconcileExamSubmissions(
  exam: Exam | undefined,
  allSubmissions: StudentSubmission[],
  enrollments: ClassEnrollment[] = [],
  options?: { includeCrossOwnerForAdmin?: boolean }
): ExamSubmissionReconciliation {
  if (!exam) {
    return {
      matchedSubmissions: [],
      orphanedSubmissions: [],
      hubOnlyRecords: [],
      statusCounts: {
        completed: 0,
        timedOut: 0,
        inProgress: 0,
        serverGraded: 0,
        localOnly: 0,
      },
      ownerMismatchMatchedCount: 0,
    };
  }

  const candidates = buildExamCandidateSet(exam);
  const directMatches: StudentSubmission[] = [];
  const orphaned: OrphanedSubmissionItem[] = [];
  let ownerMismatchMatchedCount = 0;

  for (const sub of allSubmissions) {
    const direct = evaluateSubmissionMatch(sub, exam, {
      allowTitleFallback: false,
      ignoreOwnerMismatch: Boolean(options?.includeCrossOwnerForAdmin),
      candidates,
    });

    if (direct.matched) {
      directMatches.push(sub);
      if (direct.ownerMismatch) ownerMismatchMatchedCount += 1;
      continue;
    }

    // Kiểm tra bài nộp lệch ownerId hoặc lệch examId/examCode nhưng cùng tiêu đề đề thi
    const loose = evaluateSubmissionMatch(sub, exam, {
      allowTitleFallback: true,
      ignoreOwnerMismatch: true,
      candidates,
    });

    if (loose.matched) {
      const reasons: string[] = [];
      if (loose.ownerMismatch) {
        reasons.push(`Lệch chủ sở hữu (ownerId: ${sub.ownerId || 'trống'})`);
      }
      if (loose.reason === 'title_fallback') {
        reasons.push(
          `Trùng tiêu đề đề thi nhưng lệch mã/ID (examId=${sub.examId || '—'}, code=${sub.examCode || '—'})`
        );
      } else {
        reasons.push(`Khớp mã ${sub.examCode || sub.publicCode || '—'} nhưng bị chặn bởi ownerId`);
      }
      orphaned.push({
        submission: sub,
        mismatchReason: reasons.join(' • '),
      });
    }
  }

  const matchedSubmissions = deduplicateSubmissions(directMatches);

  const statusCounts = {
    completed: 0,
    timedOut: 0,
    inProgress: 0,
    serverGraded: 0,
    localOnly: 0,
  };

  const matchedSubmissionIds = new Set<string>();
  const matchedStudentKeys = new Set<string>();

  for (const sub of matchedSubmissions) {
    if (sub.id) matchedSubmissionIds.add(sub.id);
    if (sub.attemptId) matchedSubmissionIds.add(sub.attemptId);
    if (sub.studentId) matchedStudentKeys.add(sub.studentId.trim().toLowerCase());
    if (sub.studentName) matchedStudentKeys.add(normalizeExamTitleFolded(sub.studentName));

    if (sub.status === 'timed_out') statusCounts.timedOut += 1;
    else if (sub.status === 'in_progress') statusCounts.inProgress += 1;
    else statusCounts.completed += 1;

    if (sub.gradedByServer) statusCounts.serverGraded += 1;
    else statusCounts.localOnly += 1;
  }

  // Đối soát ngược từ danh sách học sinh lớp Hub (hub_learning_profiles.testResults)
  const hubOnlyRecords: HubOnlyRecordItem[] = [];
  const seenHubKeys = new Set<string>();

  for (const en of enrollments) {
    const results = en.testResults || [];
    for (const tr of results) {
      if (!doesHubTestResultMatchExam(tr, candidates)) continue;
      if (tr.submissionId && matchedSubmissionIds.has(tr.submissionId)) continue;

      const uidKey = (tr.studentUid || en.studentUid || en.studentId || '').trim().toLowerCase();
      const nameKey = normalizeExamTitleFolded(en.studentName);
      const alreadyInMatched =
        (uidKey && matchedStudentKeys.has(uidKey)) ||
        (nameKey && matchedStudentKeys.has(nameKey));

      if (alreadyInMatched) continue;

      const dedupeKey = `${en.id}_${tr.submissionId || tr.id || tr.submittedAt}`;
      if (seenHubKeys.has(dedupeKey)) continue;
      seenHubKeys.add(dedupeKey);

      hubOnlyRecords.push({
        enrollmentId: en.id,
        studentName: en.studentName,
        studentEmail: en.studentEmail || tr.studentEmail || '',
        studentCode: en.studentCode || tr.studentCode,
        classCode: en.classCode,
        className: en.className,
        testResult: tr,
      });
    }
  }

  return {
    matchedSubmissions,
    orphanedSubmissions: orphaned,
    hubOnlyRecords,
    statusCounts,
    ownerMismatchMatchedCount,
  };
}
