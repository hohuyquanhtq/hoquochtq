import { useCallback, useState } from 'react';
import {
  collection,
  doc,
  getDocs,
  query,
  updateDoc,
  where,
} from 'firebase/firestore';
import { Exam, Question, StudentSubmission } from '../types';
import {
  auth,
  db,
  firebaseInitError,
  handleFirestoreError,
  OperationType,
  saveSubmissionSnapshotToFirestore,
  stripUndefinedDeep,
  syncExamToFirestore,
} from '../services/firebase';
import {
  buildSubmissionSnapshotFromExam,
  evaluateExamAttemptDetails,
} from '../utils/gradingEngine';
import { normalizeExamCode } from '../utils/urlHelper';

export interface SaveQuickEditAnswersParams {
  exam: Exam;
  updatedQuestions: Question[];
  existingSubmissions: StudentSubmission[];
  regradeExistingSubmissions: boolean;
  ownerId?: string;
}

export interface SaveQuickEditAnswersResult {
  ok: boolean;
  updatedExam?: Exam;
  regradedSubmissions?: StudentSubmission[];
  regradedCount: number;
  changedScoreCount: number;
  cloudSynced: boolean;
  errorMessage?: string;
}

function doesSubmissionBelongToExam(sub: StudentSubmission, exam: Exam): boolean {
  if (sub.examId && exam.id && sub.examId === exam.id) return true;
  const subCode = normalizeExamCode(sub.examCode || '');
  const examCode = normalizeExamCode(exam.code || '');
  return Boolean(subCode && examCode && subCode === examCode);
}

/**
 * Re-grades all submissions of an exam against updated answer keys in `updatedExam`.
 * Updates both Firestore `submissions/{id}` score fields and `submissionSnapshots/{id}`
 * so scoreboards and TeacherSubmissionReviewPage stay 100% synchronized.
 */
export async function regradeExamSubmissionsInFirestore(
  updatedExam: Exam,
  localExamSubmissions: StudentSubmission[],
  ownerId: string
): Promise<{
  regradedSubmissions: StudentSubmission[];
  regradedCount: number;
  changedScoreCount: number;
}> {
  const mergedMap = new Map<string, StudentSubmission>();
  for (const sub of localExamSubmissions) {
    if (doesSubmissionBelongToExam(sub, updatedExam)) {
      mergedMap.set(sub.id, sub);
    }
  }

  // Also load latest submissions directly from Firestore so no recent student attempt is missed
  const cloudDocIds = new Set<string>();
  if (!firebaseInitError && ownerId) {
    try {
      const q = query(collection(db, 'submissions'), where('ownerId', '==', ownerId));
      const snap = await getDocs(q);
      snap.docs.forEach((docSnap) => {
        const subData = docSnap.data() as StudentSubmission;
        if (doesSubmissionBelongToExam(subData, updatedExam)) {
          const id = subData.id || docSnap.id;
          cloudDocIds.add(id);
          mergedMap.set(id, { ...subData, id });
        }
      });
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.LIST, 'submissions');
      } catch {
        console.warn('[QuickEditAnswer] Could not list cloud submissions for re-grading:', error);
      }
    }
  }

  const targetSubmissions = Array.from(mergedMap.values());
  const regradedSubmissions: StudentSubmission[] = [];
  let changedScoreCount = 0;

  for (const sub of targetSubmissions) {
    const summary = evaluateExamAttemptDetails(updatedExam, sub.answers || {});
    const oldTotal = Number(sub.totalScore ?? 0);
    if (Math.abs(summary.totalScore - oldTotal) > 1e-4) {
      changedScoreCount++;
    }

    const updatedSub: StudentSubmission = {
      ...sub,
      ownerId: sub.ownerId || ownerId || updatedExam.ownerId,
      part1Score: summary.part1Score,
      part2Score: summary.part2Score,
      part3Score: summary.part3Score,
      totalScore: summary.totalScore,
      totalQuestions: summary.totalQuestions,
      correctQuestionsCount: summary.correctCount,
      wrongQuestionsCount: summary.wrongCount,
      unansweredQuestionsCount: summary.unansweredCount,
      examVersionUpdatedAt: updatedExam.updatedAt,
      hasSubmissionSnapshot: true,
    };

    regradedSubmissions.push(updatedSub);

    if (!firebaseInitError && ownerId) {
      const safeSubId = updatedSub.id.replace(/[^a-zA-Z0-9_-]/g, '_');

      if (cloudDocIds.has(updatedSub.id) || cloudDocIds.has(safeSubId)) {
        try {
          await updateDoc(
            doc(db, 'submissions', safeSubId),
            stripUndefinedDeep({
              part1Score: updatedSub.part1Score,
              part2Score: updatedSub.part2Score,
              part3Score: updatedSub.part3Score,
              totalScore: updatedSub.totalScore,
              totalQuestions: updatedSub.totalQuestions,
              correctQuestionsCount: updatedSub.correctQuestionsCount,
              wrongQuestionsCount: updatedSub.wrongQuestionsCount,
              unansweredQuestionsCount: updatedSub.unansweredQuestionsCount,
              examVersionUpdatedAt: updatedExam.updatedAt,
              hasSubmissionSnapshot: true,
              status: updatedSub.status || 'completed',
            })
          );
        } catch (error) {
          console.warn(`[QuickEditAnswer] Failed updating submission ${safeSubId}:`, error);
        }
      }

      // Refresh immutable snapshot record so TeacherSubmissionReviewPage reflects new answer keys & scores
      const refreshedSnapshot = buildSubmissionSnapshotFromExam(updatedExam, updatedSub, {
        isLegacyReconstructed: false,
      });
      refreshedSnapshot.capturedAt = new Date().toISOString();
      await saveSubmissionSnapshotToFirestore(refreshedSnapshot).catch((err) => {
        console.warn(`[QuickEditAnswer] Failed refreshing snapshot ${safeSubId}:`, err);
      });
    }
  }

  return {
    regradedSubmissions,
    regradedCount: regradedSubmissions.length,
    changedScoreCount,
  };
}

export function useQuickEditExamAnswers() {
  const [isSaving, setIsSaving] = useState(false);
  const [savingStage, setSavingStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const saveQuickEditAnswers = useCallback(
    async ({
      exam,
      updatedQuestions,
      existingSubmissions,
      regradeExistingSubmissions,
      ownerId,
    }: SaveQuickEditAnswersParams): Promise<SaveQuickEditAnswersResult> => {
      setIsSaving(true);
      setError(null);
      setSavingStage('Đang cập nhật đáp án đề thi lên Firestore...');

      const resolvedOwnerId = ownerId || exam.ownerId || auth?.currentUser?.uid || '';
      const nowIso = new Date().toISOString();

      const updatedExam: Exam = {
        ...exam,
        questions: updatedQuestions,
        totalQuestions: updatedQuestions.length,
        updatedAt: nowIso,
      };

      try {
        let cloudSynced = false;
        if (!firebaseInitError && resolvedOwnerId) {
          const syncRes = await syncExamToFirestore(updatedExam, resolvedOwnerId);
          cloudSynced = syncRes.synced;
        }

        let regradedSubmissions: StudentSubmission[] | undefined;
        let regradedCount = 0;
        let changedScoreCount = 0;

        if (regradeExistingSubmissions) {
          setSavingStage('Đang chấm lại toàn bộ bài làm của học sinh theo đáp án mới...');
          const regradeRes = await regradeExamSubmissionsInFirestore(
            updatedExam,
            existingSubmissions,
            resolvedOwnerId
          );
          regradedSubmissions = regradeRes.regradedSubmissions;
          regradedCount = regradeRes.regradedCount;
          changedScoreCount = regradeRes.changedScoreCount;
        }

        return {
          ok: true,
          updatedExam,
          regradedSubmissions,
          regradedCount,
          changedScoreCount,
          cloudSynced,
        };
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Không thể lưu thay đổi đáp án lên Firestore. Vui lòng thử lại.';
        setError(message);
        return {
          ok: false,
          regradedCount: 0,
          changedScoreCount: 0,
          cloudSynced: false,
          errorMessage: message,
        };
      } finally {
        setIsSaving(false);
        setSavingStage(null);
      }
    },
    []
  );

  return {
    isSaving,
    savingStage,
    error,
    clearError: () => setError(null),
    saveQuickEditAnswers,
  };
}
