import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signOut,
  onAuthStateChanged,
  User as FirebaseUser,
  Auth,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  getDocFromServer,
  getDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
  setDoc,
  writeBatch,
  serverTimestamp,
  onSnapshot,
  Unsubscribe,
  Firestore,
} from 'firebase/firestore';
import {
  getStorage,
  ref as storageRef,
  uploadString,
  getDownloadURL,
} from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';
import { Exam, Question, StudentSubmission, SubmissionSnapshotRecord } from '../types';
import {
  normalizeExamCode,
  normalizeExamCodeCompact,
  normalizePublicExamCode,
} from '../utils/urlHelper';
import { normalizeMaxAttempts } from '../utils/examAttempts';
import { normalizeFolderId } from '../utils/folderTree';
import {
  EXAM_LOOKUP_CACHE_TTL_MS,
  getCachedValue,
  invalidateCacheByPrefix,
  setCachedValue,
} from '../utils/firestoreCache';
import {
  clearExamLocalStorageCache,
  getCachedExamByCode,
  saveExamToLocalStorageCache,
} from '../utils/examLocalCache';
import {
  compactQuestionGroupsForFirestore,
  estimateExamFirestoreSize,
  FIRESTORE_DOC_LIMIT_BYTES,
  hydrateQuestionGroups,
} from '../utils/questionGroupHelper';

function cleanEnvStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

export const DEFAULT_FIRESTORE_DATABASE_ID =
  cleanEnvStr(firebaseConfig.firestoreDatabaseId) ||
  'ai-studio-chemtest-2d596eaa-de9e-460a-8554-f85091b4622e';

function resolveFirebaseConfig() {
  const env = (typeof import.meta !== 'undefined' ? (import.meta as any).env : {}) || {};
  const envProjectId = cleanEnvStr(env.VITE_FIREBASE_PROJECT_ID);
  const resolvedProjectId = envProjectId || firebaseConfig.projectId;
  const envDatabaseId =
    cleanEnvStr(env.VITE_FIREBASE_DATABASE_ID) ||
    cleanEnvStr(env.VITE_FIREBASE_FIRESTORE_DATABASE_ID);

  // Always target the configured named Firestore database ID for this project
  const resolvedDatabaseId =
    envDatabaseId ||
    (resolvedProjectId === firebaseConfig.projectId ? DEFAULT_FIRESTORE_DATABASE_ID : '');

  return {
    projectId: resolvedProjectId,
    appId: cleanEnvStr(env.VITE_FIREBASE_APP_ID) || firebaseConfig.appId,
    apiKey: cleanEnvStr(env.VITE_FIREBASE_API_KEY) || firebaseConfig.apiKey,
    authDomain: cleanEnvStr(env.VITE_FIREBASE_AUTH_DOMAIN) || firebaseConfig.authDomain,
    firestoreDatabaseId: resolvedDatabaseId || DEFAULT_FIRESTORE_DATABASE_ID,
    storageBucket: cleanEnvStr(env.VITE_FIREBASE_STORAGE_BUCKET) || firebaseConfig.storageBucket,
    messagingSenderId: cleanEnvStr(env.VITE_FIREBASE_MESSAGING_SENDER_ID) || firebaseConfig.messagingSenderId,
    measurementId: firebaseConfig.measurementId || '',
  };
}

const resolvedConfig = resolveFirebaseConfig();
let app: FirebaseApp;
let db: Firestore;
let auth: Auth;
let firebaseInitError: string | null = null;

try {
  if (!resolvedConfig.apiKey || !resolvedConfig.projectId || !resolvedConfig.appId) {
    throw new Error('Thiếu cấu hình Firebase (apiKey / projectId / appId).');
  }
  app = getApps().length > 0 ? getApp() : initializeApp(resolvedConfig);
  try {
    db = initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      resolvedConfig.firestoreDatabaseId
    );
  } catch {
    try {
      db = initializeFirestore(
        app,
        { localCache: persistentLocalCache() },
        resolvedConfig.firestoreDatabaseId
      );
    } catch {
      db = getFirestore(app, resolvedConfig.firestoreDatabaseId);
    }
  }
  auth = getAuth(app);
} catch (initErr) {
  firebaseInitError = initErr instanceof Error ? initErr.message : String(initErr);
  console.error('[HQTest Firebase] Lỗi khởi tạo Firebase:', initErr);
  app = (getApps()[0] || {}) as FirebaseApp;
  db = {} as Firestore;
  auth = {} as Auth;
}

// ============================================================================
// SHARED HTQ CHEMISTRY HUB FIRESTORE INSTANCE (dbHub)
// Kết nối tới project Hub riêng (VD: long-factor-lk4jk) khi có đủ thông tin cấu hình
// VITE_HUB_FIREBASE_API_KEY; mặc định dùng chung Firestore chính đã cấp phép (db)
// để tránh lỗi offline do sai API key khác project và vẫn dùng đúng hub_classes /
// hub_learning_profiles trên Firestore của ứng dụng.
// ============================================================================
const HUB_APP_NAME = 'htq-chemistry-hub';
const DEFAULT_HUB_PROJECT_ID = 'long-factor-lk4jk';

function resolveHubFirebaseConfig() {
  const env = (typeof import.meta !== 'undefined' ? (import.meta as any).env : {}) || {};
  const explicitProjectId = cleanEnvStr(env.VITE_HUB_FIREBASE_PROJECT_ID);
  const explicitApiKey = cleanEnvStr(env.VITE_HUB_FIREBASE_API_KEY);
  const explicitDatabaseId =
    cleanEnvStr(env.VITE_HUB_FIREBASE_DATABASE_ID) ||
    cleanEnvStr(env.VITE_HUB_FIRESTORE_DATABASE_ID);
  const projectId = explicitProjectId || DEFAULT_HUB_PROJECT_ID;
  const authDomain =
    cleanEnvStr(env.VITE_HUB_FIREBASE_AUTH_DOMAIN) || `${projectId}.firebaseapp.com`;
  const storageBucket =
    cleanEnvStr(env.VITE_HUB_FIREBASE_STORAGE_BUCKET) || `${projectId}.firebasestorage.app`;
  const messagingSenderId = cleanEnvStr(env.VITE_HUB_FIREBASE_MESSAGING_SENDER_ID);
  const appId = cleanEnvStr(env.VITE_HUB_FIREBASE_APP_ID);

  // Only open a separate cross-project Firestore connection when a dedicated Hub API key is provided
  const hasExplicitExternalConfig =
    Boolean(explicitApiKey) &&
    (projectId !== resolvedConfig.projectId ||
      (Boolean(explicitDatabaseId) && explicitDatabaseId !== resolvedConfig.firestoreDatabaseId));

  return {
    projectId: hasExplicitExternalConfig ? projectId : resolvedConfig.projectId,
    configuredExternalProjectId: projectId,
    apiKey: hasExplicitExternalConfig ? explicitApiKey : resolvedConfig.apiKey,
    authDomain: hasExplicitExternalConfig ? authDomain : resolvedConfig.authDomain,
    storageBucket: hasExplicitExternalConfig ? storageBucket : resolvedConfig.storageBucket,
    ...(messagingSenderId ? { messagingSenderId } : {}),
    ...(appId ? { appId } : {}),
    firestoreDatabaseId: hasExplicitExternalConfig
      ? explicitDatabaseId
      : resolvedConfig.firestoreDatabaseId,
    hasExplicitExternalConfig,
  };
}

const resolvedHubConfig = resolveHubFirebaseConfig();
let hubApp: FirebaseApp = app;
let dbHub: Firestore = db;
let hubInitError: string | null = firebaseInitError;
let hubFallbackToPrimary = !resolvedHubConfig.hasExplicitExternalConfig;

if (resolvedHubConfig.hasExplicitExternalConfig) {
  try {
    const existingHubApp = getApps().find((a) => a.name === HUB_APP_NAME);
    hubApp =
      existingHubApp ||
      initializeApp(
        {
          projectId: resolvedHubConfig.projectId,
          apiKey: resolvedHubConfig.apiKey,
          authDomain: resolvedHubConfig.authDomain,
          storageBucket: resolvedHubConfig.storageBucket,
          ...(resolvedHubConfig.messagingSenderId
            ? { messagingSenderId: resolvedHubConfig.messagingSenderId }
            : {}),
          ...(resolvedHubConfig.appId ? { appId: resolvedHubConfig.appId } : {}),
        },
        HUB_APP_NAME
      );

    try {
      const hubCacheSettings = {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      };
      dbHub = resolvedHubConfig.firestoreDatabaseId
        ? initializeFirestore(hubApp, hubCacheSettings, resolvedHubConfig.firestoreDatabaseId)
        : initializeFirestore(hubApp, hubCacheSettings);
    } catch {
      // Firestore already initialized for this app instance (e.g. HMR/reload)
      dbHub = resolvedHubConfig.firestoreDatabaseId
        ? getFirestore(hubApp, resolvedHubConfig.firestoreDatabaseId)
        : getFirestore(hubApp);
    }
    hubInitError = null;
    hubFallbackToPrimary = false;
  } catch (err) {
    hubInitError = null;
    hubFallbackToPrimary = true;
    console.warn(
      '[HQTest dbHub] Không thể khởi tạo Firestore Hub riêng, tự động dùng Firestore chính:',
      err
    );
    hubApp = app;
    dbHub = db;
  }
}

export function getActiveHubDb(): Firestore {
  return hubFallbackToPrimary ? db : dbHub;
}

export { app, db, auth, firebaseInitError, hubApp, dbHub, hubInitError };

export function getHubFirebaseInfo(): {
  projectId: string;
  databaseId: string;
  initialized: boolean;
  initError: string | null;
  isExternalHub: boolean;
} {
  const usingExternal = resolvedHubConfig.hasExplicitExternalConfig && !hubFallbackToPrimary;
  return {
    projectId: usingExternal ? resolvedHubConfig.projectId : resolvedConfig.projectId,
    databaseId: usingExternal
      ? resolvedHubConfig.firestoreDatabaseId || '(default)'
      : resolvedConfig.firestoreDatabaseId || '(default)',
    initialized: !firebaseInitError && !hubInitError,
    initError: hubInitError || firebaseInitError,
    isExternalHub: usingExternal,
  };
}

export function getFirebaseProjectInfo(): {
  projectId: string;
  databaseId: string;
  bundledProjectId: string;
  bundledDatabaseId: string;
  isEnvOverridden: boolean;
  projectMismatchSuspected: boolean;
  initialized: boolean;
  initError: string | null;
} {
  const activeProjectId = resolvedConfig.projectId || '';
  const activeDatabaseId = resolvedConfig.firestoreDatabaseId || '(default)';
  const bundledProjectId = firebaseConfig.projectId || '';
  const bundledDatabaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  const isEnvOverridden =
    activeProjectId !== bundledProjectId || activeDatabaseId !== bundledDatabaseId;

  return {
    projectId: activeProjectId,
    databaseId: activeDatabaseId,
    bundledProjectId,
    bundledDatabaseId,
    isEnvOverridden,
    projectMismatchSuspected: isEnvOverridden,
    initialized: !firebaseInitError,
    initError: firebaseInitError,
  };
}

// Firestore connectivity probe — run at most once per browser session to save daily read quota
const CONN_CHECK_SESSION_KEY = 'hqtest_fs_conn_checked_v1';
const HUB_CONN_CHECK_SESSION_KEY = 'hqtest_hub_fs_conn_checked_v1';

async function testFirestoreConnection(): Promise<void> {
  if (firebaseInitError) return;
  try {
    if (window.sessionStorage.getItem(CONN_CHECK_SESSION_KEY) === '1') return;
    window.sessionStorage.setItem(CONN_CHECK_SESSION_KEY, '1');
  } catch {
    // proceed if sessionStorage unavailable
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firebase Firestore client is offline. Please verify firebase-applet-config.json.');
    }
  }
}
async function testHubFirestoreConnection(): Promise<void> {
  if (!resolvedHubConfig.hasExplicitExternalConfig || hubFallbackToPrimary || hubInitError) return;
  try {
    if (window.sessionStorage.getItem(HUB_CONN_CHECK_SESSION_KEY) === '1') return;
    window.sessionStorage.setItem(HUB_CONN_CHECK_SESSION_KEY, '1');
  } catch {
    // proceed if sessionStorage unavailable
  }
  try {
    await getDocFromServer(doc(dbHub, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      hubFallbackToPrimary = true;
      console.warn(
        `[HQTest dbHub] External Hub (${resolvedHubConfig.projectId}) không phản hồi, chuyển sang dùng Firestore chính (${resolvedConfig.projectId}).`
      );
    }
  }
}
if (typeof window !== 'undefined') {
  void testFirestoreConnection();
  if (resolvedHubConfig.hasExplicitExternalConfig) {
    void testHubFirestoreConnection();
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively removes undefined keys from plain objects and arrays while
 * preserving special instances such as Date and Firestore FieldValue (serverTimestamp).
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * Strips all answer keys, solutions, and internal teacher fields from a question
 * before sending it to student-facing views or public Firestore collections.
 */
export function sanitizeQuestionForStudent(q: Question): Question {
  const safeQ = (q || {}) as Partial<Question>;
  const sanitized: Question = {
    id: safeQ.id || `q_${Math.random().toString(36).slice(2, 8)}`,
    code: safeQ.code || '',
    content: safeQ.content || '',
    type: safeQ.type || 'part1_single_choice',
    grade: safeQ.grade || '12',
    topic: safeQ.topic || 'hoa_dai_cuong',
    level: safeQ.level || 'nhan_biet',
    authorId: '',
    createdAt: safeQ.createdAt || '',
    updatedAt: safeQ.updatedAt || '',
  };

  if (safeQ.imageUrl) sanitized.imageUrl = safeQ.imageUrl;
  if (safeQ.sectionId) sanitized.sectionId = safeQ.sectionId;
  if (safeQ.section) sanitized.section = safeQ.section;
  if (safeQ.part) sanitized.part = safeQ.part;
  if (safeQ.sectionTitle) sanitized.sectionTitle = safeQ.sectionTitle;
  if (safeQ.partTitle) sanitized.partTitle = safeQ.partTitle;
  // Giữ nguyên thông tin nhóm câu hỏi chùm (ngữ liệu dùng chung) cho màn hình làm bài của học sinh
  if (safeQ.groupId) sanitized.groupId = safeQ.groupId;
  if (safeQ.groupTitle) sanitized.groupTitle = safeQ.groupTitle;
  if (safeQ.groupContent) sanitized.groupContent = safeQ.groupContent;

  if (Array.isArray(safeQ.options)) {
    sanitized.options = safeQ.options
      .filter((opt) => opt && typeof opt === 'object')
      .map((opt) => ({
        id: opt.id || '',
        text: opt.text || '',
        // Explicitly omit isCorrect
      }));
  }

  if (Array.isArray(safeQ.statements)) {
    sanitized.statements = safeQ.statements
      .filter((stmt) => stmt && typeof stmt === 'object')
      .map((stmt) => ({
        id: stmt.id || '',
        statement: stmt.statement || '',
        correctAnswer: false, // Placeholder masked for type compatibility; never trusted client-side before review
        // Explicitly omit real correctAnswer & explanation
      }));
  }

  if (safeQ.shortAnswerConfig && typeof safeQ.shortAnswerConfig === 'object') {
    sanitized.shortAnswerConfig = {
      acceptableAnswers: [],
      isNumeric: !!safeQ.shortAnswerConfig.isNumeric,
      ...(safeQ.shortAnswerConfig.unit ? { unit: safeQ.shortAnswerConfig.unit } : {}),
    };
  }

  return sanitized;
}

/**
 * Tải ảnh base64 trích xuất từ file Word lên Firebase Storage để tránh phình dung lượng document Firestore (> 1 MiB).
 * Nếu dự án chưa bật Storage hoặc bị từ chối quyền, tự động trả về null để fallback an toàn sang ảnh nén nhẹ.
 */
export async function uploadExamImageToFirebaseStorage(
  dataUrl: string,
  imageHash: string,
  examId?: string
): Promise<string | null> {
  if (firebaseInitError || !app || !resolvedConfig.storageBucket) return null;
  const user = auth?.currentUser;
  if (!user) return null;
  if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(dataUrl)) return null;

  try {
    const mimeMatch = dataUrl.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,/);
    const rawExt = (mimeMatch?.[1] || 'jpeg').toLowerCase();
    const ext = rawExt === 'jpeg' ? 'jpg' : rawExt.replace(/[^a-z0-9]/g, '') || 'jpg';
    const safeExam = (examId || 'shared').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const safeHash = (imageHash || `${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    const storage = getStorage(app, `gs://${resolvedConfig.storageBucket.replace(/^gs:\/\//, '')}`);
    const fileRef = storageRef(storage, `exam_media/${user.uid}/${safeExam}/${safeHash}.${ext}`);
    await uploadString(fileRef, dataUrl, 'data_url');
    return await getDownloadURL(fileRef);
  } catch (err) {
    console.warn('[HQTest Storage] Không thể tải ảnh lên Firebase Storage, dùng fallback ảnh nén:', err);
    return null;
  }
}

/**
 * Produces a student-safe exam object with zero answer keys or solutions.
 * Đồng thời tự động phục hồi (hydrate) ngữ liệu dùng chung cho các câu hỏi chùm.
 */
export function sanitizeExamForStudent(exam: Exam): Exam {
  const rawQuestions = hydrateQuestionGroups(Array.isArray(exam?.questions) ? exam.questions : []);
  const safeQuestions = rawQuestions.filter((q) => q && typeof q === 'object').map(sanitizeQuestionForStudent);

  const cleanPublicCode = normalizePublicExamCode(exam?.publicCode);
  const safeGrade =
    exam?.grade && ['10', '11', '12', 'chuyen_hsg'].includes(String(exam.grade))
      ? exam.grade
      : '12';
  const safeTitle = (exam?.title || '').trim().slice(0, 300) || 'Bài kiểm tra HQTest';
  const safeAuthorName = (exam?.authorName || '').trim().slice(0, 150) || 'Giáo viên';
  const safeTopic =
    typeof exam?.topic === 'string' && exam.topic.trim()
      ? (exam.topic.trim().slice(0, 64) as Exam['topic'])
      : undefined;
  const safeDuration = Math.max(1, Math.min(600, Math.round(Number(exam?.durationMinutes) || 45)));
  const safeTotalQuestions = Math.max(0, Math.min(200, safeQuestions.length));
  const safeTotalScore = Math.max(
    0,
    Math.min(100, Number.isFinite(Number(exam?.totalScore)) ? Number(exam.totalScore) : 10.0)
  );
  const safeOpenAt = typeof exam?.openAt === 'string' && exam.openAt.trim() ? exam.openAt.trim().slice(0, 64) : undefined;
  const safeCloseAt = typeof exam?.closeAt === 'string' && exam.closeAt.trim() ? exam.closeAt.trim().slice(0, 64) : undefined;

  return {
    id: exam?.id || '',
    title: safeTitle,
    code: normalizeExamCode(exam?.code || ''),
    ...(cleanPublicCode ? { publicCode: cleanPublicCode } : {}),
    grade: safeGrade,
    ...(safeTopic ? { topic: safeTopic } : {}),
    durationMinutes: safeDuration,
    totalQuestions: safeTotalQuestions,
    totalScore: safeTotalScore,
    questions: safeQuestions,
    rules: exam?.rules || {
      part1ScorePerQuestion: 0.25,
      part2GradingModel: 'standard_moet',
      part3ScorePerQuestion: 0.25,
      totalTargetScore: 10.0,
    },
    shuffleQuestions: !!exam?.shuffleQuestions,
    shuffleOptions: !!exam?.shuffleOptions,
    isPublished: !!exam?.isPublished,
    ...(safeOpenAt ? { openAt: safeOpenAt } : {}),
    ...(safeCloseAt ? { closeAt: safeCloseAt } : {}),
    maxAttempts: normalizeMaxAttempts(exam?.maxAttempts),
    showScoreAfterSubmit: !!exam?.showScoreAfterSubmit,
    showAnswersAfterSubmit:
      typeof exam?.allowAnswerReview === 'boolean'
        ? exam.allowAnswerReview
        : !!exam?.showAnswersAfterSubmit,
    showSolutionsAfterSubmit: !!exam?.showSolutionsAfterSubmit,
    allowReviewLater: !!exam?.allowReviewLater,
    requiresPassword: !!exam?.requiresPassword,
    ...(exam?.passwordUpdatedAt !== undefined ? { passwordUpdatedAt: exam.passwordUpdatedAt } : {}),
    ...(typeof exam?.allowAnswerReview === 'boolean'
      ? { allowAnswerReview: exam.allowAnswerReview }
      : {}),
    ...(typeof exam?.answerReviewMinScore === 'number'
      ? { answerReviewMinScore: exam.answerReviewMinScore }
      : {}),
    ...(exam?.answerReviewEnabledAt !== undefined
      ? { answerReviewEnabledAt: exam.answerReviewEnabledAt }
      : {}),
    ...(Array.isArray(exam?.assignedClassCodes) && exam.assignedClassCodes.length > 0
      ? { assignedClassCodes: exam.assignedClassCodes.slice(0, 100) }
      : {}),
    authorId: '',
    authorName: safeAuthorName,
    createdAt: typeof exam?.createdAt === 'string' ? exam.createdAt.slice(0, 64) : '',
    updatedAt: typeof exam?.updatedAt === 'string' ? exam.updatedAt.slice(0, 64) : '',
  };
}

export interface AnswerKeyEntry {
  type: Question['type'];
  correctOptionId?: string;
  correctOptionIds?: string[];
  statements?: Record<string, boolean>;
  statementExplanations?: Record<string, string>;
  shortAnswerConfig?: Question['shortAnswerConfig'];
  explanation?: string;
}

export function extractAnswerKeyMap(exam: Exam): Record<string, AnswerKeyEntry> {
  const answerMap: Record<string, AnswerKeyEntry> = {};
  (exam.questions || []).forEach((q) => {
    const entry: AnswerKeyEntry = { type: q.type };
    if (q.type === 'part1_single_choice' || q.type === 'part1_multiple_choice') {
      const multiIds = Array.isArray(q.correctOptionIds) && q.correctOptionIds.length > 0
        ? Array.from(new Set(q.correctOptionIds.map((id) => id.trim()).filter(Boolean))).sort()
        : Array.isArray(q.options) && q.options.some((o) => o.isCorrect)
        ? Array.from(new Set(q.options.filter((o) => o.isCorrect).map((o) => o.id.trim()).filter(Boolean))).sort()
        : q.correctOptionId
        ? [q.correctOptionId.trim()]
        : [];
      if (multiIds.length > 0) {
        entry.correctOptionId = q.correctOptionId || multiIds[0];
        if (q.type === 'part1_multiple_choice' || multiIds.length > 1) {
          entry.correctOptionIds = multiIds;
        }
      }
    }
    if (q.type === 'part2_true_false' && q.statements) {
      const stMap: Record<string, boolean> = {};
      const stExp: Record<string, string> = {};
      q.statements.forEach((s) => {
        stMap[s.id] = !!s.correctAnswer;
        if (exam.showSolutionsAfterSubmit && s.explanation) {
          stExp[s.id] = s.explanation;
        }
      });
      entry.statements = stMap;
      if (Object.keys(stExp).length > 0) {
        entry.statementExplanations = stExp;
      }
    }
    if (q.type === 'part3_short_answer' && q.shortAnswerConfig) {
      entry.shortAnswerConfig = stripUndefinedDeep(q.shortAnswerConfig);
    }
    if (exam.showSolutionsAfterSubmit && q.explanation) {
      entry.explanation = q.explanation;
    }
    answerMap[q.id] = entry;
  });
  return answerMap;
}

export function rehydrateExamWithAnswerKeys(
  publicExam: Exam,
  answerMap: Record<string, AnswerKeyEntry>,
  includeSolutions: boolean
): Exam {
  return {
    ...publicExam,
    questions: (publicExam.questions || []).map((q) => {
      const key = answerMap[q.id];
      if (!key) return q;
      const hydrated: Question = { ...q };
      if (q.type === 'part1_single_choice' || q.type === 'part1_multiple_choice') {
        const keyIds =
          Array.isArray(key.correctOptionIds) && key.correctOptionIds.length > 0
            ? key.correctOptionIds
            : key.correctOptionId
            ? [key.correctOptionId]
            : [];
        if (key.correctOptionId || keyIds[0]) {
          hydrated.correctOptionId = key.correctOptionId || keyIds[0];
        }
        if (keyIds.length > 0) {
          if (q.type === 'part1_multiple_choice' || keyIds.length > 1) {
            hydrated.correctOptionIds = keyIds;
          }
          if (hydrated.options) {
            hydrated.options = hydrated.options.map((opt) => ({
              ...opt,
              isCorrect: keyIds.includes(opt.id),
            }));
          }
        }
      }
      if (q.type === 'part2_true_false' && hydrated.statements && key.statements) {
        hydrated.statements = hydrated.statements.map((st) => ({
          ...st,
          correctAnswer: !!key.statements?.[st.id],
          ...(includeSolutions && key.statementExplanations?.[st.id]
            ? { explanation: key.statementExplanations[st.id] }
            : {}),
        }));
      }
      if (q.type === 'part3_short_answer' && key.shortAnswerConfig) {
        hydrated.shortAnswerConfig = key.shortAnswerConfig;
      }
      if (includeSolutions && key.explanation) {
        hydrated.explanation = key.explanation;
      }
      return hydrated;
    }),
  };
}

// --- Auth Helpers ---
export function subscribeAuthState(callback: (user: FirebaseUser | null) => void): () => void {
  if (firebaseInitError || !auth || typeof onAuthStateChanged !== 'function') {
    callback(null);
    return () => {};
  }
  try {
    return onAuthStateChanged(auth, callback);
  } catch (err) {
    console.warn('Auth state subscription failed:', err);
    callback(null);
    return () => {};
  }
}

export async function signOutFromCloud(): Promise<void> {
  if (firebaseInitError) return;
  await signOut(auth);
}

// --- Cloud Exam Sync (Teacher) ---
export async function syncExamToFirestore(
  exam: Exam,
  explicitOwnerId?: string
): Promise<{ synced: boolean; reason?: string }> {
  if (firebaseInitError) {
    return { synced: false, reason: 'firebase_not_initialized' };
  }
  const user = auth?.currentUser;
  if (!user) {
    return { synced: false, reason: 'unauthenticated' };
  }

  const targetOwnerId = (explicitOwnerId || exam.ownerId || user.uid).trim();
  const normalizedCode = normalizeExamCode(exam.code);
  if (!normalizedCode || !/^[A-Z0-9-]+$/.test(normalizedCode)) {
    return { synced: false, reason: 'invalid_code' };
  }

  const nowIso = new Date().toISOString();
  const safeId = exam.id.replace(/[^a-zA-Z0-9_-]/g, '_');

  const hasExplicitAnswerPolicy = typeof exam.allowAnswerReview === 'boolean';
  const resolvedAllowAnswerReview = hasExplicitAnswerPolicy
    ? (exam.allowAnswerReview as boolean)
    : !!exam.showAnswersAfterSubmit;
  const resolvedMinScore =
    typeof exam.answerReviewMinScore === 'number' && Number.isFinite(exam.answerReviewMinScore)
      ? Math.max(0, Math.min(10, Math.round(exam.answerReviewMinScore * 100) / 100))
      : !hasExplicitAnswerPolicy && exam.showAnswersAfterSubmit === true
      ? 0
      : 8.0;
  const resolvedEnabledAt =
    typeof exam.answerReviewEnabledAt === 'string' && exam.answerReviewEnabledAt.trim()
      ? exam.answerReviewEnabledAt.trim()
      : null;
  const resolvedRequiresPassword = !!exam.requiresPassword;
  const resolvedPasswordUpdatedAt = exam.passwordUpdatedAt ?? null;

  const batch = writeBatch(db);

  // 1. Private master exam (use cache-aware getDoc to avoid redundant server read units)
  const examRef = doc(db, 'exams', safeId);
  const existingMaster = await getDoc(examRef).catch(() => null);
  const existingData = existingMaster?.exists() ? existingMaster.data() : null;
  const existingCreatedAt = existingData?.serverCreatedAt ?? null;
  const normalizedFolderId = normalizeFolderId(exam.folderId);

  const validPublicCode =
    normalizePublicExamCode(exam.publicCode) ||
    normalizePublicExamCode(existingData?.publicCode) ||
    undefined;
  const safeGrade =
    exam.grade && ['10', '11', '12', 'chuyen_hsg'].includes(String(exam.grade))
      ? exam.grade
      : '12';
  const safeTitle = (exam.title || '').trim().slice(0, 300) || 'Đề kiểm tra HQTest';
  const safeAuthorName =
    (exam.authorName || user.displayName || 'Giáo viên').trim().slice(0, 150) || 'Giáo viên';
  const safeTopic =
    typeof exam.topic === 'string' && exam.topic.trim() ? exam.topic.trim().slice(0, 64) : undefined;
  const safeOpenAt =
    typeof exam.openAt === 'string' && exam.openAt.trim() ? exam.openAt.trim().slice(0, 64) : undefined;
  const safeCloseAt =
    typeof exam.closeAt === 'string' && exam.closeAt.trim() ? exam.closeAt.trim().slice(0, 64) : undefined;
  // Chuẩn hóa mảng câu hỏi nhúng trực tiếp trong 1 document duy nhất (giữ nguyên 3 phần + công thức KaTeX + câu hỏi chùm,
  // loại bỏ trường tạm rawSourceText và chỉ lưu groupContent 1 lần ở câu đầu tiên mỗi nhóm để tiết kiệm ~75% dung lượng Firestore)
  const cleanedQuestions: Question[] = (exam.questions || []).slice(0, 200).map((q) => {
    const { rawSourceText: _dropRaw, ...rest } = q;
    return stripUndefinedDeep(rest) as Question;
  });
  const safeQuestions: Question[] = compactQuestionGroupsForFirestore(cleanedQuestions);
  const docSizeReport = estimateExamFirestoreSize({ questions: safeQuestions });
  if (docSizeReport.estimatedBytes >= FIRESTORE_DOC_LIMIT_BYTES - 8192) {
    return { synced: false, reason: 'document_too_large' };
  }
  const safeDurationMinutes = Math.max(1, Math.min(600, Math.round(Number(exam.durationMinutes) || 45)));
  const safeTotalQuestions = Math.max(0, Math.min(200, safeQuestions.length));
  const safeTotalScore = Math.max(
    0,
    Math.min(100, Number.isFinite(Number(exam.totalScore)) ? Number(exam.totalScore) : 10.0)
  );
  const safeMaxAttempts = normalizeMaxAttempts(exam.maxAttempts);
  const safeRules = exam.rules || {
    part1ScorePerQuestion: 0.25,
    part2GradingModel: 'standard_moet' as const,
    part3ScorePerQuestion: 0.25,
    totalTargetScore: 10.0,
  };
  const safeCreatedAt = (
    (typeof existingData?.createdAt === 'string' && existingData.createdAt.trim()) ||
    (typeof exam.createdAt === 'string' && exam.createdAt.trim()) ||
    nowIso
  ).slice(0, 64);

  const masterPayload = stripUndefinedDeep({
    id: safeId,
    examId: safeId,
    code: normalizedCode,
    ...(validPublicCode ? { publicCode: validPublicCode } : {}),
    title: safeTitle,
    ...(typeof exam.description === 'string' && exam.description.trim()
      ? { description: exam.description.trim().slice(0, 1000) }
      : {}),
    ...(exam.subjectId ? { subjectId: exam.subjectId.slice(0, 64) } : {}),
    ...(exam.subjectName ? { subjectName: exam.subjectName.slice(0, 120) } : {}),
    grade: safeGrade,
    ...(safeTopic ? { topic: safeTopic } : {}),
    folderId: normalizedFolderId,
    durationMinutes: safeDurationMinutes,
    totalQuestions: safeTotalQuestions,
    totalScore: safeTotalScore,
    questions: safeQuestions,
    rules: safeRules,
    shuffleQuestions: !!exam.shuffleQuestions,
    shuffleOptions: !!exam.shuffleOptions,
    isPublished: !!exam.isPublished,
    ...(safeOpenAt ? { openAt: safeOpenAt } : {}),
    ...(safeCloseAt ? { closeAt: safeCloseAt } : {}),
    maxAttempts: safeMaxAttempts,
    showScoreAfterSubmit: !!exam.showScoreAfterSubmit,
    showAnswersAfterSubmit: resolvedAllowAnswerReview,
    showSolutionsAfterSubmit: !!exam.showSolutionsAfterSubmit,
    allowReviewLater: !!exam.allowReviewLater,
    requiresPassword: resolvedRequiresPassword,
    passwordUpdatedAt: resolvedPasswordUpdatedAt,
    allowAnswerReview: resolvedAllowAnswerReview,
    answerReviewMinScore: resolvedMinScore,
    answerReviewEnabledAt: resolvedEnabledAt,
    ...(Array.isArray(exam.assignedClassCodes) && exam.assignedClassCodes.length > 0
      ? { assignedClassCodes: exam.assignedClassCodes.slice(0, 100) }
      : {}),
    ownerId: targetOwnerId,
    authorId:
      (typeof existingData?.authorId === 'string' && existingData.authorId) ||
      exam.authorId ||
      targetOwnerId,
    createdBy:
      (typeof existingData?.createdBy === 'string' && existingData.createdBy) ||
      exam.createdBy ||
      exam.authorId ||
      targetOwnerId,
    updatedBy: user.uid || targetOwnerId,
    authorName: safeAuthorName,
    ...(exam.authorSchool?.trim()
      ? { authorSchool: exam.authorSchool.trim().slice(0, 200) }
      : typeof existingData?.authorSchool === 'string' && existingData.authorSchool
      ? { authorSchool: existingData.authorSchool }
      : {}),
    ...(exam.authorDepartment?.trim()
      ? { authorDepartment: exam.authorDepartment.trim().slice(0, 150) }
      : typeof existingData?.authorDepartment === 'string' && existingData.authorDepartment
      ? { authorDepartment: existingData.authorDepartment }
      : {}),
    share_status: exam.share_status || (existingData?.share_status as Exam['share_status']) || 'private',
    ...(exam.shareRequestedAt !== undefined
      ? { shareRequestedAt: exam.shareRequestedAt }
      : existingData?.shareRequestedAt !== undefined
      ? { shareRequestedAt: existingData.shareRequestedAt }
      : {}),
    ...(exam.cityApprovedBy !== undefined
      ? { cityApprovedBy: exam.cityApprovedBy }
      : existingData?.cityApprovedBy !== undefined
      ? { cityApprovedBy: existingData.cityApprovedBy }
      : {}),
    ...(exam.cityApprovedAt !== undefined
      ? { cityApprovedAt: exam.cityApprovedAt }
      : existingData?.cityApprovedAt !== undefined
      ? { cityApprovedAt: existingData.cityApprovedAt }
      : {}),
    ...(exam.cityReviewNote !== undefined
      ? { cityReviewNote: exam.cityReviewNote }
      : existingData?.cityReviewNote !== undefined
      ? { cityReviewNote: existingData.cityReviewNote }
      : {}),
    ...(exam.clonedFromExamId
      ? { clonedFromExamId: exam.clonedFromExamId.slice(0, 128) }
      : typeof existingData?.clonedFromExamId === 'string' && existingData.clonedFromExamId
      ? { clonedFromExamId: existingData.clonedFromExamId }
      : {}),
    ...(typeof exam.cloneCount === 'number'
      ? { cloneCount: exam.cloneCount }
      : typeof existingData?.cloneCount === 'number'
      ? { cloneCount: existingData.cloneCount }
      : {}),
    createdAt: safeCreatedAt,
    updatedAt: nowIso,
  });

  batch.set(examRef, {
    ...masterPayload,
    serverCreatedAt: existingCreatedAt || serverTimestamp(),
    serverUpdatedAt: serverTimestamp(),
  });

  // 2. Public exam availability metadata (no questions, no answers, no password hashes)
  const statusPayload = stripUndefinedDeep({
    examCode: normalizedCode,
    ...(validPublicCode ? { publicCode: validPublicCode } : {}),
    examId: safeId,
    title: masterPayload.title,
    grade: masterPayload.grade,
    durationMinutes: masterPayload.durationMinutes,
    totalQuestions: masterPayload.totalQuestions,
    totalScore: masterPayload.totalScore,
    isPublished: masterPayload.isPublished,
    ...(safeOpenAt ? { openAt: safeOpenAt } : {}),
    ...(safeCloseAt ? { closeAt: safeCloseAt } : {}),
    requiresPassword: resolvedRequiresPassword,
    allowAnswerReview: resolvedAllowAnswerReview,
    answerReviewMinScore: resolvedMinScore,
    answerReviewEnabledAt: resolvedEnabledAt,
    showScoreAfterSubmit: !!exam.showScoreAfterSubmit,
    showSolutionsAfterSubmit: !!exam.showSolutionsAfterSubmit,
    maxAttempts: safeMaxAttempts,
    authorName: masterPayload.authorName,
    ownerId: targetOwnerId,
    updatedAt: nowIso,
    serverUpdatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'examStatus', normalizedCode), statusPayload);

  // 3. Sanitized public exam (when unpublished, write empty questions list so questions are wiped)
  const sanitized = sanitizeExamForStudent({
    ...exam,
    id: safeId,
    code: normalizedCode,
    title: masterPayload.title,
    grade: masterPayload.grade,
    durationMinutes: masterPayload.durationMinutes,
    totalQuestions: masterPayload.totalQuestions,
    totalScore: masterPayload.totalScore,
    rules: masterPayload.rules,
    maxAttempts: safeMaxAttempts,
    authorName: masterPayload.authorName,
    createdAt: safeCreatedAt,
    ...(validPublicCode ? { publicCode: validPublicCode } : {}),
    requiresPassword: resolvedRequiresPassword,
    passwordUpdatedAt: resolvedPasswordUpdatedAt,
    allowAnswerReview: resolvedAllowAnswerReview,
    answerReviewMinScore: resolvedMinScore,
    answerReviewEnabledAt: resolvedEnabledAt,
    showAnswersAfterSubmit: resolvedAllowAnswerReview,
  });
  const compactPublicQuestions = masterPayload.isPublished
    ? compactQuestionGroupsForFirestore(sanitized.questions)
    : [];
  const publicPayload = stripUndefinedDeep({
    ...sanitized,
    questions: compactPublicQuestions,
    ownerId: targetOwnerId,
    createdAt: safeCreatedAt,
    updatedAt: nowIso,
    serverUpdatedAt: serverTimestamp(),
  });
  // Ensure authorId is omitted on public projection
  delete (publicPayload as Record<string, unknown>).authorId;
  batch.set(doc(db, 'publicExams', normalizedCode), publicPayload);

  // 4. Separated answer keys (never readable directly by students via Firestore rules)
  const keyPayload = stripUndefinedDeep({
    examCode: normalizedCode,
    examId: safeId,
    ownerId: targetOwnerId,
    isPublished: masterPayload.isPublished,
    showAnswersAfterSubmit: resolvedAllowAnswerReview,
    showSolutionsAfterSubmit: masterPayload.showSolutionsAfterSubmit,
    allowAnswerReview: resolvedAllowAnswerReview,
    answerReviewMinScore: resolvedMinScore,
    answerReviewEnabledAt: resolvedEnabledAt,
    answerMap: extractAnswerKeyMap({ ...exam, id: safeId, code: normalizedCode }),
    updatedAt: nowIso,
    serverUpdatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'examKeys', normalizedCode), keyPayload);

  try {
    await batch.commit();
    // Xóa cache localStorage & sessionStorage khi giáo viên cập nhật đề thi mới
    clearExamLocalStorageCache({
      examId: safeId,
      examCode: normalizedCode,
      publicCode: validPublicCode,
    });
    invalidateCacheByPrefix('exam_lookup:');
    invalidateCacheByPrefix('teacher_ws:');
    invalidateCacheByPrefix('city_exams:');
    return { synced: true };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `exams/${safeId}`);
  }
}

export async function deleteExamFromFirestore(exam: Exam): Promise<void> {
  if (firebaseInitError) return;
  const user = auth?.currentUser;
  if (!user) return;

  const safeId = exam.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const normalizedCode = normalizeExamCode(exam.code);
  const batch = writeBatch(db);
  batch.delete(doc(db, 'exams', safeId));
  if (normalizedCode) {
    batch.delete(doc(db, 'examStatus', normalizedCode));
    batch.delete(doc(db, 'publicExams', normalizedCode));
    batch.delete(doc(db, 'examKeys', normalizedCode));
  }
  try {
    await batch.commit();
    // Xóa cache localStorage khi giáo viên xóa đề thi
    clearExamLocalStorageCache({
      examId: safeId,
      examCode: normalizedCode,
      publicCode: normalizePublicExamCode(exam.publicCode) || undefined,
    });
    invalidateCacheByPrefix('exam_lookup:');
    invalidateCacheByPrefix('teacher_ws:');
    invalidateCacheByPrefix('city_exams:');
    if (normalizedCode) {
      const { deleteDoc } = await import('firebase/firestore');
      await deleteDoc(doc(db, 'examSecrets', normalizedCode)).catch(() => {});
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `exams/${safeId}`);
  }
}

export async function fetchTeacherExamsFromFirestore(uid: string): Promise<Exam[]> {
  if (firebaseInitError || !uid) return [];
  try {
    const q = query(collection(db, 'exams'), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data() as Exam;
      return {
        ...data,
        questions: hydrateQuestionGroups(data.questions),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'exams');
  }
}

const SUBMISSIONS_QUERY_LIMIT = 500;

export async function fetchTeacherSubmissionsFromFirestore(
  uid: string,
  options?: { isAdmin?: boolean }
): Promise<StudentSubmission[]> {
  if (firebaseInitError || !uid) return [];
  const mapSnap = (snap: Awaited<ReturnType<typeof getDocs>>) =>
    snap.docs
      .map((d) => {
        const data = d.data() as StudentSubmission;
        return { ...data, id: data.id || d.id };
      })
      .sort((a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || ''));

  try {
    if (options?.isAdmin) {
      try {
        const allSnap = await getDocs(
          query(collection(db, 'submissions'), limit(SUBMISSIONS_QUERY_LIMIT))
        );
        return mapSnap(allSnap);
      } catch (adminErr) {
        console.warn('[HQTest Firestore] Admin full submissions query fallback to ownerId:', adminErr);
      }
    }
    const q = query(
      collection(db, 'submissions'),
      where('ownerId', '==', uid),
      limit(SUBMISSIONS_QUERY_LIMIT)
    );
    const snap = await getDocs(q);
    return mapSnap(snap);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'submissions');
  }
}

export function subscribeTeacherSubmissions(
  uid: string,
  onUpdate: (subs: StudentSubmission[]) => void,
  onError?: (err: unknown) => void,
  options?: { isAdmin?: boolean }
): Unsubscribe {
  if (firebaseInitError || !uid) {
    return () => {};
  }

  let activeUnsub: Unsubscribe | null = null;
  let disposed = false;

  const startListener = (useAllScope: boolean) => {
    const q = useAllScope
      ? query(collection(db, 'submissions'), limit(SUBMISSIONS_QUERY_LIMIT))
      : query(
          collection(db, 'submissions'),
          where('ownerId', '==', uid),
          limit(SUBMISSIONS_QUERY_LIMIT)
        );

    activeUnsub = onSnapshot(
      q,
      (snap) => {
        if (disposed) return;
        const list = snap.docs
          .map((d) => {
            const data = d.data() as StudentSubmission;
            return { ...data, id: data.id || d.id };
          })
          .sort((a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || ''));
        onUpdate(list);
      },
      (error) => {
        if (disposed) return;
        if (useAllScope) {
          console.warn(
            '[HQTest Firestore] Admin realtime submissions listener fallback to ownerId:',
            error
          );
          if (activeUnsub) {
            activeUnsub();
            activeUnsub = null;
          }
          startListener(false);
          return;
        }
        console.warn('[HQTest Firestore] Lỗi lắng nghe submissions realtime:', error);
        onError?.(error);
      }
    );
  };

  startListener(Boolean(options?.isAdmin));

  return () => {
    disposed = true;
    if (activeUnsub) {
      activeUnsub();
      activeUnsub = null;
    }
  };
}

// --- Public Student Lookup & Submission ---
export type CloudExamLookupStatus =
  | 'found'
  | 'password_required'
  | 'not_found'
  | 'not_published'
  | 'not_started'
  | 'expired'
  | 'unauthorized'
  | 'network_error'
  | 'firebase_not_initialized'
  | 'unexpected_error';

export interface CloudExamLookupResult {
  status: CloudExamLookupStatus;
  exam?: Exam;
  ownerId?: string;
  message?: string;
}

function classifyFirestoreError(error: unknown): {
  status: 'unauthorized' | 'network_error' | 'unexpected_error';
  message: string;
} {
  const errObj = error as { code?: string; message?: string } | undefined;
  const code = (errObj?.code || '').toLowerCase();
  const msg = (errObj?.message || String(error || '')).toLowerCase();

  if (code.includes('permission-denied') || code.includes('unauthenticated') || msg.includes('missing or insufficient permissions')) {
    return {
      status: 'unauthorized',
      message: 'Không đủ quyền truy cập dữ liệu bài thi này trên máy chủ. Vui lòng liên hệ giáo viên kiểm tra trạng thái mở thi.',
    };
  }

  if (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to fetch') ||
    msg.includes('timeout')
  ) {
    return {
      status: 'network_error',
      message: 'Không thể kết nối tới máy chủ Firebase (mạng yếu hoặc mất kết nối). Vui lòng kiểm tra Internet và thử lại.',
    };
  }

  return {
    status: 'unexpected_error',
    message: 'Đã xảy ra lỗi hệ thống khi tải thông tin bài thi. Vui lòng thử lại sau giây lát.',
  };
}

const inFlightExamLookups = new Map<string, Promise<CloudExamLookupResult>>();

/**
 * Re-checks live openAt/closeAt time windows on a cached exam lookup result.
 * Returns null if the cached status needs a fresh server check (e.g., exam just opened).
 */
function revalidateCachedExamLookup(cached: CloudExamLookupResult): CloudExamLookupResult | null {
  if (cached.status === 'found' && cached.exam) {
    const now = new Date();
    if (cached.exam.openAt) {
      const openTime = new Date(cached.exam.openAt);
      if (!isNaN(openTime.getTime()) && now < openTime) {
        return {
          status: 'not_started',
          exam: cached.exam,
          ownerId: cached.ownerId,
          message: `Bài thi chưa đến giờ mở phòng. Thời gian bắt đầu: ${openTime.toLocaleString('vi-VN')}`,
        };
      }
    }
    if (cached.exam.closeAt) {
      const closeTime = new Date(cached.exam.closeAt);
      if (!isNaN(closeTime.getTime()) && now > closeTime) {
        return {
          status: 'expired',
          exam: cached.exam,
          ownerId: cached.ownerId,
          message: `Bài thi đã hết thời hạn tham gia lúc: ${closeTime.toLocaleString('vi-VN')}`,
        };
      }
    }
    return cached;
  }

  if (cached.status === 'not_started' && cached.exam?.openAt) {
    const openTime = new Date(cached.exam.openAt);
    if (!isNaN(openTime.getTime()) && new Date() >= openTime) {
      // Exam has now opened — bypass cache so student gets questions immediately
      return null;
    }
    return cached;
  }

  if (cached.status === 'expired') {
    return cached;
  }

  return null;
}

/**
 * Tải đề thi công khai bằng đúng 1 lượt đọc getDoc() trên 1 document Firestore duy nhất
 * (`publicExams/{code}` chứa sẵn toàn bộ mảng `questions` 3 phần + KaTeX).
 * Ưu tiên tuyệt đối đọc từ `localStorage` (`hqtest_exam_${examId}`) trước -> 0 lượt Read khi F5/mở lại.
 */
export async function fetchPublicExamFromFirestore(
  rawCode: string,
  options?: { forceRefresh?: boolean }
): Promise<CloudExamLookupResult> {
  if (firebaseInitError) {
    return {
      status: 'firebase_not_initialized',
      message: `Dịch vụ Firestore chưa khởi tạo thành công (${firebaseInitError}). Vui lòng kiểm tra cấu hình hoặc tải lại trang.`,
    };
  }

  const normalized = normalizeExamCode(rawCode);
  const compact = normalizeExamCodeCompact(rawCode);
  const candidateCodes = Array.from(new Set([normalized, compact].filter(Boolean)));
  const authScope = auth?.currentUser?.uid || 'guest';
  const cacheKey = `exam_lookup:code:${normalized || compact}:${authScope}`;

  // Bước 1: Ưu tiên đọc từ localStorage (0 Firestore Read)
  if (!options?.forceRefresh && (normalized || compact)) {
    const localHit = getCachedExamByCode(normalized || compact, { authScope });
    if (localHit) {
      const validatedLocal = revalidateCachedExamLookup({
        status: 'found',
        exam: localHit.exam,
        ownerId: localHit.ownerId,
      });
      if (validatedLocal) return validatedLocal;
    }

    const sessionCached = getCachedValue<CloudExamLookupResult>(cacheKey);
    if (sessionCached) {
      const validated = revalidateCachedExamLookup(sessionCached);
      if (validated) return validated;
    }
  }

  const existingInFlight = inFlightExamLookups.get(cacheKey);
  if (existingInFlight) return existingInFlight;

  const task = (async (): Promise<CloudExamLookupResult> => {
    let lastNonNotFoundFailure: CloudExamLookupResult | null = null;

    for (const code of candidateCodes) {
      if (!/^[A-Z0-9-]+$/.test(code) || code.length < 2 || code.length > 32) continue;

      // Bước 2: Đọc trực tiếp 1 document `publicExams/{code}` duy nhất (chỉ 1 Read thay vì đọc rời từng câu hỏi)
      let needsStatusFallback = false;
      try {
        const publicSnap = await getDoc(doc(db, 'publicExams', code));
        if (publicSnap.exists()) {
          const pubData = publicSnap.data() as Exam & { ownerId?: string };
          const sanitizedExam = sanitizeExamForStudent({
            ...pubData,
            id: pubData.id || code,
            code: normalizeExamCode(pubData.code || code),
            maxAttempts: normalizeMaxAttempts(pubData.maxAttempts),
          });
          const strippedMetaExam: Exam = { ...sanitizedExam, questions: [] };

          if (!pubData.isPublished) {
            return {
              status: 'not_published',
              exam: strippedMetaExam,
              ownerId: pubData.ownerId,
              message: `Bài thi "${sanitizedExam.title}" (Mã: ${sanitizedExam.code}) hiện đang ở trạng thái Bản nháp hoặc đã được giáo viên đóng phòng thi.`,
            };
          }

          const now = new Date();
          if (pubData.openAt) {
            const openTime = new Date(pubData.openAt);
            if (!isNaN(openTime.getTime()) && now < openTime) {
              const notStartedRes: CloudExamLookupResult = {
                status: 'not_started',
                exam: strippedMetaExam,
                ownerId: pubData.ownerId,
                message: `Bài thi chưa đến giờ mở phòng. Thời gian bắt đầu: ${openTime.toLocaleString('vi-VN')}`,
              };
              setCachedValue(cacheKey, notStartedRes, Math.min(EXAM_LOOKUP_CACHE_TTL_MS, 5 * 60 * 1000));
              return notStartedRes;
            }
          }

          if (pubData.closeAt) {
            const closeTime = new Date(pubData.closeAt);
            if (!isNaN(closeTime.getTime()) && now > closeTime) {
              const expiredRes: CloudExamLookupResult = {
                status: 'expired',
                exam: strippedMetaExam,
                ownerId: pubData.ownerId,
                message: `Bài thi đã hết thời hạn tham gia lúc: ${closeTime.toLocaleString('vi-VN')}`,
              };
              setCachedValue(cacheKey, expiredRes, EXAM_LOOKUP_CACHE_TTL_MS);
              return expiredRes;
            }
          }

          const foundRes: CloudExamLookupResult = {
            status: 'found',
            exam: sanitizedExam,
            ownerId: pubData.ownerId,
          };
          // Lưu đề thi vào localStorage (`hqtest_exam_${examId}`) & sessionStorage để lần F5 sau tốn 0 Read
          saveExamToLocalStorageCache(sanitizedExam, {
            ownerId: pubData.ownerId,
            authScope,
          });
          setCachedValue(cacheKey, foundRes, EXAM_LOOKUP_CACHE_TTL_MS);
          return foundRes;
        }
        // Document không tồn tại tại `publicExams/{code}` -> thử mã tiếp theo (không tốn Read dư)
        continue;
      } catch (pubError) {
        const classifiedPub = classifyFirestoreError(pubError);
        if (classifiedPub.status === 'unauthorized') {
          // Rules từ chối đọc `publicExams` khi đề đang đóng (`isPublished: false`)
          // hoặc đang khóa mật khẩu (`requiresPassword: true`) -> chỉ lúc này mới fallback đọc `examStatus/{code}`
          needsStatusFallback = true;
        } else {
          console.warn('Cloud exam lookup error for code', code, pubError);
          lastNonNotFoundFailure = {
            status: classifiedPub.status,
            message: classifiedPub.message,
          };
          continue;
        }
      }

      if (!needsStatusFallback) continue;

      // Fallback cho đề đang đóng hoặc đề có mật khẩu: đọc metadata nhẹ từ `examStatus/{code}`
      try {
        const statusSnap = await getDoc(doc(db, 'examStatus', code));
        if (!statusSnap.exists()) continue;

        const statusData = statusSnap.data() as {
          examCode?: string;
          publicCode?: string;
          examId?: string;
          title?: string;
          grade?: Exam['grade'];
          durationMinutes?: number;
          totalQuestions?: number;
          totalScore?: number;
          isPublished?: boolean;
          openAt?: string;
          closeAt?: string;
          requiresPassword?: boolean;
          allowAnswerReview?: boolean;
          answerReviewMinScore?: number;
          answerReviewEnabledAt?: string | null;
          showScoreAfterSubmit?: boolean;
          showSolutionsAfterSubmit?: boolean;
          maxAttempts?: number;
          authorName?: string;
          ownerId?: string;
        };

        const recordExamCode = normalizeExamCode(statusData.examCode || code);
        if (recordExamCode !== code && normalizeExamCodeCompact(recordExamCode) !== normalizeExamCodeCompact(code)) {
          continue;
        }

        const resolvedPublicCode = normalizePublicExamCode(statusData.publicCode);
        const placeholderExam: Exam = {
          id: statusData.examId || code,
          code: recordExamCode,
          ...(resolvedPublicCode ? { publicCode: resolvedPublicCode } : {}),
          title: statusData.title || `Bài thi ${recordExamCode}`,
          grade: statusData.grade || '12',
          durationMinutes: statusData.durationMinutes || 45,
          totalQuestions: statusData.totalQuestions || 0,
          totalScore: statusData.totalScore || 10.0,
          questions: [],
          rules: {
            part1ScorePerQuestion: 0.25,
            part2GradingModel: 'standard_moet',
            part3ScorePerQuestion: 0.25,
            totalTargetScore: 10.0,
          },
          shuffleQuestions: false,
          shuffleOptions: false,
          isPublished: !!statusData.isPublished,
          openAt: statusData.openAt,
          closeAt: statusData.closeAt,
          maxAttempts: normalizeMaxAttempts(statusData.maxAttempts),
          showScoreAfterSubmit:
            typeof statusData.showScoreAfterSubmit === 'boolean' ? statusData.showScoreAfterSubmit : true,
          showAnswersAfterSubmit:
            typeof statusData.allowAnswerReview === 'boolean' ? statusData.allowAnswerReview : false,
          showSolutionsAfterSubmit: !!statusData.showSolutionsAfterSubmit,
          allowReviewLater: false,
          requiresPassword: !!statusData.requiresPassword,
          ...(typeof statusData.allowAnswerReview === 'boolean'
            ? { allowAnswerReview: statusData.allowAnswerReview }
            : {}),
          ...(typeof statusData.answerReviewMinScore === 'number'
            ? { answerReviewMinScore: statusData.answerReviewMinScore }
            : {}),
          ...(statusData.answerReviewEnabledAt !== undefined
            ? { answerReviewEnabledAt: statusData.answerReviewEnabledAt }
            : {}),
          authorId: '',
          authorName: statusData.authorName || 'Giáo viên',
          createdAt: '',
          updatedAt: '',
        };

        if (!statusData.isPublished) {
          return {
            status: 'not_published',
            exam: placeholderExam,
            ownerId: statusData.ownerId,
            message: `Bài thi "${placeholderExam.title}" (Mã: ${placeholderExam.code}) hiện đang ở trạng thái Bản nháp hoặc đã được giáo viên đóng phòng thi.`,
          };
        }

        const now = new Date();
        if (statusData.openAt) {
          const openTime = new Date(statusData.openAt);
          if (!isNaN(openTime.getTime()) && now < openTime) {
            const notStartedRes: CloudExamLookupResult = {
              status: 'not_started',
              exam: placeholderExam,
              ownerId: statusData.ownerId,
              message: `Bài thi chưa đến giờ mở phòng. Thời gian bắt đầu: ${openTime.toLocaleString('vi-VN')}`,
            };
            setCachedValue(cacheKey, notStartedRes, Math.min(EXAM_LOOKUP_CACHE_TTL_MS, 5 * 60 * 1000));
            return notStartedRes;
          }
        }

        if (statusData.closeAt) {
          const closeTime = new Date(statusData.closeAt);
          if (!isNaN(closeTime.getTime()) && now > closeTime) {
            const expiredRes: CloudExamLookupResult = {
              status: 'expired',
              exam: placeholderExam,
              ownerId: statusData.ownerId,
              message: `Bài thi đã hết thời hạn tham gia lúc: ${closeTime.toLocaleString('vi-VN')}`,
            };
            setCachedValue(cacheKey, expiredRes, EXAM_LOOKUP_CACHE_TTL_MS);
            return expiredRes;
          }
        }

        // Đề có mật khẩu: kiểm tra quyền đã mở khóa trên server hoặc yêu cầu nhập mật khẩu
        if (statusData.requiresPassword === true) {
          if (auth?.currentUser) {
            const { accessExamQuestionsOnServer } = await import('./examSecurityApi');
            const accessRes = await accessExamQuestionsOnServer(recordExamCode);
            if (accessRes.authorized && accessRes.exam) {
              const sanitizedUnlocked = sanitizeExamForStudent(accessRes.exam);
              const unlockedRes: CloudExamLookupResult = {
                status: 'found',
                exam: sanitizedUnlocked,
                ownerId: accessRes.exam.ownerId || statusData.ownerId,
              };
              saveExamToLocalStorageCache(sanitizedUnlocked, {
                ownerId: unlockedRes.ownerId,
                authScope,
              });
              setCachedValue(cacheKey, unlockedRes, EXAM_LOOKUP_CACHE_TTL_MS);
              return unlockedRes;
            }
            if (accessRes.status === 'not_published' || accessRes.status === 'not_started' || accessRes.status === 'expired') {
              return {
                status: accessRes.status,
                exam: placeholderExam,
                ownerId: statusData.ownerId,
                message: accessRes.error,
              };
            }
          }
          return {
            status: 'password_required',
            exam: placeholderExam,
            ownerId: statusData.ownerId,
            message: `Bài thi "${placeholderExam.title}" được bảo vệ bằng mật khẩu. Vui lòng nhập mật khẩu đề thi do giáo viên cung cấp.`,
          };
        }

        return {
          status: 'unauthorized',
          exam: placeholderExam,
          ownerId: statusData.ownerId,
          message: 'Không đủ quyền truy cập dữ liệu bài thi này trên máy chủ. Vui lòng liên hệ giáo viên kiểm tra trạng thái mở thi.',
        };
      } catch (error) {
        console.warn('Cloud exam status fallback error for code', code, error);
        const classified = classifyFirestoreError(error);
        lastNonNotFoundFailure = {
          status: classified.status,
          message: classified.message,
        };
      }
    }

    if (lastNonNotFoundFailure) {
      return lastNonNotFoundFailure;
    }

    return { status: 'not_found' };
  })().finally(() => {
    inFlightExamLookups.delete(cacheKey);
  });

  inFlightExamLookups.set(cacheKey, task);
  return task;
}

/**
 * Tra cứu đề thi qua link rút gọn (`/${publicCode}`) tối ưu chỉ 1 Read duy nhất:
 * 1. Đọc từ `localStorage` trước (0 Read).
 * 2. Thử đọc thẳng 1 document `publicExams/{publicCode}` (1 Read với mã thống nhất 6 ký tự).
 * 3. Chỉ fallback qua `examLinks/{publicCode}` nếu là đề cũ có `publicCode !== examCode`.
 */
export async function fetchPublicExamByPublicCode(
  rawPublicCode: string,
  options?: { forceRefresh?: boolean }
): Promise<CloudExamLookupResult> {
  if (firebaseInitError) {
    return {
      status: 'firebase_not_initialized',
      message: `Dịch vụ Firestore chưa khởi tạo thành công (${firebaseInitError}). Vui lòng kiểm tra cấu hình hoặc tải lại trang.`,
    };
  }

  const cleanPublicCode = normalizePublicExamCode(rawPublicCode);
  if (!cleanPublicCode) {
    return {
      status: 'not_found',
      message: 'Đường dẫn đề thi không hợp lệ hoặc không tồn tại',
    };
  }

  const authScope = auth?.currentUser?.uid || 'guest';
  const cacheKey = `exam_lookup:pub:${cleanPublicCode}:${authScope}`;

  // Bước 1: Ưu tiên đọc từ localStorage (0 Firestore Read)
  if (!options?.forceRefresh) {
    const localHit = getCachedExamByCode(cleanPublicCode, { authScope });
    if (localHit) {
      const validatedLocal = revalidateCachedExamLookup({
        status: 'found',
        exam: { ...localHit.exam, publicCode: cleanPublicCode },
        ownerId: localHit.ownerId,
      });
      if (validatedLocal) return validatedLocal;
    }

    const sessionCached = getCachedValue<CloudExamLookupResult>(cacheKey);
    if (sessionCached) {
      const validated = revalidateCachedExamLookup(sessionCached);
      if (validated) return validated;
    }
  }

  const existingInFlight = inFlightExamLookups.get(cacheKey);
  if (existingInFlight) return existingInFlight;

  const task = (async (): Promise<CloudExamLookupResult> => {
    try {
      // Bước 2: Đọc thẳng 1 document duy nhất tại `publicExams/{cleanPublicCode}` (1 Read)
      const directRes = await fetchPublicExamFromFirestore(cleanPublicCode, options);
      if (directRes.status !== 'not_found') {
        const directFinal: CloudExamLookupResult = {
          ...directRes,
          exam: directRes.exam ? { ...directRes.exam, publicCode: cleanPublicCode } : undefined,
          ...(directRes.status === 'not_published' ? { message: 'Đề thi hiện không còn khả dụng' } : {}),
        };
        if (directFinal.status === 'found' && directFinal.exam) {
          saveExamToLocalStorageCache(directFinal.exam, {
            ownerId: directFinal.ownerId,
            authScope,
          });
          setCachedValue(cacheKey, directFinal, EXAM_LOOKUP_CACHE_TTL_MS);
        } else if (directFinal.status === 'expired') {
          setCachedValue(cacheKey, directFinal, EXAM_LOOKUP_CACHE_TTL_MS);
        } else if (directFinal.status === 'not_started') {
          setCachedValue(cacheKey, directFinal, Math.min(EXAM_LOOKUP_CACHE_TTL_MS, 5 * 60 * 1000));
        }
        return directFinal;
      }

      // Bước 3: Fallback cho đề cũ có mã link riêng biệt trong `examLinks/{cleanPublicCode}`
      const linkSnap = await getDoc(doc(db, 'examLinks', cleanPublicCode));
      if (!linkSnap.exists()) {
        return {
          status: 'not_found',
          message: 'Đường dẫn đề thi không hợp lệ hoặc không tồn tại',
        };
      }

      const linkData = linkSnap.data() as {
        examId?: string;
        examCode?: string;
        ownerId?: string;
        isActive?: boolean;
      };

      if (linkData.isActive === false) {
        return {
          status: 'not_published',
          ownerId: linkData.ownerId,
          message: 'Đề thi hiện không còn khả dụng',
        };
      }

      const targetExamCode = normalizeExamCode(linkData.examCode || '');
      if (!targetExamCode) {
        return {
          status: 'not_found',
          message: 'Đường dẫn đề thi không hợp lệ hoặc không tồn tại',
        };
      }

      const res = await fetchPublicExamFromFirestore(targetExamCode, options);
      if (res.status === 'not_found') {
        return {
          status: 'not_found',
          message: 'Đề thi đã bị xóa hoặc không còn khả dụng.',
        };
      }

      if (res.status === 'not_published') {
        return {
          ...res,
          exam: res.exam ? { ...res.exam, publicCode: cleanPublicCode } : undefined,
          status: 'not_published',
          message: 'Đề thi hiện không còn khả dụng',
        };
      }

      const finalResult: CloudExamLookupResult = {
        ...res,
        exam: res.exam ? { ...res.exam, publicCode: cleanPublicCode } : undefined,
      };
      if (finalResult.status === 'found' && finalResult.exam) {
        saveExamToLocalStorageCache(finalResult.exam, {
          ownerId: finalResult.ownerId,
          authScope,
        });
        setCachedValue(cacheKey, finalResult, EXAM_LOOKUP_CACHE_TTL_MS);
      } else if (finalResult.status === 'expired') {
        setCachedValue(cacheKey, finalResult, EXAM_LOOKUP_CACHE_TTL_MS);
      } else if (finalResult.status === 'not_started') {
        setCachedValue(cacheKey, finalResult, Math.min(EXAM_LOOKUP_CACHE_TTL_MS, 5 * 60 * 1000));
      }
      return finalResult;
    } catch (error) {
      console.warn('Cloud exam lookup error for publicCode', cleanPublicCode, error);
      const classified = classifyFirestoreError(error);
      return {
        status: classified.status,
        message: classified.message,
      };
    }
  })().finally(() => {
    inFlightExamLookups.delete(cacheKey);
  });

  inFlightExamLookups.set(cacheKey, task);
  return task;
}

export async function fetchAllowedAnswerKeysAfterSubmit(
  examCode: string
): Promise<{ answerMap: Record<string, AnswerKeyEntry>; showSolutionsAfterSubmit: boolean } | null> {
  if (firebaseInitError) return null;
  const code = normalizeExamCode(examCode);
  if (!code) return null;
  try {
    const snap = await getDoc(doc(db, 'examKeys', code));
    if (!snap.exists()) return null;
    const data = snap.data() as {
      showAnswersAfterSubmit: boolean;
      showSolutionsAfterSubmit: boolean;
      answerMap: Record<string, AnswerKeyEntry>;
    };
    if (!data.showAnswersAfterSubmit) return null;
    return {
      answerMap: data.answerMap || {},
      showSolutionsAfterSubmit: !!data.showSolutionsAfterSubmit,
    };
  } catch {
    // Expected PERMISSION_DENIED when showAnswersAfterSubmit == false
    return null;
  }
}

export async function saveSubmissionToFirestore(
  submission: StudentSubmission,
  ownerId: string
): Promise<boolean> {
  if (firebaseInitError || !ownerId) return false;
  const safeSubId = submission.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const code = normalizeExamCode(submission.examCode);

  const payload = stripUndefinedDeep({
    id: safeSubId,
    examId: submission.examId.replace(/[^a-zA-Z0-9_-]/g, '_'),
    examTitle: (submission.examTitle || 'Bài thi HQTest').slice(0, 300),
    examCode: code,
    ...(submission.attemptId ? { attemptId: submission.attemptId.slice(0, 128) } : {}),
    ...(normalizePublicExamCode(submission.publicCode)
      ? { publicCode: normalizePublicExamCode(submission.publicCode) }
      : {}),
    ...(submission.variantCode ? { variantCode: submission.variantCode } : {}),
    ownerId,
    studentId: (submission.studentId || safeSubId).slice(0, 128),
    studentName: (submission.studentName || 'Thí sinh').slice(0, 120),
    studentClass: (submission.studentClass || 'Chưa rõ lớp').slice(0, 80),
    startedAt: submission.startedAt,
    submittedAt: submission.submittedAt,
    durationSeconds: Math.max(0, submission.durationSeconds || 1),
    answers: submission.answers || {},
    part1Score: submission.part1Score || 0,
    part2Score: submission.part2Score || 0,
    part3Score: submission.part3Score || 0,
    totalScore: submission.totalScore || 0,
    maxPossibleScore: submission.maxPossibleScore || 10.0,
    ...(typeof submission.totalQuestions === 'number' ? { totalQuestions: submission.totalQuestions } : {}),
    correctQuestionsCount: submission.correctQuestionsCount || 0,
    ...(typeof submission.wrongQuestionsCount === 'number'
      ? { wrongQuestionsCount: submission.wrongQuestionsCount }
      : {}),
    ...(typeof submission.unansweredQuestionsCount === 'number'
      ? { unansweredQuestionsCount: submission.unansweredQuestionsCount }
      : {}),
    ...(submission.tabSwitchesCount !== undefined ? { tabSwitchesCount: submission.tabSwitchesCount } : {}),
    ...(submission.examVersionUpdatedAt ? { examVersionUpdatedAt: submission.examVersionUpdatedAt } : {}),
    ...(typeof submission.hasSubmissionSnapshot === 'boolean'
      ? { hasSubmissionSnapshot: submission.hasSubmissionSnapshot }
      : {}),
    status: submission.status || 'completed',
    createdAt: serverTimestamp(),
  });

  try {
    await setDoc(doc(db, 'submissions', safeSubId), payload);
    invalidateCacheByPrefix('student_ws:');
    invalidateCacheByPrefix('teacher_ws:');
    return true;
  } catch (error) {
    console.warn('Could not persist submission to Firestore:', error);
    return false;
  }
}

export async function saveSubmissionSnapshotToFirestore(
  snapshot: SubmissionSnapshotRecord
): Promise<boolean> {
  if (firebaseInitError || !snapshot.submissionId || !snapshot.ownerId) return false;
  const safeSubId = snapshot.submissionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const payload = stripUndefinedDeep({
    ...snapshot,
    id: safeSubId,
    submissionId: safeSubId,
    serverCapturedAt: serverTimestamp(),
  });
  try {
    await setDoc(doc(db, 'submissionSnapshots', safeSubId), payload);
    setCachedValue(`sub_snapshot:${safeSubId}`, snapshot, EXAM_LOOKUP_CACHE_TTL_MS);
    return true;
  } catch (error) {
    console.warn('Could not persist submissionSnapshot to Firestore:', error);
    return false;
  }
}

export async function fetchSubmissionSnapshotFromFirestore(
  submissionId: string
): Promise<SubmissionSnapshotRecord | null> {
  if (firebaseInitError || !submissionId) return null;
  const safeSubId = submissionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cacheKey = `sub_snapshot:${safeSubId}`;
  const cached = getCachedValue<SubmissionSnapshotRecord>(cacheKey);
  if (cached) return cached;
  try {
    const snap = await getDoc(doc(db, 'submissionSnapshots', safeSubId));
    if (!snap.exists()) return null;
    const record = snap.data() as SubmissionSnapshotRecord;
    setCachedValue(cacheKey, record, EXAM_LOOKUP_CACHE_TTL_MS);
    return record;
  } catch (error) {
    console.warn('Could not fetch submissionSnapshot from Firestore:', error);
    return null;
  }
}

export async function fetchStudentSubmissionsFromFirestore(
  studentUid: string
): Promise<StudentSubmission[]> {
  if (firebaseInitError || !studentUid) return [];
  try {
    const q = query(
      collection(db, 'submissions'),
      where('studentId', '==', studentUid),
      limit(SUBMISSIONS_QUERY_LIMIT)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as StudentSubmission;
        return { ...data, id: data.id || d.id };
      })
      .sort((a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || ''));
  } catch (error) {
    console.warn('Could not fetch student submissions from Firestore:', error);
    return [];
  }
}
