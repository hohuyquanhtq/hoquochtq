import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  db,
  EXTERNAL_HUB_SYNC_ENABLED,
  getActiveHubDb,
  hubInitError,
  stripUndefinedDeep,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  AiLearningPathRecord,
  Classroom,
  ClassEnrollment,
  HubAccountSyncStatus,
  HubBadge,
  HubLearningProfile,
  HubTestResult,
  StudentSubmission,
} from '../types';
import { normalizeExamCode } from '../utils/urlHelper';
import type { ParsedRosterRow } from './classRosterExcelService';

export const HUB_CLASSES_COLLECTION = 'hub_classes';
export const HUB_LEARNING_PROFILES_COLLECTION = 'hub_learning_profiles';
export const HUB_STUDENTS_COLLECTION = 'hub_students';

export const HUB_STATUS_ACTIVATED = 'Đã kích hoạt';
export const HUB_STATUS_PENDING = 'Chờ học sinh đăng ký';

export interface HubStudentLinkMatch {
  matched: boolean;
  classCode?: string;
  className?: string;
  studentCode?: string;
  stt?: number;
  hubDocId?: string;
  sourceCollection?: 'hub_students' | 'hub_learning_profiles' | 'hub_classes';
  activatedHubDocs: number;
  previouslyPending: boolean;
}

export interface AdminHubStudentDirectoryEntry {
  email: string;
  classCode: string;
  className?: string;
  studentCode?: string;
  stt?: number;
  studentName?: string;
  hubStatusLabel: string;
  isActivated: boolean;
  uid?: string;
  sourceCollection: 'hub_students' | 'hub_learning_profiles' | 'hub_classes';
  docId: string;
}

export interface HubSyncOutcome {
  synced: boolean;
  profileDocId?: string;
  classCode?: string;
  stt?: number;
  xpEarned: number;
  error?: string;
}

export interface ExcelClassImportSummary {
  totalProcessed: number;
  syncedCount: number;
  pendingCount: number;
  mergedCount: number;
  profiles: HubLearningProfile[];
  errors: { rowNumber: number; email?: string; message: string }[];
}

export interface StudentEcosystemMetrics {
  normalizedEmail: string;
  syncStatus: HubAccountSyncStatus;
  hqtestCount: number;
  hqtestAvgScore: number | null;
  playgroundCount: number;
  playgroundScore: number;
  totalXp: number;
  badgeCount: number;
  wrongTopics: string[];
  combinedTestResults: HubTestResult[];
  matchedSubmissions: StudentSubmission[];
}

export function normalizeHubEmail(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase();
}

function normalizeHubClassCode(raw?: string | null): string {
  const cleaned = normalizeExamCode(raw || '');
  if (cleaned) return cleaned;
  return (raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
}

function parseSttNumber(raw: unknown, fallbackDocId?: string): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (fallbackDocId) {
    const tailMatch = fallbackDocId.match(/_(\d+)$/);
    if (tailMatch) {
      const parsed = Number.parseInt(tailMatch[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

function toIsoStringSafe(raw: unknown, fallbackIso: string): string {
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (
    raw &&
    typeof raw === 'object' &&
    'toDate' in raw &&
    typeof (raw as { toDate?: unknown }).toDate === 'function'
  ) {
    try {
      return (raw as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return fallbackIso;
    }
  }
  return fallbackIso;
}

export function buildHubProfileDocId(classCode: string, stt: number | string): string {
  const normCode = normalizeHubClassCode(classCode);
  const sttNum = parseSttNumber(stt);
  if (!normCode || sttNum <= 0) {
    throw new Error('Mã lớp hoặc số thứ tự (STT) không hợp lệ để định danh hồ sơ Hub.');
  }
  return `${normCode}_${sttNum}`;
}

export function sortHubProfilesByStt<T extends { stt?: number; studentName?: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const sttA = typeof a.stt === 'number' && a.stt > 0 ? a.stt : Number.MAX_SAFE_INTEGER;
    const sttB = typeof b.stt === 'number' && b.stt > 0 ? b.stt : Number.MAX_SAFE_INTEGER;
    if (sttA !== sttB) return sttA - sttB;
    return (a.studentName || '').localeCompare(b.studentName || '', 'vi');
  });
}

function dedupeHubTestResults(lists: Array<HubTestResult[] | undefined>): HubTestResult[] {
  const map = new Map<string, HubTestResult>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const key = item.submissionId || item.id || `${item.source}_${item.examCode}_${item.submittedAt}`;
      if (!map.has(key)) {
        map.set(key, item);
      }
    }
  }
  return Array.from(map.values())
    .sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime())
    .slice(0, 500);
}

function dedupeHubBadges(lists: Array<HubBadge[] | undefined>): HubBadge[] {
  const map = new Map<string, HubBadge>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const b of list) {
      if (!b || !b.id) continue;
      if (!map.has(b.id)) map.set(b.id, b);
    }
  }
  return Array.from(map.values()).slice(0, 100);
}

function dedupeStrings(lists: Array<string[] | undefined>, max = 100): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (typeof s === 'string' && s.trim()) set.add(s.trim().slice(0, 140));
    }
  }
  return Array.from(set).slice(0, max);
}

function mapDocToHubClassroom(
  docId: string,
  raw: Record<string, unknown>,
  fallbackOwnerId: string
): Classroom {
  const nowIso = new Date().toISOString();
  const classCode = normalizeHubClassCode(String(raw.classCode || raw.code || docId));
  const assignedRaw = Array.isArray(raw.assignedExamCodes)
    ? raw.assignedExamCodes
    : Array.isArray(raw.examCodes)
    ? raw.examCodes
    : [];
  const assignedExamCodes = Array.from(
    new Set(assignedRaw.map((c) => normalizeExamCode(String(c || ''))).filter(Boolean))
  ).slice(0, 100);

  return {
    id: String(raw.id || docId),
    ownerId: String(raw.ownerId || raw.teacherId || fallbackOwnerId),
    teacherName: String(raw.teacherName || raw.ownerName || 'Giáo viên'),
    school: typeof raw.school === 'string' && raw.school.trim() ? raw.school.trim() : undefined,
    className: String(raw.className || raw.name || raw.title || classCode),
    classCode,
    description:
      typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : undefined,
    assignedExamCodes,
    isActive: raw.isActive !== false && raw.status !== 'archived' && raw.status !== 'locked',
    source: 'hub',
    createdAt: toIsoStringSafe(raw.createdAt || raw.serverCreatedAt, nowIso),
    updatedAt: toIsoStringSafe(raw.updatedAt || raw.serverUpdatedAt, nowIso),
  };
}

function mapDocToHubLearningProfile(docId: string, raw: Record<string, unknown>): HubLearningProfile {
  const nowIso = new Date().toISOString();
  const inferredClassFromId = docId.includes('_') ? docId.slice(0, docId.lastIndexOf('_')) : '';
  const classCode = normalizeHubClassCode(
    String(raw.classCode || raw.class_code || inferredClassFromId)
  );
  const stt = parseSttNumber(raw.stt ?? raw.order ?? raw.studentOrder, docId);
  const studentUid =
    typeof raw.studentUid === 'string' && raw.studentUid.trim()
      ? raw.studentUid.trim()
      : typeof raw.uid === 'string' && raw.uid.trim()
      ? raw.uid.trim()
      : typeof raw.studentId === 'string' &&
        raw.studentId.trim() &&
        raw.studentId.trim() !== docId
      ? raw.studentId.trim()
      : undefined;

  const studentEmail = normalizeHubEmail(
    typeof raw.studentEmail === 'string'
      ? raw.studentEmail
      : typeof raw.email === 'string'
      ? raw.email
      : ''
  );

  const studentCode =
    typeof raw.studentCode === 'string' && raw.studentCode.trim()
      ? raw.studentCode.trim().toUpperCase()
      : classCode && stt > 0
      ? `${classCode}_${String(stt).padStart(2, '0')}`
      : undefined;

  const rawTestResults = Array.isArray(raw.testResults) ? raw.testResults : [];
  const testResults: HubTestResult[] = rawTestResults
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item, idx) => ({
      id: String(item.id || item.submissionId || `tr_${idx}`),
      submissionId: typeof item.submissionId === 'string' ? item.submissionId : undefined,
      examId: typeof item.examId === 'string' ? item.examId : undefined,
      examCode: String(item.examCode || ''),
      examTitle: String(item.examTitle || item.title || 'Bài kiểm tra'),
      score: typeof item.score === 'number' ? item.score : Number(item.totalScore || 0),
      maxScore: typeof item.maxScore === 'number' ? item.maxScore : 10,
      xpEarned: typeof item.xpEarned === 'number' ? item.xpEarned : 0,
      durationSeconds: typeof item.durationSeconds === 'number' ? item.durationSeconds : undefined,
      source: item.source === 'playground' ? 'playground' : 'exam_bank',
      studentEmail: normalizeHubEmail(
        typeof item.studentEmail === 'string' ? item.studentEmail : studentEmail
      ) || undefined,
      studentUid: typeof item.studentUid === 'string' ? item.studentUid : studentUid,
      studentCode: typeof item.studentCode === 'string' ? item.studentCode : studentCode,
      wrongCount: typeof item.wrongCount === 'number' ? item.wrongCount : undefined,
      wrongTopics: Array.isArray(item.wrongTopics)
        ? item.wrongTopics.filter((x): x is string => typeof x === 'string')
        : undefined,
      badgeId: typeof item.badgeId === 'string' ? item.badgeId : undefined,
      badgeName: typeof item.badgeName === 'string' ? item.badgeName : undefined,
      submittedAt: toIsoStringSafe(item.submittedAt || item.createdAt, nowIso),
    }));

  const rawBadges = Array.isArray(raw.badges) ? raw.badges : [];
  const badges: HubBadge[] = rawBadges
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item, idx) => ({
      id: String(item.id || `badge_${idx}`),
      name: String(item.name || item.title || 'Huy hiệu'),
      icon: typeof item.icon === 'string' ? item.icon : undefined,
      xpReward: typeof item.xpReward === 'number' ? item.xpReward : undefined,
      earnedAt: toIsoStringSafe(item.earnedAt || item.createdAt, nowIso),
      source: item.source === 'exam_bank' ? 'exam_bank' : 'playground',
    }));

  const playgroundTests = testResults.filter((tr) => tr.source === 'playground');
  const storedPlaygroundCount =
    typeof raw.playgroundCount === 'number' && Number.isFinite(raw.playgroundCount)
      ? Math.max(0, Math.floor(raw.playgroundCount))
      : 0;
  const playgroundCount = Math.max(storedPlaygroundCount, playgroundTests.length);

  const playgroundScoreFromTests = playgroundTests.reduce(
    (sum, item) => sum + (typeof item.score === 'number' ? item.score : 0),
    0
  );
  const storedPlaygroundScore =
    typeof raw.playgroundScore === 'number' && Number.isFinite(raw.playgroundScore)
      ? Math.max(0, raw.playgroundScore)
      : 0;
  const playgroundScore = Number(Math.max(storedPlaygroundScore, playgroundScoreFromTests).toFixed(2));

  const rawStatusStr = typeof raw.status === 'string' ? raw.status.trim() : '';
  const rawHubLabel = typeof raw.hubStatusLabel === 'string' ? raw.hubStatusLabel.trim() : '';
  const isActivatedStatus =
    raw.syncStatus === 'synced' ||
    rawStatusStr === 'synced' ||
    rawStatusStr === HUB_STATUS_ACTIVATED ||
    rawHubLabel === HUB_STATUS_ACTIVATED ||
    raw.activationStatus === 'activated' ||
    raw.isActivated === true;

  const explicitStatus: HubAccountSyncStatus | undefined = isActivatedStatus
    ? 'synced'
    : raw.syncStatus === 'pending_registration' ||
      rawStatusStr === 'pending_registration' ||
      rawStatusStr === HUB_STATUS_PENDING ||
      rawHubLabel === HUB_STATUS_PENDING
    ? 'pending_registration'
    : undefined;
  const syncStatus: HubAccountSyncStatus = studentUid
    ? 'synced'
    : explicitStatus || 'pending_registration';

  const resolvedName = String(
    raw.studentName || raw.fullName || raw.name || `Học sinh #${stt || docId}`
  );

  const wrongTopics = Array.isArray(raw.wrongTopics)
    ? raw.wrongTopics.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const aiLearningPath =
    raw.aiLearningPath && typeof raw.aiLearningPath === 'object'
      ? (raw.aiLearningPath as AiLearningPathRecord)
      : undefined;

  const mergedFromIds = Array.isArray(raw.mergedFromIds)
    ? raw.mergedFromIds.filter((x): x is string => typeof x === 'string')
    : undefined;

  return {
    id: docId,
    classId: typeof raw.classId === 'string' ? raw.classId : undefined,
    classCode,
    className:
      typeof raw.className === 'string' && raw.className.trim() ? raw.className.trim() : classCode,
    stt,
    studentCode,
    studentUid,
    uid: typeof raw.uid === 'string' && raw.uid.trim() ? raw.uid.trim() : studentUid,
    hqtestUid: typeof raw.hqtestUid === 'string' && raw.hqtestUid.trim() ? raw.hqtestUid.trim() : undefined,
    studentId: studentUid || docId,
    studentName: resolvedName,
    fullName: resolvedName,
    studentEmail,
    status: syncStatus,
    syncStatus,
    hubStatusLabel:
      rawHubLabel || (syncStatus === 'synced' ? HUB_STATUS_ACTIVATED : HUB_STATUS_PENDING),
    activatedAt:
      typeof raw.activatedAt === 'string' && raw.activatedAt.trim()
        ? raw.activatedAt.trim()
        : undefined,
    ownerId: typeof raw.ownerId === 'string' ? raw.ownerId : undefined,
    teacherId: typeof raw.teacherId === 'string' ? raw.teacherId : undefined,
    xp: typeof raw.xp === 'number' && Number.isFinite(raw.xp) ? raw.xp : Number(raw.xp || 0) || 0,
    playgroundCount,
    playgroundScore,
    wrongTopics,
    badges,
    testResults,
    aiLearningPath,
    mergedFromIds,
    joinedAt: toIsoStringSafe(raw.joinedAt || raw.createdAt || raw.serverCreatedAt, nowIso),
    updatedAt: toIsoStringSafe(raw.updatedAt || raw.serverUpdatedAt, nowIso),
  };
}

export function mapHubProfileToEnrollment(
  profile: HubLearningProfile,
  classMeta?: Classroom
): ClassEnrollment {
  const resolvedClassId = classMeta?.id || profile.classId || profile.classCode;
  const resolvedClassName = classMeta?.className || profile.className || profile.classCode;
  const resolvedTeacherId = classMeta?.ownerId || profile.ownerId || profile.teacherId || '';
  const resolvedTeacherName = classMeta?.teacherName || 'Giáo viên';
  const canonicalDocId =
    profile.classCode && profile.stt > 0
      ? buildHubProfileDocId(profile.classCode, profile.stt)
      : profile.id;

  const syncStatus: HubAccountSyncStatus = profile.studentUid
    ? 'synced'
    : profile.syncStatus ||
      (profile.status === 'synced' || profile.status === HUB_STATUS_ACTIVATED
        ? 'synced'
        : 'pending_registration');

  return {
    id: canonicalDocId,
    classId: resolvedClassId,
    classCode: profile.classCode,
    className: resolvedClassName,
    teacherId: resolvedTeacherId,
    teacherName: resolvedTeacherName,
    studentId: profile.studentUid || profile.studentId || canonicalDocId,
    studentUid: profile.studentUid,
    studentCode:
      profile.studentCode ||
      (profile.classCode && profile.stt > 0
        ? `${profile.classCode}_${String(profile.stt).padStart(2, '0')}`
        : undefined),
    studentName: profile.studentName,
    studentEmail: normalizeHubEmail(profile.studentEmail),
    studentClassName: resolvedClassName,
    syncStatus,
    stt: profile.stt,
    xp: profile.xp,
    playgroundCount: profile.playgroundCount ?? 0,
    playgroundScore: profile.playgroundScore ?? 0,
    wrongTopics: profile.wrongTopics || [],
    badges: profile.badges || [],
    testResults: profile.testResults || [],
    aiLearningPath: profile.aiLearningPath,
    hubProfileDocId: canonicalDocId,
    source: 'hub',
    joinedAt: profile.joinedAt || new Date().toISOString(),
  };
}

/**
 * Computes unified 3-platform learning metrics for a student, prioritizing normalized email
 * matching (`studentEmail == email`) with cross-matching on `studentUid` and `studentCode`.
 */
export function computeStudentEcosystemMetrics(
  enrollment: Pick<
    ClassEnrollment,
    | 'studentEmail'
    | 'studentUid'
    | 'studentId'
    | 'studentCode'
    | 'studentName'
    | 'syncStatus'
    | 'xp'
    | 'playgroundCount'
    | 'playgroundScore'
    | 'wrongTopics'
    | 'badges'
    | 'testResults'
  >,
  submissions: StudentSubmission[] = []
): StudentEcosystemMetrics {
  const normalizedEmail = normalizeHubEmail(enrollment.studentEmail);
  const syncStatus: HubAccountSyncStatus = enrollment.studentUid
    ? 'synced'
    : enrollment.syncStatus || 'pending_registration';

  const matchedSubmissions = submissions.filter((sub) => {
    const subEmail = normalizeHubEmail(
      (sub as StudentSubmission & { studentEmail?: string }).studentEmail
    );
    if (normalizedEmail && subEmail && subEmail === normalizedEmail) return true;
    if (enrollment.studentUid && sub.studentId === enrollment.studentUid) return true;
    if (enrollment.studentId && sub.studentId === enrollment.studentId) return true;
    if (
      enrollment.studentCode &&
      sub.studentClass &&
      sub.studentClass.toUpperCase().includes(enrollment.studentCode.toUpperCase())
    ) {
      return true;
    }
    return false;
  });

  const submissionAsHubTests: HubTestResult[] = matchedSubmissions.map((sub) => ({
    id: sub.id,
    submissionId: sub.id,
    examId: sub.examId,
    examCode: sub.examCode,
    examTitle: sub.examTitle,
    score: Number((sub.totalScore ?? 0).toFixed(2)),
    maxScore: sub.maxPossibleScore || 10,
    xpEarned: calculateExamXpReward(sub.totalScore ?? 0, sub.maxPossibleScore || 10),
    durationSeconds: sub.durationSeconds,
    source: 'exam_bank',
    studentEmail: normalizedEmail || undefined,
    studentUid: enrollment.studentUid,
    studentCode: enrollment.studentCode,
    wrongCount: sub.wrongQuestionsCount,
    submittedAt: sub.submittedAt,
  }));

  const combinedTestResults = dedupeHubTestResults([enrollment.testResults, submissionAsHubTests]);
  const hqtestResults = combinedTestResults.filter((tr) => tr.source !== 'playground');
  const playgroundResults = combinedTestResults.filter((tr) => tr.source === 'playground');

  const hqtestCount = hqtestResults.length;
  const hqtestAvgScore =
    hqtestCount > 0
      ? Number(
          (
            hqtestResults.reduce((sum, item) => sum + (item.score || 0), 0) / hqtestCount
          ).toFixed(2)
        )
      : null;

  const playgroundCount = Math.max(enrollment.playgroundCount ?? 0, playgroundResults.length);
  const playgroundScoreFromTests = playgroundResults.reduce((sum, item) => sum + (item.score || 0), 0);
  const playgroundScore = Number(
    Math.max(enrollment.playgroundScore ?? 0, playgroundScoreFromTests).toFixed(2)
  );

  const wrongTopics = dedupeStrings([
    enrollment.wrongTopics,
    ...combinedTestResults.map((tr) => tr.wrongTopics),
    hqtestResults
      .filter((tr) => typeof tr.score === 'number' && tr.score < 7 && tr.examTitle)
      .map((tr) => `${tr.examTitle} (${tr.score.toFixed(1)}đ)`),
  ]);

  return {
    normalizedEmail,
    syncStatus,
    hqtestCount,
    hqtestAvgScore,
    playgroundCount,
    playgroundScore,
    totalXp: enrollment.xp ?? 0,
    badgeCount: Array.isArray(enrollment.badges) ? enrollment.badges.length : 0,
    wrongTopics,
    combinedTestResults,
    matchedSubmissions,
  };
}

function logHubFirestoreWarning(err: unknown, op: OperationType, path: string): void {
  try {
    handleFirestoreError(err, op, `dbHub/${path}`);
  } catch (structuredErr) {
    console.warn(`[HQTest dbHub] ${op.toUpperCase()} ${path}:`, structuredErr);
  }
}

// ============================================================================
// 1. TEACHER: READ SHARED CLASSES (hub_classes) & STUDENT PROFILES (hub_learning_profiles)
// ============================================================================

export async function fetchHubClassesByOwner(
  ownerId: string,
  teacherEmail?: string
): Promise<Classroom[]> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError || !ownerId) return [];

  const classMap = new Map<string, Classroom>();
  const classesCol = collection(getActiveHubDb(), HUB_CLASSES_COLLECTION);

  try {
    const snap = await getDocs(query(classesCol, where('ownerId', '==', ownerId)));
    snap.docs.forEach((d) => {
      const mapped = mapDocToHubClassroom(d.id, d.data() as Record<string, unknown>, ownerId);
      classMap.set(mapped.classCode || d.id, mapped);
    });
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.LIST, HUB_CLASSES_COLLECTION);
  }

  if (classMap.size === 0) {
    try {
      const altSnap = await getDocs(query(classesCol, where('teacherId', '==', ownerId)));
      altSnap.docs.forEach((d) => {
        const mapped = mapDocToHubClassroom(d.id, d.data() as Record<string, unknown>, ownerId);
        classMap.set(mapped.classCode || d.id, mapped);
      });
    } catch {
      // ignore optional fallback query errors
    }
  }

  if (classMap.size === 0 && teacherEmail && teacherEmail.trim()) {
    try {
      const emailSnap = await getDocs(
        query(classesCol, where('ownerEmail', '==', normalizeHubEmail(teacherEmail)))
      );
      emailSnap.docs.forEach((d) => {
        const mapped = mapDocToHubClassroom(d.id, d.data() as Record<string, unknown>, ownerId);
        classMap.set(mapped.classCode || d.id, mapped);
      });
    } catch {
      // ignore optional fallback query errors
    }
  }

  return Array.from(classMap.values()).sort(
    (a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime()
  );
}

export async function fetchHubLearningProfilesByClassCodes(
  classCodes: string[],
  ownerId?: string
): Promise<HubLearningProfile[]> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError) return [];

  const normalizedCodes = Array.from(
    new Set(classCodes.map((c) => normalizeHubClassCode(c)).filter(Boolean))
  );
  const codeSet = new Set(normalizedCodes);
  const profilesCol = collection(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION);
  const profileMap = new Map<string, HubLearningProfile>();

  if (ownerId) {
    try {
      const snap = await getDocs(query(profilesCol, where('ownerId', '==', ownerId)));
      snap.docs.forEach((d) => {
        const mapped = mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>);
        if (codeSet.size === 0 || codeSet.has(normalizeHubClassCode(mapped.classCode))) {
          profileMap.set(d.id, mapped);
        }
      });
    } catch (err) {
      logHubFirestoreWarning(err, OperationType.LIST, HUB_LEARNING_PROFILES_COLLECTION);
    }
  }

  if (!ownerId || (normalizedCodes.length > 0 && profileMap.size === 0)) {
    const chunks: string[][] = [];
    for (let i = 0; i < normalizedCodes.length; i += 10) {
      chunks.push(normalizedCodes.slice(i, i + 10));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const snap = await getDocs(
            chunk.length === 1
              ? query(profilesCol, where('classCode', '==', chunk[0]))
              : query(profilesCol, where('classCode', 'in', chunk))
          );
          snap.docs.forEach((d) => {
            const mapped = mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>);
            profileMap.set(d.id, mapped);
          });
        } catch {
          // Ignore secondary fallback permission errors
        }
      })
    );
  }

  return sortHubProfilesByStt(Array.from(profileMap.values()));
}

export async function syncClassroomToHub(
  cls: Classroom,
  ownerId: string,
  ownerEmail?: string
): Promise<boolean> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError || !ownerId) return false;
  const normalizedCode = normalizeHubClassCode(cls.classCode);
  if (!normalizedCode) return false;

  const nowIso = new Date().toISOString();
  const docId = cls.source === 'hub' && cls.id ? cls.id : normalizedCode;
  const ref = doc(getActiveHubDb(), HUB_CLASSES_COLLECTION, docId);
  try {
    await setDoc(
      ref,
      stripUndefinedDeep({
        id: docId,
        ownerId,
        teacherId: ownerId,
        ...(ownerEmail ? { ownerEmail: normalizeHubEmail(ownerEmail) } : {}),
        teacherName: (cls.teacherName || 'Giáo viên').slice(0, 150),
        ...(cls.school ? { school: cls.school.slice(0, 200) } : {}),
        className: cls.className.trim().slice(0, 120),
        classCode: normalizedCode,
        ...(cls.description ? { description: cls.description.slice(0, 500) } : {}),
        assignedExamCodes: Array.from(
          new Set((cls.assignedExamCodes || []).map((c) => normalizeExamCode(c)).filter(Boolean))
        ).slice(0, 100),
        isActive: cls.isActive !== false,
        createdAt: cls.createdAt || nowIso,
        updatedAt: nowIso,
        serverUpdatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
    return true;
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.WRITE, `${HUB_CLASSES_COLLECTION}/${docId}`);
    return false;
  }
}

export async function deleteClassroomFromHub(cls: Classroom): Promise<boolean> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError) return false;
  const normalizedCode = normalizeHubClassCode(cls.classCode);
  const candidateIds = Array.from(new Set([cls.id, normalizedCode].filter(Boolean)));
  let deleted = false;
  for (const id of candidateIds) {
    try {
      await deleteDoc(doc(getActiveHubDb(), HUB_CLASSES_COLLECTION, id));
      deleted = true;
    } catch (err) {
      logHubFirestoreWarning(err, OperationType.DELETE, `${HUB_CLASSES_COLLECTION}/${id}`);
    }
  }
  return deleted;
}

/**
 * Discovers any existing registered `uid` and existing `hub_learning_profiles` records
 * matching a normalized email across the ecosystem.
 * NEVER creates an Auth account and NEVER modifies/overwrites any password.
 */
async function lookupExistingAccountByNormalizedEmail(
  normalizedEmail: string,
  ownerId?: string
): Promise<{
  canonicalUid?: string;
  matchingProfiles: HubLearningProfile[];
}> {
  if (!normalizedEmail) return { matchingProfiles: [] };

  const activeHubDb = getActiveHubDb();
  const matchingProfilesMap = new Map<string, HubLearningProfile>();
  let canonicalUid: string | undefined;

  // 1. Check hub_learning_profiles owned by this teacher (or globally when permitted)
  const hubCol = collection(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION);
  try {
    const emailQuery = ownerId
      ? query(hubCol, where('ownerId', '==', ownerId), where('studentEmail', '==', normalizedEmail))
      : query(hubCol, where('studentEmail', '==', normalizedEmail));
    const snap = await getDocs(emailQuery);
    snap.docs.forEach((d) => {
      const mapped = mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>);
      matchingProfilesMap.set(d.id, mapped);
      if (!canonicalUid && mapped.studentUid) {
        canonicalUid = mapped.studentUid;
      }
    });
  } catch {
    // Fallback: list owner's profiles and filter in memory if composite index is absent
    if (ownerId) {
      try {
        const ownerSnap = await getDocs(query(hubCol, where('ownerId', '==', ownerId)));
        ownerSnap.docs.forEach((d) => {
          const mapped = mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>);
          if (normalizeHubEmail(mapped.studentEmail) === normalizedEmail) {
            matchingProfilesMap.set(d.id, mapped);
            if (!canonicalUid && mapped.studentUid) {
              canonicalUid = mapped.studentUid;
            }
          }
        });
      } catch {
        // ignore
      }
    }
  }

  // 2. Check classEnrollments owned by this teacher to discover already-registered student UIDs
  if (!canonicalUid && ownerId) {
    try {
      const enSnap = await getDocs(
        query(collection(db, 'classEnrollments'), where('teacherId', '==', ownerId))
      );
      enSnap.docs.forEach((d) => {
        const data = d.data() as Record<string, unknown>;
        if (normalizeHubEmail(String(data.studentEmail || '')) === normalizedEmail) {
          const candidate = String(data.studentId || '');
          if (candidate && candidate.length >= 10 && !canonicalUid) {
            canonicalUid = candidate;
          }
        }
      });
    } catch {
      // ignore
    }
  }

  // 3. Best-effort check on `users` collection by normalized email (succeeds for Super Admin / shared Hub rules)
  if (!canonicalUid) {
    try {
      const userSnap = await getDocs(
        query(collection(db, 'users'), where('email', '==', normalizedEmail))
      );
      const firstUser = userSnap.docs[0];
      if (firstUser) {
        const raw = firstUser.data() as Record<string, unknown>;
        canonicalUid = String(raw.uid || firstUser.id);
      }
    } catch {
      // Non-admin teachers cannot list `users`; safely skipped without error
    }
  }

  return {
    canonicalUid,
    matchingProfiles: Array.from(matchingProfilesMap.values()),
  };
}

export async function saveHubStudentProfile(params: {
  classCode: string;
  classId?: string;
  className?: string;
  stt: number;
  studentCode?: string;
  studentName: string;
  studentEmail?: string;
  studentUid?: string;
  ownerId: string;
}): Promise<HubLearningProfile> {
  const normalizedCode = normalizeHubClassCode(params.classCode);
  const stt = parseSttNumber(params.stt);
  const docId = buildHubProfileDocId(normalizedCode, stt);
  const nowIso = new Date().toISOString();
  const activeHubDb = getActiveHubDb();
  const ref = doc(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION, docId);
  const normalizedEmail = normalizeHubEmail(params.studentEmail);
  const resolvedStudentCode =
    params.studentCode?.trim().toUpperCase() || `${normalizedCode}_${String(stt).padStart(2, '0')}`;

  try {
    const existingSnap = await getDoc(ref).catch(() => null);
    const existingData = existingSnap?.exists()
      ? mapDocToHubLearningProfile(docId, existingSnap.data() as Record<string, unknown>)
      : null;

    // Single Account Sync by normalized email (NEVER generates or overwrites passwords)
    const lookup = normalizedEmail
      ? await lookupExistingAccountByNormalizedEmail(normalizedEmail, params.ownerId)
      : { canonicalUid: undefined, matchingProfiles: [] as HubLearningProfile[] };

    const sameClassDuplicates = lookup.matchingProfiles.filter(
      (p) => normalizeHubClassCode(p.classCode) === normalizedCode && p.id !== docId
    );
    const resolvedUid =
      params.studentUid?.trim() ||
      lookup.canonicalUid ||
      existingData?.studentUid ||
      sameClassDuplicates.find((p) => p.studentUid)?.studentUid;

    const syncStatus: HubAccountSyncStatus = resolvedUid ? 'synced' : 'pending_registration';

    const allToMerge = [
      ...(existingData ? [existingData] : []),
      ...sameClassDuplicates,
    ];
    const mergedTestResults = dedupeHubTestResults(allToMerge.map((p) => p.testResults));
    const mergedBadges = dedupeHubBadges(allToMerge.map((p) => p.badges));
    const mergedWrongTopics = dedupeStrings(allToMerge.map((p) => p.wrongTopics));
    const mergedXp = allToMerge.reduce((max, p) => Math.max(max, p.xp || 0), 0);
    const mergedPlaygroundCount = Math.max(
      allToMerge.reduce((max, p) => Math.max(max, p.playgroundCount || 0), 0),
      mergedTestResults.filter((tr) => tr.source === 'playground').length
    );
    const mergedPlaygroundScore = Number(
      Math.max(
        allToMerge.reduce((max, p) => Math.max(max, p.playgroundScore || 0), 0),
        mergedTestResults
          .filter((tr) => tr.source === 'playground')
          .reduce((sum, tr) => sum + (tr.score || 0), 0)
      ).toFixed(2)
    );
    const mergedFromIds = dedupeStrings(
      [existingData?.mergedFromIds, sameClassDuplicates.map((p) => p.id)],
      50
    );

    const cleanName = params.studentName.trim().slice(0, 150);
    const payload = stripUndefinedDeep({
      id: docId,
      classId: params.classId || normalizedCode,
      classCode: normalizedCode,
      className: (params.className || normalizedCode).slice(0, 120),
      stt,
      studentCode: resolvedStudentCode.slice(0, 64),
      studentName: cleanName,
      fullName: cleanName,
      ...(normalizedEmail ? { studentEmail: normalizedEmail.slice(0, 200) } : {}),
      ...(resolvedUid
        ? {
            studentUid: resolvedUid.slice(0, 128),
            studentId: resolvedUid.slice(0, 128),
          }
        : {}),
      status: syncStatus,
      syncStatus,
      ownerId: params.ownerId,
      teacherId: params.ownerId,
      xp: mergedXp,
      playgroundCount: mergedPlaygroundCount,
      playgroundScore: mergedPlaygroundScore,
      wrongTopics: mergedWrongTopics,
      badges: mergedBadges,
      testResults: mergedTestResults,
      ...(mergedFromIds.length > 0 ? { mergedFromIds } : {}),
      joinedAt: existingData?.joinedAt || nowIso,
      updatedAt: nowIso,
      serverUpdatedAt: serverTimestamp(),
      ...(existingSnap?.exists() && existingSnap.data()?.serverCreatedAt
        ? {}
        : { serverCreatedAt: serverTimestamp() }),
    });

    await setDoc(ref, payload, { merge: true });

    // Clean up duplicate records in the same class sharing the same normalized email
    for (const dup of sameClassDuplicates) {
      await deleteDoc(doc(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION, dup.id)).catch(() => {});
    }

    return mapDocToHubLearningProfile(docId, payload as unknown as Record<string, unknown>);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${HUB_LEARNING_PROFILES_COLLECTION}/${docId}`);
  }
}

/**
 * Standardized Excel Class Roster Import -> Single Account Sync by normalized email.
 * - NEVER creates random passwords or calls createUserWithEmailAndPassword.
 * - Case 1 (Email exists on any platform): Links to existing UID, updates class metadata,
 *   merges any duplicates into 1 canonical record, marks status = 'synced' ("Đã đồng bộ tài khoản").
 * - Case 2 (Email not registered yet): Saves pending profile with status = 'pending_registration'
 *   so the student automatically claims it upon registering with that email on any platform.
 */
export async function importClassRosterFromExcelToHub(params: {
  classroom: Classroom;
  rows: ParsedRosterRow[];
  ownerId: string;
}): Promise<ExcelClassImportSummary> {
  const { classroom, rows, ownerId } = params;
  const normalizedClassCode = normalizeHubClassCode(classroom.classCode);
  const savedProfiles: HubLearningProfile[] = [];
  const errors: ExcelClassImportSummary['errors'] = [];
  let syncedCount = 0;
  let pendingCount = 0;
  let mergedCount = 0;

  // Preload teacher's existing profiles & enrollments once for fast in-memory email reconciliation
  const existingOwnerProfiles = await fetchHubLearningProfilesByClassCodes([], ownerId).catch(
    () => [] as HubLearningProfile[]
  );
  const emailToUidCache = new Map<string, string>();
  existingOwnerProfiles.forEach((p) => {
    const email = normalizeHubEmail(p.studentEmail);
    if (email && p.studentUid && !emailToUidCache.has(email)) {
      emailToUidCache.set(email, p.studentUid);
    }
  });

  // Also check teacher's local classEnrollments for already-registered student UIDs
  try {
    const enSnap = await getDocs(
      query(collection(db, 'classEnrollments'), where('teacherId', '==', ownerId))
    );
    enSnap.docs.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      const email = normalizeHubEmail(String(data.studentEmail || ''));
      const uid = String(data.studentId || '');
      if (email && uid && uid.length >= 10 && !emailToUidCache.has(email)) {
        emailToUidCache.set(email, uid);
      }
    });
  } catch {
    // ignore
  }

  // Best-effort preload from `users` for Super Admin / shared Hub permissions
  try {
    const usersSnap = await getDocs(collection(db, 'users'));
    usersSnap.docs.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      const email = normalizeHubEmail(String(data.email || ''));
      const uid = String(data.uid || d.id);
      if (email && uid && !emailToUidCache.has(email)) {
        emailToUidCache.set(email, uid);
      }
    });
  } catch {
    // Non-admin teachers do not list `users`; safely ignored
  }

  for (const row of rows) {
    const normalizedEmail = normalizeHubEmail(row.email);
    try {
      const knownUid = emailToUidCache.get(normalizedEmail);
      const duplicateInClassBefore = existingOwnerProfiles.filter(
        (p) =>
          normalizeHubClassCode(p.classCode) === normalizedClassCode &&
          normalizeHubEmail(p.studentEmail) === normalizedEmail &&
          p.id !== buildHubProfileDocId(normalizedClassCode, row.stt)
      );

      const saved = await saveHubStudentProfile({
        classCode: normalizedClassCode,
        classId: classroom.id,
        className: classroom.className,
        stt: row.stt,
        studentCode: row.studentCode,
        studentName: row.fullName,
        studentEmail: normalizedEmail,
        studentUid: knownUid,
        ownerId,
      });

      savedProfiles.push(saved);
      if (saved.syncStatus === 'synced' || saved.studentUid) {
        syncedCount += 1;
      } else {
        pendingCount += 1;
      }
      if (duplicateInClassBefore.length > 0 || (saved.mergedFromIds && saved.mergedFromIds.length > 0)) {
        mergedCount += 1;
      }
    } catch (err) {
      errors.push({
        rowNumber: row.rowNumber,
        email: normalizedEmail,
        message: err instanceof Error ? err.message : 'Lỗi ghi hồ sơ lên dbHub.',
      });
    }
  }

  return {
    totalProcessed: rows.length,
    syncedCount,
    pendingCount,
    mergedCount,
    profiles: sortHubProfilesByStt(savedProfiles),
    errors,
  };
}

export async function deleteHubStudentProfile(docId: string): Promise<boolean> {
  if (hubInitError || !docId) return false;
  try {
    await deleteDoc(doc(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION, docId));
    return true;
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.DELETE, `${HUB_LEARNING_PROFILES_COLLECTION}/${docId}`);
    return false;
  }
}

// ============================================================================
// 2. STUDENT: AUTO-CLAIM PENDING PROFILES & LOOKUP BY NORMALIZED EMAIL + UID
// ============================================================================

export async function fetchStudentHubProfilesByUid(
  studentUid: string,
  studentEmail?: string
): Promise<HubLearningProfile[]> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError || (!studentUid && !studentEmail)) return [];

  const profilesCol = collection(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION);
  const found = new Map<string, HubLearningProfile>();
  const normalizedEmail = normalizeHubEmail(studentEmail);

  // Query BOTH by normalized studentEmail (priority) AND by studentUid so cross-platform profiles always merge
  const queries: Promise<void>[] = [];

  if (normalizedEmail) {
    queries.push(
      getDocs(query(profilesCol, where('studentEmail', '==', normalizedEmail)))
        .then((snap) => {
          snap.docs.forEach((d) => {
            found.set(d.id, mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>));
          });
        })
        .catch(() => {})
    );
    queries.push(
      getDocs(query(profilesCol, where('email', '==', normalizedEmail)))
        .then((snap) => {
          snap.docs.forEach((d) => {
            if (!found.has(d.id)) {
              found.set(d.id, mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>));
            }
          });
        })
        .catch(() => {})
    );
  }

  if (studentUid) {
    queries.push(
      getDocs(query(profilesCol, where('studentUid', '==', studentUid)))
        .then((snap) => {
          snap.docs.forEach((d) => {
            found.set(d.id, mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>));
          });
        })
        .catch((err) => {
          logHubFirestoreWarning(err, OperationType.LIST, HUB_LEARNING_PROFILES_COLLECTION);
        })
    );

    queries.push(
      getDocs(query(profilesCol, where('studentId', '==', studentUid)))
        .then((snap) => {
          snap.docs.forEach((d) => {
            if (!found.has(d.id)) {
              found.set(d.id, mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>));
            }
          });
        })
        .catch(() => {})
    );
  }

  await Promise.all(queries);

  return sortHubProfilesByStt(Array.from(found.values()));
}

/**
 * Automatic Single-Account Reconciliation invoked when a user signs in or registers on any platform.
 * - Claims any `pending_registration` profiles whose `studentEmail == normalizedEmail` by binding `uid`.
 * - Never creates duplicate profiles and never modifies Firebase Auth passwords.
 */
export async function reconcileHubProfilesByEmailOnAuth(params: {
  uid: string;
  email: string;
  displayName?: string;
}): Promise<{ claimedCount: number; mergedCount: number; profiles: HubLearningProfile[] }> {
  const normalizedEmail = normalizeHubEmail(params.email);
  if (hubInitError || !params.uid || !normalizedEmail) {
    return { claimedCount: 0, mergedCount: 0, profiles: [] };
  }

  const activeHubDb = getActiveHubDb();
  const allMatching = await fetchStudentHubProfilesByUid(params.uid, normalizedEmail).catch(
    () => [] as HubLearningProfile[]
  );
  if (allMatching.length === 0) {
    return { claimedCount: 0, mergedCount: 0, profiles: [] };
  }

  // Group by classCode to consolidate any duplicate records sharing the same email in one class
  const byClass = new Map<string, HubLearningProfile[]>();
  allMatching.forEach((p) => {
    const key = normalizeHubClassCode(p.classCode) || p.id;
    const list = byClass.get(key) || [];
    list.push(p);
    byClass.set(key, list);
  });

  let claimedCount = 0;
  let mergedCount = 0;
  const reconciled: HubLearningProfile[] = [];
  const nowIso = new Date().toISOString();

  for (const group of byClass.values()) {
    // Pick canonical profile: prefer one already linked to this uid, else lowest STT
    const sorted = sortHubProfilesByStt(group);
    const primary = sorted.find((p) => p.studentUid === params.uid) || sorted[0];
    const others = sorted.filter((p) => p.id !== primary.id);

    const needsClaim =
      !primary.studentUid ||
      primary.studentUid !== params.uid ||
      primary.uid !== params.uid ||
      primary.hqtestUid !== params.uid ||
      primary.syncStatus !== 'synced' ||
      primary.hubStatusLabel !== HUB_STATUS_ACTIVATED ||
      normalizeHubEmail(primary.studentEmail) !== normalizedEmail;
    const needsMerge = others.length > 0;

    if (needsClaim || needsMerge) {
      const mergedTestResults = dedupeHubTestResults([primary.testResults, ...others.map((o) => o.testResults)]);
      const mergedBadges = dedupeHubBadges([primary.badges, ...others.map((o) => o.badges)]);
      const mergedWrongTopics = dedupeStrings([primary.wrongTopics, ...others.map((o) => o.wrongTopics)]);
      const mergedXp = Math.max(primary.xp || 0, ...others.map((o) => o.xp || 0));
      const mergedPlaygroundCount = Math.max(
        primary.playgroundCount || 0,
        ...others.map((o) => o.playgroundCount || 0),
        mergedTestResults.filter((tr) => tr.source === 'playground').length
      );
      const mergedPlaygroundScore = Number(
        Math.max(
          primary.playgroundScore || 0,
          ...others.map((o) => o.playgroundScore || 0),
          mergedTestResults
            .filter((tr) => tr.source === 'playground')
            .reduce((sum, tr) => sum + (tr.score || 0), 0)
        ).toFixed(2)
      );
      const mergedFromIds = dedupeStrings(
        [primary.mergedFromIds, others.map((o) => o.id)],
        50
      );

      const ref = doc(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION, primary.id);
      const resolvedActivatedAt = primary.activatedAt || nowIso;
      try {
        await updateDoc(
          ref,
          stripUndefinedDeep({
            uid: params.uid,
            studentUid: params.uid,
            hqtestUid: params.uid,
            studentId: params.uid,
            studentEmail: normalizedEmail,
            status: 'synced' as HubAccountSyncStatus,
            syncStatus: 'synced' as HubAccountSyncStatus,
            hubStatusLabel: HUB_STATUS_ACTIVATED,
            activatedAt: resolvedActivatedAt,
            xp: mergedXp,
            playgroundCount: mergedPlaygroundCount,
            playgroundScore: mergedPlaygroundScore,
            wrongTopics: mergedWrongTopics,
            badges: mergedBadges,
            testResults: mergedTestResults,
            ...(mergedFromIds.length > 0 ? { mergedFromIds } : {}),
            updatedAt: nowIso,
            serverUpdatedAt: serverTimestamp(),
          })
        );
        if (needsClaim) claimedCount += 1;
        if (needsMerge) mergedCount += 1;
        reconciled.push({
          ...primary,
          uid: params.uid,
          studentUid: params.uid,
          hqtestUid: params.uid,
          studentId: params.uid,
          studentEmail: normalizedEmail,
          status: 'synced',
          syncStatus: 'synced',
          hubStatusLabel: HUB_STATUS_ACTIVATED,
          activatedAt: resolvedActivatedAt,
          xp: mergedXp,
          playgroundCount: mergedPlaygroundCount,
          playgroundScore: mergedPlaygroundScore,
          wrongTopics: mergedWrongTopics,
          badges: mergedBadges,
          testResults: mergedTestResults,
          mergedFromIds,
          updatedAt: nowIso,
        });
      } catch {
        reconciled.push(primary);
      }
    } else {
      reconciled.push(primary);
    }
  }

  return {
    claimedCount,
    mergedCount,
    profiles: sortHubProfilesByStt(reconciled),
  };
}

function isHubRecordPending(raw: Record<string, unknown>): boolean {
  const uidVal =
    (typeof raw.uid === 'string' && raw.uid.trim()) ||
    (typeof raw.studentUid === 'string' && raw.studentUid.trim()) ||
    (typeof raw.hqtestUid === 'string' && raw.hqtestUid.trim());
  const statusStr = typeof raw.status === 'string' ? raw.status.trim() : '';
  const hubLabel = typeof raw.hubStatusLabel === 'string' ? raw.hubStatusLabel.trim() : '';
  const syncStatus = typeof raw.syncStatus === 'string' ? raw.syncStatus.trim() : '';
  const isActivated =
    raw.isActivated === true ||
    raw.activationStatus === 'activated' ||
    statusStr === HUB_STATUS_ACTIVATED ||
    hubLabel === HUB_STATUS_ACTIVATED ||
    (syncStatus === 'synced' && Boolean(uidVal));
  return !isActivated;
}

function extractCanonicalStudentCode(
  raw: Record<string, unknown>,
  classCode: string,
  stt: number,
  fallbackDocId?: string
): string | undefined {
  const explicit =
    (typeof raw.studentCode === 'string' && raw.studentCode.trim()) ||
    (typeof raw.student_code === 'string' && raw.student_code.trim()) ||
    (typeof raw.maHocSinh === 'string' && raw.maHocSinh.trim()) ||
    (typeof raw.code === 'string' && raw.code.trim());
  if (explicit) return explicit.toUpperCase().slice(0, 64);
  if (classCode && stt > 0) {
    return `${classCode}_${String(stt).padStart(2, '0')}`;
  }
  if (fallbackDocId && /^[A-Z0-9-]+_\d+$/i.test(fallbackDocId)) {
    return fallbackDocId.toUpperCase().slice(0, 64);
  }
  return undefined;
}

/**
 * Automatically links an HQTest student account with pre-created class rosters on HTQ Chemistry Hub
 * (`hub_students`, `hub_learning_profiles`, and embedded `students` in `hub_classes` on `dbHub`)
 * using normalized Email (`email.trim().toLowerCase()`).
 *
 * Guarantees:
 * - Updates matching Hub records from "Chờ học sinh đăng ký" to "Đã kích hoạt" with HQTest `uid`.
 * - Assigns canonical Hub `classCode` (e.g., 11HK24) & `studentCode` (e.g., 11HK24_06) to HQTest `users/{uid}`,
 *   preserving any free-text class typed by the student inside `manualClassName`.
 * - NEVER resets, generates, or modifies student passwords.
 */
export async function syncAndLinkStudentWithHubByEmail(params: {
  uid: string;
  email: string;
  studentName?: string;
  manualClassName?: string;
  allowClassCollectionScan?: boolean;
  updateHqTestUserDoc?: boolean;
}): Promise<HubStudentLinkMatch> {
  const normalizedEmail = normalizeHubEmail(params.email);
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError || !params.uid || !normalizedEmail) {
    return { matched: false, activatedHubDocs: 0, previouslyPending: false };
  }

  const activeHubDb = getActiveHubDb();
  const nowIso = new Date().toISOString();
  let activatedHubDocs = 0;
  let previouslyPending = false;

  let primaryClassCode: string | undefined;
  let primaryClassName: string | undefined;
  let primaryStudentCode: string | undefined;
  let primaryStt: number | undefined;
  let primaryHubDocId: string | undefined;
  let primarySource: HubStudentLinkMatch['sourceCollection'];

  // 1. Search `hub_students` on dbHub by normalized `email` and `studentEmail`
  try {
    const hubStudentsCol = collection(activeHubDb, HUB_STUDENTS_COLLECTION);
    const [byEmailSnap, byStudentEmailSnap] = await Promise.all([
      getDocs(query(hubStudentsCol, where('email', '==', normalizedEmail))).catch(() => null),
      getDocs(query(hubStudentsCol, where('studentEmail', '==', normalizedEmail))).catch(() => null),
    ]);

    const matchedStudentDocs = new Map<string, Record<string, unknown>>();
    byEmailSnap?.docs.forEach((d) => matchedStudentDocs.set(d.id, d.data() as Record<string, unknown>));
    byStudentEmailSnap?.docs.forEach((d) => {
      if (!matchedStudentDocs.has(d.id)) {
        matchedStudentDocs.set(d.id, d.data() as Record<string, unknown>);
      }
    });

    for (const [docId, raw] of matchedStudentDocs.entries()) {
      const inferredClassFromId = docId.includes('_') ? docId.slice(0, docId.lastIndexOf('_')) : '';
      const classCode = normalizeHubClassCode(
        String(raw.classCode || raw.class_code || raw.classId || inferredClassFromId)
      );
      const stt = parseSttNumber(raw.stt ?? raw.order ?? raw.studentOrder, docId);
      const studentCode = extractCanonicalStudentCode(raw, classCode, stt, docId);
      const className =
        typeof raw.className === 'string' && raw.className.trim()
          ? raw.className.trim()
          : classCode || undefined;

      if (isHubRecordPending(raw)) {
        previouslyPending = true;
      }

      const needsUpdate =
        isHubRecordPending(raw) ||
        raw.uid !== params.uid ||
        raw.studentUid !== params.uid ||
        raw.hqtestUid !== params.uid ||
        raw.status !== HUB_STATUS_ACTIVATED ||
        normalizeHubEmail(String(raw.email || raw.studentEmail || '')) !== normalizedEmail;

      if (needsUpdate) {
        try {
          await updateDoc(
            doc(activeHubDb, HUB_STUDENTS_COLLECTION, docId),
            stripUndefinedDeep({
              uid: params.uid,
              studentUid: params.uid,
              hqtestUid: params.uid,
              email: normalizedEmail,
              studentEmail: normalizedEmail,
              status: HUB_STATUS_ACTIVATED,
              syncStatus: 'synced' as HubAccountSyncStatus,
              activationStatus: 'activated',
              isActivated: true,
              hubStatusLabel: HUB_STATUS_ACTIVATED,
              activatedAt:
                typeof raw.activatedAt === 'string' && raw.activatedAt.trim()
                  ? raw.activatedAt.trim()
                  : nowIso,
              updatedAt: nowIso,
              serverUpdatedAt: serverTimestamp(),
            })
          );
          activatedHubDocs += 1;
        } catch (err) {
          logHubFirestoreWarning(err, OperationType.UPDATE, `${HUB_STUDENTS_COLLECTION}/${docId}`);
        }
      }

      if (!primaryClassCode && classCode) {
        primaryClassCode = classCode;
        primaryClassName = className;
        primaryStudentCode = studentCode;
        primaryStt = stt > 0 ? stt : undefined;
        primaryHubDocId = docId;
        primarySource = 'hub_students';
      }
    }
  } catch {
    // hub_students may not exist or be restricted; proceed to hub_learning_profiles & hub_classes
  }

  // 2. Reconcile `hub_learning_profiles` on dbHub by normalized email
  const preExistingProfiles = await fetchStudentHubProfilesByUid(params.uid, normalizedEmail).catch(
    () => [] as HubLearningProfile[]
  );
  if (
    preExistingProfiles.some(
      (p) => !p.studentUid || p.syncStatus !== 'synced' || p.hubStatusLabel !== HUB_STATUS_ACTIVATED
    )
  ) {
    previouslyPending = true;
  }

  const reconciledRes = await reconcileHubProfilesByEmailOnAuth({
    uid: params.uid,
    email: normalizedEmail,
    displayName: params.studentName,
  }).catch(() => ({ claimedCount: 0, mergedCount: 0, profiles: [] as HubLearningProfile[] }));

  activatedHubDocs += reconciledRes.claimedCount;
  const primaryProfile =
    reconciledRes.profiles.find((p) => p.classCode) || reconciledRes.profiles[0];

  if (primaryProfile) {
    const profileClassCode = normalizeHubClassCode(primaryProfile.classCode);
    const profileStudentCode =
      primaryProfile.studentCode ||
      (profileClassCode && primaryProfile.stt > 0
        ? `${profileClassCode}_${String(primaryProfile.stt).padStart(2, '0')}`
        : undefined);

    if (!primaryClassCode && profileClassCode) {
      primaryClassCode = profileClassCode;
      primaryClassName = primaryProfile.className || profileClassCode;
      primaryStudentCode = profileStudentCode;
      primaryStt = primaryProfile.stt > 0 ? primaryProfile.stt : undefined;
      primaryHubDocId = primaryProfile.id;
      primarySource = 'hub_learning_profiles';
    } else if (!primaryStudentCode && profileStudentCode) {
      primaryStudentCode = profileStudentCode;
      if (!primaryStt && primaryProfile.stt > 0) primaryStt = primaryProfile.stt;
    }
  }

  // 3. Enrich className & activate embedded `students` array inside `hub_classes`
  const activateEmbeddedStudentsInClassDoc = async (
    classDocId: string,
    rawClass: Record<string, unknown>
  ): Promise<boolean> => {
    const docClassCode = normalizeHubClassCode(
      String(rawClass.classCode || rawClass.code || classDocId)
    );
    const docClassName =
      typeof rawClass.className === 'string' && rawClass.className.trim()
        ? rawClass.className.trim()
        : typeof rawClass.name === 'string' && rawClass.name.trim()
        ? rawClass.name.trim()
        : docClassCode;

    if (primaryClassCode && docClassCode === primaryClassCode && docClassName) {
      primaryClassName = docClassName;
    }

    if (!Array.isArray(rawClass.students) || rawClass.students.length === 0) {
      return false;
    }

    let matchedInArray = false;
    let needsArrayWrite = false;
    const updatedStudents = rawClass.students.map((entry, idx) => {
      if (!entry || typeof entry !== 'object') return entry;
      const stObj = entry as Record<string, unknown>;
      const entryEmail = normalizeHubEmail(String(stObj.email || stObj.studentEmail || ''));
      if (entryEmail !== normalizedEmail) return entry;

      matchedInArray = true;
      const stt = parseSttNumber(stObj.stt ?? stObj.order ?? idx + 1);
      const studentCode = extractCanonicalStudentCode(stObj, docClassCode, stt);

      if (isHubRecordPending(stObj)) {
        previouslyPending = true;
      }

      if (
        isHubRecordPending(stObj) ||
        stObj.uid !== params.uid ||
        stObj.studentUid !== params.uid ||
        stObj.hqtestUid !== params.uid ||
        stObj.status !== HUB_STATUS_ACTIVATED
      ) {
        needsArrayWrite = true;
      }

      if (!primaryClassCode && docClassCode) {
        primaryClassCode = docClassCode;
        primaryClassName = docClassName;
        primaryStudentCode = studentCode;
        primaryStt = stt > 0 ? stt : undefined;
        primaryHubDocId = `${classDocId}:${studentCode || stt || idx + 1}`;
        primarySource = 'hub_classes';
      } else if (!primaryStudentCode && studentCode) {
        primaryStudentCode = studentCode;
      }

      return stripUndefinedDeep({
        ...stObj,
        uid: params.uid,
        studentUid: params.uid,
        hqtestUid: params.uid,
        email: normalizedEmail,
        studentEmail: normalizedEmail,
        status: HUB_STATUS_ACTIVATED,
        syncStatus: 'synced' as HubAccountSyncStatus,
        activationStatus: 'activated',
        isActivated: true,
        hubStatusLabel: HUB_STATUS_ACTIVATED,
        activatedAt:
          typeof stObj.activatedAt === 'string' && stObj.activatedAt.trim()
            ? stObj.activatedAt.trim()
            : nowIso,
        updatedAt: nowIso,
      });
    });

    if (matchedInArray && needsArrayWrite) {
      try {
        await updateDoc(doc(activeHubDb, HUB_CLASSES_COLLECTION, classDocId), {
          students: updatedStudents,
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        });
        activatedHubDocs += 1;
      } catch (err) {
        logHubFirestoreWarning(err, OperationType.UPDATE, `${HUB_CLASSES_COLLECTION}/${classDocId}`);
      }
    }

    return matchedInArray;
  };

  if (primaryClassCode) {
    try {
      const clsSnap = await getDoc(doc(activeHubDb, HUB_CLASSES_COLLECTION, primaryClassCode));
      if (clsSnap.exists()) {
        await activateEmbeddedStudentsInClassDoc(
          clsSnap.id,
          clsSnap.data() as Record<string, unknown>
        );
      }
    } catch {
      // Optional enrichment; safe to ignore if class doc ID differs or rules disallow direct get
    }
  }

  if (params.allowClassCollectionScan && (!primaryClassCode || !primaryStudentCode)) {
    try {
      const allClassesSnap = await getDocs(collection(activeHubDb, HUB_CLASSES_COLLECTION));
      for (const clsDoc of allClassesSnap.docs) {
        await activateEmbeddedStudentsInClassDoc(
          clsDoc.id,
          clsDoc.data() as Record<string, unknown>
        );
      }
    } catch {
      // Non-admin callers may not list all hub_classes; safely ignored
    }
  }

  if (!primaryClassCode) {
    return {
      matched: false,
      activatedHubDocs,
      previouslyPending,
    };
  }

  // 4. Sync canonical Hub classCode & studentCode onto HQTest `users/{uid}` (NEVER touches passwords!)
  if (params.updateHqTestUserDoc !== false) {
    try {
      const userRef = doc(db, 'users', params.uid);
      const userSnap = await getDoc(userRef).catch(() => null);
      const existingUser = userSnap?.exists() ? (userSnap.data() as Record<string, unknown>) : null;

      const existingManual =
        typeof existingUser?.manualClassName === 'string' && existingUser.manualClassName.trim()
          ? existingUser.manualClassName.trim()
          : undefined;
      const existingClassName =
        typeof existingUser?.className === 'string' && existingUser.className.trim()
          ? existingUser.className.trim()
          : undefined;
      const candidateManual =
        existingManual ||
        (params.manualClassName && params.manualClassName.trim() !== primaryClassCode
          ? params.manualClassName.trim()
          : undefined) ||
        (existingClassName && existingClassName !== primaryClassCode ? existingClassName : undefined);

      await updateDoc(
        userRef,
        stripUndefinedDeep({
          className: primaryClassCode.slice(0, 80),
          ...(candidateManual ? { manualClassName: candidateManual.slice(0, 80) } : {}),
          hubClassCode: primaryClassCode.slice(0, 64),
          ...(primaryClassName ? { hubClassName: primaryClassName.slice(0, 120) } : {}),
          ...(primaryStudentCode ? { hubStudentCode: primaryStudentCode.slice(0, 64) } : {}),
          hubSynced: true,
          hubSyncedAt: nowIso,
          ...(primaryHubDocId ? { hubProfileDocId: primaryHubDocId.slice(0, 128) } : {}),
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      console.warn('[HQTest Hub Sync] Could not update users/{uid} with Hub class metadata:', err);
    }
  }

  return {
    matched: true,
    classCode: primaryClassCode,
    className: primaryClassName || primaryClassCode,
    studentCode: primaryStudentCode,
    stt: primaryStt,
    hubDocId: primaryHubDocId,
    sourceCollection: primarySource,
    activatedHubDocs,
    previouslyPending,
  };
}

/**
 * Loads a unified directory of Hub roster students indexed by normalized email
 * across `hub_students`, `hub_learning_profiles`, and embedded `hub_classes.students`
 * so HQTest AdminDashboard can display Hub class/student ID badges next to each student.
 */
export async function fetchAllHubStudentDirectoryForAdmin(): Promise<
  Record<string, AdminHubStudentDirectoryEntry>
> {
  if (!EXTERNAL_HUB_SYNC_ENABLED || hubInitError) return {};
  const activeHubDb = getActiveHubDb();
  const directory: Record<string, AdminHubStudentDirectoryEntry> = {};

  const upsertEntry = (entry: AdminHubStudentDirectoryEntry) => {
    const email = normalizeHubEmail(entry.email);
    if (!email || !entry.classCode) return;
    const existing = directory[email];
    if (!existing) {
      directory[email] = { ...entry, email };
      return;
    }
    // Prefer activated record or record with explicit studentCode
    const shouldReplace =
      (!existing.isActivated && entry.isActivated) ||
      (existing.isActivated === entry.isActivated && !existing.studentCode && Boolean(entry.studentCode));
    if (shouldReplace) {
      directory[email] = {
        ...existing,
        ...entry,
        email,
        className: entry.className || existing.className,
        studentCode: entry.studentCode || existing.studentCode,
      };
    } else if (!existing.studentCode && entry.studentCode) {
      directory[email] = {
        ...existing,
        studentCode: entry.studentCode,
        className: existing.className || entry.className,
      };
    }
  };

  const [studentsSnap, profilesSnap, classesSnap] = await Promise.all([
    getDocs(collection(activeHubDb, HUB_STUDENTS_COLLECTION)).catch(() => null),
    getDocs(collection(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION)).catch(() => null),
    getDocs(collection(activeHubDb, HUB_CLASSES_COLLECTION)).catch(() => null),
  ]);

  const classNameMap = new Map<string, string>();
  classesSnap?.docs.forEach((d) => {
    const raw = d.data() as Record<string, unknown>;
    const classCode = normalizeHubClassCode(String(raw.classCode || raw.code || d.id));
    const className = String(raw.className || raw.name || classCode);
    if (classCode) classNameMap.set(classCode, className);
  });

  studentsSnap?.docs.forEach((d) => {
    const raw = d.data() as Record<string, unknown>;
    const email = normalizeHubEmail(String(raw.email || raw.studentEmail || ''));
    if (!email) return;
    const inferredClass = d.id.includes('_') ? d.id.slice(0, d.id.lastIndexOf('_')) : '';
    const classCode = normalizeHubClassCode(
      String(raw.classCode || raw.class_code || raw.classId || inferredClass)
    );
    const stt = parseSttNumber(raw.stt ?? raw.order ?? raw.studentOrder, d.id);
    const studentCode = extractCanonicalStudentCode(raw, classCode, stt, d.id);
    const isActivated = !isHubRecordPending(raw);
    const uid =
      (typeof raw.uid === 'string' && raw.uid.trim()) ||
      (typeof raw.studentUid === 'string' && raw.studentUid.trim()) ||
      (typeof raw.hqtestUid === 'string' && raw.hqtestUid.trim()) ||
      undefined;

    upsertEntry({
      email,
      classCode,
      className:
        (typeof raw.className === 'string' && raw.className.trim()) ||
        classNameMap.get(classCode) ||
        classCode,
      studentCode,
      stt: stt > 0 ? stt : undefined,
      studentName: String(raw.studentName || raw.fullName || raw.name || ''),
      hubStatusLabel: isActivated ? HUB_STATUS_ACTIVATED : HUB_STATUS_PENDING,
      isActivated,
      uid,
      sourceCollection: 'hub_students',
      docId: d.id,
    });
  });

  profilesSnap?.docs.forEach((d) => {
    const mapped = mapDocToHubLearningProfile(d.id, d.data() as Record<string, unknown>);
    const email = normalizeHubEmail(mapped.studentEmail);
    if (!email || !mapped.classCode) return;
    const isActivated = Boolean(mapped.studentUid) || mapped.syncStatus === 'synced';
    upsertEntry({
      email,
      classCode: mapped.classCode,
      className: mapped.className || classNameMap.get(mapped.classCode) || mapped.classCode,
      studentCode: mapped.studentCode,
      stt: mapped.stt > 0 ? mapped.stt : undefined,
      studentName: mapped.studentName,
      hubStatusLabel: isActivated ? HUB_STATUS_ACTIVATED : HUB_STATUS_PENDING,
      isActivated,
      uid: mapped.studentUid || mapped.uid || mapped.hqtestUid,
      sourceCollection: 'hub_learning_profiles',
      docId: d.id,
    });
  });

  classesSnap?.docs.forEach((d) => {
    const raw = d.data() as Record<string, unknown>;
    if (!Array.isArray(raw.students)) return;
    const classCode = normalizeHubClassCode(String(raw.classCode || raw.code || d.id));
    const className = String(raw.className || raw.name || classCode);
    raw.students.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const stObj = entry as Record<string, unknown>;
      const email = normalizeHubEmail(String(stObj.email || stObj.studentEmail || ''));
      if (!email) return;
      const stt = parseSttNumber(stObj.stt ?? stObj.order ?? idx + 1);
      const studentCode = extractCanonicalStudentCode(stObj, classCode, stt);
      const isActivated = !isHubRecordPending(stObj);
      const uid =
        (typeof stObj.uid === 'string' && stObj.uid.trim()) ||
        (typeof stObj.studentUid === 'string' && stObj.studentUid.trim()) ||
        (typeof stObj.hqtestUid === 'string' && stObj.hqtestUid.trim()) ||
        undefined;

      upsertEntry({
        email,
        classCode,
        className,
        studentCode,
        stt: stt > 0 ? stt : undefined,
        studentName: String(stObj.studentName || stObj.fullName || stObj.name || ''),
        hubStatusLabel: isActivated ? HUB_STATUS_ACTIVATED : HUB_STATUS_PENDING,
        isActivated,
        uid,
        sourceCollection: 'hub_classes',
        docId: d.id,
      });
    });
  });

  return directory;
}

export async function linkStudentUidToHubProfile(params: {
  classCode: string;
  stt: number;
  studentUid: string;
  studentName: string;
  studentEmail?: string;
}): Promise<HubLearningProfile> {
  const normalizedCode = normalizeHubClassCode(params.classCode);
  const stt = parseSttNumber(params.stt);
  const docId = buildHubProfileDocId(normalizedCode, stt);
  const nowIso = new Date().toISOString();
  const activeHubDb = getActiveHubDb();
  const profileRef = doc(activeHubDb, HUB_LEARNING_PROFILES_COLLECTION, docId);
  const normalizedEmail = normalizeHubEmail(params.studentEmail);

  try {
    let className = normalizedCode;
    let ownerId: string | undefined;
    try {
      const clsSnap = await getDoc(doc(activeHubDb, HUB_CLASSES_COLLECTION, normalizedCode));
      if (clsSnap.exists()) {
        const clsData = clsSnap.data() as Record<string, unknown>;
        className = String(clsData.className || clsData.name || normalizedCode);
        ownerId = typeof clsData.ownerId === 'string' ? clsData.ownerId : undefined;
      }
    } catch {
      // optional class metadata lookup
    }

    const existingSnap = await getDoc(profileRef).catch(() => null);
    const existingData = existingSnap?.exists()
      ? (existingSnap.data() as Record<string, unknown>)
      : null;

    const cleanName = String(existingData?.studentName || params.studentName || 'Học sinh').slice(0, 150);
    const payload = stripUndefinedDeep({
      id: docId,
      classCode: normalizedCode,
      className: String(existingData?.className || className),
      stt,
      studentCode:
        typeof existingData?.studentCode === 'string' && existingData.studentCode.trim()
          ? existingData.studentCode.trim().toUpperCase()
          : `${normalizedCode}_${String(stt).padStart(2, '0')}`,
      studentUid: params.studentUid,
      studentId: params.studentUid,
      studentName: cleanName,
      fullName: cleanName,
      ...(normalizedEmail ? { studentEmail: normalizedEmail.slice(0, 200) } : {}),
      status: 'synced' as HubAccountSyncStatus,
      syncStatus: 'synced' as HubAccountSyncStatus,
      ...(existingData?.ownerId || ownerId ? { ownerId: existingData?.ownerId || ownerId } : {}),
      xp: typeof existingData?.xp === 'number' ? existingData.xp : 0,
      playgroundCount: typeof existingData?.playgroundCount === 'number' ? existingData.playgroundCount : 0,
      playgroundScore: typeof existingData?.playgroundScore === 'number' ? existingData.playgroundScore : 0,
      badges: Array.isArray(existingData?.badges) ? existingData.badges : [],
      testResults: Array.isArray(existingData?.testResults) ? existingData.testResults : [],
      joinedAt:
        typeof existingData?.joinedAt === 'string' && existingData.joinedAt
          ? existingData.joinedAt
          : nowIso,
      updatedAt: nowIso,
      serverUpdatedAt: serverTimestamp(),
      ...(existingData?.serverCreatedAt ? {} : { serverCreatedAt: serverTimestamp() }),
    });

    await setDoc(profileRef, payload, { merge: true });
    return mapDocToHubLearningProfile(docId, payload as unknown as Record<string, unknown>);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${HUB_LEARNING_PROFILES_COLLECTION}/${docId}`);
  }
}

async function resolveTargetStudentHubProfile(params: {
  studentUid: string;
  studentEmail?: string;
  preferredClassCode?: string;
}): Promise<HubLearningProfile | null> {
  const profiles = await fetchStudentHubProfilesByUid(params.studentUid, params.studentEmail);
  if (profiles.length === 0) return null;

  const preferredCode = normalizeHubClassCode(params.preferredClassCode);
  if (preferredCode) {
    const exact = profiles.find((p) => normalizeHubClassCode(p.classCode) === preferredCode);
    if (exact) return exact;
  }

  return profiles.find((p) => p.classCode && p.stt > 0) || profiles[0];
}

// ============================================================================
// 3. WRITE testResults, PLAYGROUND COUNTERS & XP INTO hub_learning_profiles/${classCode}_${stt}
// ============================================================================

export function calculateExamXpReward(score: number, maxScore = 10): number {
  const safeMax = maxScore > 0 ? maxScore : 10;
  const ratio = Math.max(0, Math.min(1, score / safeMax));
  return Math.max(10, Math.round(20 + ratio * 80));
}

export async function recordExamResultToHubProfile(params: {
  studentUid: string;
  studentEmail?: string;
  studentName?: string;
  preferredClassCode?: string;
  submission: StudentSubmission;
  maxScore?: number;
  source?: 'exam_bank' | 'playground';
  xpEarned?: number;
  wrongTopics?: string[];
}): Promise<HubSyncOutcome> {
  const { studentUid, preferredClassCode, submission } = params;
  const normalizedEmail = normalizeHubEmail(params.studentEmail);
  const resolvedMaxScore =
    typeof params.maxScore === 'number' && params.maxScore > 0 ? params.maxScore : 10;
  const xpEarned =
    typeof params.xpEarned === 'number' && params.xpEarned >= 0
      ? Math.round(params.xpEarned)
      : calculateExamXpReward(submission.totalScore, resolvedMaxScore);

  if (hubInitError || !studentUid || studentUid === 'guest_student') {
    return { synced: false, xpEarned, error: 'Chưa đăng nhập tài khoản học sinh để đồng bộ Hub.' };
  }

  try {
    const profile = await resolveTargetStudentHubProfile({
      studentUid,
      studentEmail: normalizedEmail,
      preferredClassCode,
    });

    if (!profile || !profile.classCode || profile.stt <= 0) {
      return {
        synced: false,
        xpEarned,
        error: 'Chưa tìm thấy hồ sơ hub_learning_profiles khớp email/studentUid đang đăng nhập.',
      };
    }

    const docId = buildHubProfileDocId(profile.classCode, profile.stt);
    const profileRef = doc(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION, docId);
    const nowIso = new Date().toISOString();

    const inferredWrongTopics =
      params.wrongTopics && params.wrongTopics.length > 0
        ? params.wrongTopics
        : (submission.wrongQuestionsCount || 0) > 0 || (submission.totalScore ?? 0) < 7
        ? [`${submission.examTitle || submission.examCode} (${(submission.totalScore ?? 0).toFixed(1)}đ)`]
        : [];

    const testResultEntry: HubTestResult = {
      id: submission.id || `exam_${Date.now()}`,
      submissionId: submission.id,
      examId: submission.examId,
      examCode: normalizeExamCode(submission.examCode || ''),
      examTitle: (submission.examTitle || 'Bài kiểm tra HQTest').slice(0, 200),
      score: Number((submission.totalScore ?? 0).toFixed(2)),
      maxScore: resolvedMaxScore,
      xpEarned,
      durationSeconds: submission.durationSeconds || 0,
      source: params.source || 'exam_bank',
      studentEmail: normalizedEmail || profile.studentEmail || undefined,
      studentUid,
      studentCode: profile.studentCode,
      wrongCount: submission.wrongQuestionsCount,
      ...(inferredWrongTopics.length > 0 ? { wrongTopics: inferredWrongTopics } : {}),
      submittedAt: submission.submittedAt || nowIso,
    };

    const nextWrongTopics = dedupeStrings([profile.wrongTopics, inferredWrongTopics]);

    try {
      await updateDoc(
        profileRef,
        stripUndefinedDeep({
          ...(normalizedEmail ? { studentEmail: normalizedEmail } : {}),
          status: 'synced' as HubAccountSyncStatus,
          syncStatus: 'synced' as HubAccountSyncStatus,
          testResults: arrayUnion(testResultEntry),
          xp: increment(xpEarned),
          ...(nextWrongTopics.length > 0 ? { wrongTopics: nextWrongTopics } : {}),
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        })
      );
    } catch {
      await setDoc(
        profileRef,
        stripUndefinedDeep({
          id: docId,
          classCode: profile.classCode,
          className: profile.className || profile.classCode,
          stt: profile.stt,
          studentCode: profile.studentCode,
          studentUid,
          studentId: studentUid,
          studentName: profile.studentName || params.studentName || submission.studentName || 'Học sinh',
          fullName: profile.studentName || params.studentName || submission.studentName || 'Học sinh',
          ...(normalizedEmail ? { studentEmail: normalizedEmail } : {}),
          status: 'synced' as HubAccountSyncStatus,
          syncStatus: 'synced' as HubAccountSyncStatus,
          testResults: arrayUnion(testResultEntry),
          xp: increment(xpEarned),
          ...(nextWrongTopics.length > 0 ? { wrongTopics: nextWrongTopics } : {}),
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
    }

    return {
      synced: true,
      profileDocId: docId,
      classCode: profile.classCode,
      stt: profile.stt,
      xpEarned,
    };
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.UPDATE, HUB_LEARNING_PROFILES_COLLECTION);
    return {
      synced: false,
      xpEarned,
      error: err instanceof Error ? err.message : 'Không thể ghi kết quả vào hub_learning_profiles.',
    };
  }
}

export async function awardPlaygroundRewardToHubProfile(params: {
  studentUid: string;
  studentEmail?: string;
  studentName?: string;
  preferredClassCode?: string;
  activityCode: string;
  activityTitle: string;
  score: number;
  maxScore: number;
  xpReward: number;
  badge?: {
    id: string;
    name: string;
    icon?: string;
  };
}): Promise<HubSyncOutcome> {
  const { studentUid, preferredClassCode } = params;
  const normalizedEmail = normalizeHubEmail(params.studentEmail);
  const xpEarned = Math.max(0, Math.round(params.xpReward));

  if (hubInitError || !studentUid || studentUid === 'guest_student') {
    return { synced: false, xpEarned, error: 'Vui lòng đăng nhập để nhận điểm thưởng XP và huy hiệu.' };
  }

  try {
    const profile = await resolveTargetStudentHubProfile({
      studentUid,
      studentEmail: normalizedEmail,
      preferredClassCode,
    });

    if (!profile || !profile.classCode || profile.stt <= 0) {
      return {
        synced: false,
        xpEarned,
        error: 'Chưa liên kết hồ sơ học sinh (${classCode}_${stt}) trong hub_learning_profiles.',
      };
    }

    const docId = buildHubProfileDocId(profile.classCode, profile.stt);
    const profileRef = doc(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION, docId);
    const nowIso = new Date().toISOString();
    const numericScore = Number(params.score.toFixed(2));

    const testResultEntry: HubTestResult = {
      id: `play_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      examCode: normalizeExamCode(params.activityCode || 'SANCHOI'),
      examTitle: params.activityTitle.slice(0, 200),
      score: numericScore,
      maxScore: params.maxScore,
      xpEarned,
      source: 'playground',
      studentEmail: normalizedEmail || profile.studentEmail || undefined,
      studentUid,
      studentCode: profile.studentCode,
      ...(params.badge ? { badgeId: params.badge.id, badgeName: params.badge.name } : {}),
      submittedAt: nowIso,
    };

    const badgeEntry: HubBadge | undefined = params.badge
      ? {
          id: params.badge.id,
          name: params.badge.name,
          icon: params.badge.icon,
          xpReward: xpEarned,
          earnedAt: nowIso,
          source: 'playground',
        }
      : undefined;

    const updatePayload = stripUndefinedDeep({
      ...(normalizedEmail ? { studentEmail: normalizedEmail } : {}),
      status: 'synced' as HubAccountSyncStatus,
      syncStatus: 'synced' as HubAccountSyncStatus,
      testResults: arrayUnion(testResultEntry),
      xp: increment(xpEarned),
      playgroundCount: increment(1),
      playgroundScore: increment(numericScore),
      ...(badgeEntry ? { badges: arrayUnion(badgeEntry) } : {}),
      updatedAt: nowIso,
      serverUpdatedAt: serverTimestamp(),
    });

    try {
      await updateDoc(profileRef, updatePayload);
    } catch {
      await setDoc(
        profileRef,
        stripUndefinedDeep({
          id: docId,
          classCode: profile.classCode,
          className: profile.className || profile.classCode,
          stt: profile.stt,
          studentCode: profile.studentCode,
          studentUid,
          studentId: studentUid,
          studentName: profile.studentName || params.studentName || 'Học sinh',
          fullName: profile.studentName || params.studentName || 'Học sinh',
          ...(normalizedEmail ? { studentEmail: normalizedEmail } : {}),
          ...updatePayload,
        }),
        { merge: true }
      );
    }

    return {
      synced: true,
      profileDocId: docId,
      classCode: profile.classCode,
      stt: profile.stt,
      xpEarned,
    };
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.UPDATE, HUB_LEARNING_PROFILES_COLLECTION);
    return {
      synced: false,
      xpEarned,
      error: err instanceof Error ? err.message : 'Không thể cộng XP và huy hiệu vào hub_learning_profiles.',
    };
  }
}

export async function saveAiLearningPathToHubProfile(
  profileDocId: string,
  aiLearningPath: AiLearningPathRecord
): Promise<boolean> {
  if (hubInitError || !profileDocId) return false;
  try {
    const profileRef = doc(getActiveHubDb(), HUB_LEARNING_PROFILES_COLLECTION, profileDocId);
    await updateDoc(
      profileRef,
      stripUndefinedDeep({
        aiLearningPath,
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      })
    );
    return true;
  } catch (err) {
    logHubFirestoreWarning(err, OperationType.UPDATE, `${HUB_LEARNING_PROFILES_COLLECTION}/${profileDocId}`);
    return false;
  }
}
