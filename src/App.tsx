/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  User,
  UserRole,
  Question,
  Exam,
  Folder,
  SubjectItem,
  StudentSubmission,
  ChemGrade,
  Classroom,
  ClassEnrollment,
  HubLearningProfile,
  UploadRecord,
  ExamAnswerReviewCheck,
  AiLearningPathRecord,
} from './types';
import { StorageService } from './services/storage';
import { Header, WorkspaceFooter, type HeaderNotificationItem } from './components/common/Header';
import { WorkspaceSidebar } from './components/common/WorkspaceSidebar';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { NavigationConfirmDialog } from './components/common/NavigationConfirmDialog';
import { SystemDesignModal } from './components/docs/SystemDesignModal';
import { UserGuideView } from './components/docs/UserGuideView';
import { APP_CONFIG } from './constants/brand';
import {
  useModalBack,
  useNavigationGuard,
  useTabWithHistory,
} from './hooks/useNavigationHistory';
import {
  DEFAULT_SUBJECT_ID,
  DEFAULT_SUBJECT_NAME,
  mergeSubjectsList,
  normalizeQuestionGrade,
} from './constants/subjects';
import {
  extractExamEntryFromLocation,
  ExamUrlEntry,
  isValidPublicExamCode,
  normalizePublicExamCode,
  normalizeExamCode,
} from './utils/urlHelper';
import {
  syncExamToFirestore,
  deleteExamFromFirestore,
  fetchTeacherSubmissionsFromFirestore,
  fetchStudentSubmissionsFromFirestore,
  subscribeTeacherSubmissions,
  sanitizeExamForStudent,
} from './services/firebase';
import {
  submitAndGradeExamOnServer,
  evaluateLocalAnswerReviewPolicy,
  allocateExamPublicCodeOnServer,
  syncExamLinkStatusOnServer,
} from './services/examSecurityApi';
import {
  fetchTeacherWorkspaceFromFirestore,
  fetchStudentWorkspaceFromFirestore,
  saveQuestionToFirestore,
  saveQuestionsBatchToFirestore,
  updateQuestionCityShareInFirestore,
  deleteQuestionFromFirestore,
  deleteQuestionsBatchFromFirestore,
  saveFolderToFirestore,
  createFolderInFirestore,
  updateFolderInFirestore,
  deleteFolderAndReparentInFirestore,
  moveExamToFolderInFirestore,
  saveSubjectToFirestore,
  saveUploadRecordToFirestore,
  saveClassroomToFirestore,
  deleteClassroomFromFirestore,
  removeStudentEnrollmentFromFirestore,
} from './services/workspaceService';
import {
  awardPlaygroundRewardToHubProfile,
  fetchStudentHubProfilesByUid,
  importClassRosterFromExcelToHub,
  linkStudentUidToHubProfile,
  mapHubProfileToEnrollment,
  recordExamResultToHubProfile,
  saveHubStudentProfile,
  sortHubProfilesByStt,
} from './services/hubService';
import type { ParsedRosterRow } from './services/classRosterExcelService';
import { canMoveFolder, normalizeFolderId } from './utils/folderTree';
import { joinClassByCode } from './services/authService';
import { gradeSubmission } from './utils/gradingEngine';
import { doesSubmissionMatchExam } from './utils/submissionMatcher';
import {
  getStudentExamAttemptSummary,
  normalizeMaxAttempts,
} from './utils/examAttempts';
import {
  clearExamLocalStorageCache,
  saveExamToLocalStorageCache,
} from './utils/examLocalCache';
import { useAuth } from './contexts/AuthContext';

const PENDING_CLOUD_SUBMIT_STORAGE_KEY = 'hqtest_pending_cloud_submit_v1';

// Auth Components
import { AuthPortal } from './components/auth/AuthPortal';
import { ProtectedRoute } from './components/auth/ProtectedRoute';

// Teacher Components
import { TeacherDashboard } from './components/teacher/TeacherDashboard';
import { ExamUploader } from './components/teacher/ExamUploader';
import { QuestionBank } from './components/teacher/QuestionBank';
import { ExamCreator } from './components/teacher/ExamCreator';
import { ExamManager } from './components/teacher/ExamManager';
import { ExamResults } from './components/teacher/ExamResults';
import { TeacherSubmissionReviewPage } from './components/teacher/TeacherSubmissionReviewPage';
import { ClassManager } from './components/teacher/ClassManager';
import { SystemSettingsView } from './components/teacher/SystemSettingsView';
import { ShuffleExamTab } from './components/teacher/ShuffleExamTab';
import { CityExamRepository } from './components/teacher/CityExamRepository';

// Student Components
import { StudentHome, StudentAssignedExamItem } from './components/student/StudentHome';
import { ExamTaker } from './components/student/ExamTaker';
import { ExamResultView } from './components/student/ExamResultView';
import { ExamJoinLanding, ExamLandingStatus } from './components/student/ExamJoinLanding';

// Admin Components
import { AdminDashboard } from './components/admin/AdminDashboard';
import { CurriculumCatalogManager } from './components/admin/CurriculumCatalogManager';
import {
  isSuperAdminRole,
  isSuperAdminUser,
  isTeacherOrAdminRole,
} from './constants/superAdmin';

const TEACHER_ALLOWED_TABS = new Set<string>([
  'dashboard',
  'upload_exam',
  'shuffle_exam',
  'question_bank',
  'city_exam_bank',
  'folder_manager',
  'create_exam',
  'exam_manager',
  'online_exams',
  'class_manager',
  'exam_results',
  'teacher_submission_review',
  'user_guide',
  'system_settings',
]);

const SUPER_ADMIN_ONLY_TABS = new Set<string>([
  'admin_dashboard',
  'admin_users',
  'admin_curriculum',
  'city_admin_panel',
]);

const STUDENT_ALLOWED_TABS = new Set<string>(['student_home']);

function isTabAllowedForRole(tab: string, role: UserRole): boolean {
  if (role === 'student') return STUDENT_ALLOWED_TABS.has(tab);
  if (isSuperAdminRole(role)) {
    return TEACHER_ALLOWED_TABS.has(tab) || SUPER_ADMIN_ONLY_TABS.has(tab);
  }
  return TEACHER_ALLOWED_TABS.has(tab);
}

function getDefaultTabForRole(role: UserRole): string {
  if (role === 'student') return 'student_home';
  if (isSuperAdminRole(role)) return 'admin_dashboard';
  return 'dashboard';
}

export default function App() {
  const {
    authState,
    userProfile,
    isAdminClaimVerified,
    postSyncNotice,
    clearPostSyncNotice,
    refreshProfile,
    setLocalUpdatedProfile,
    logout,
  } = useAuth();

  const [initialDirectEntry] = useState<ExamUrlEntry | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      return extractExamEntryFromLocation(window.location);
    } catch {
      return null;
    }
  });

  // Track whether the initial URL explicitly specified ?tab=... (so reloads preserve that tab)
  const initialExplicitTabRef = useRef<string | null>(
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('tab')?.trim() || null
      : null
  );

  // Guest direct-link exam access (/583921, /c/:code, or ?examCode=...)
  const [guestExamMode, setGuestExamMode] = useState<boolean>(() => Boolean(initialDirectEntry));
  const { activeTab, setActiveTab, navigateBackOrTab } = useTabWithHistory({
    defaultTab: initialDirectEntry ? 'exam_landing' : 'dashboard',
    preserveUrlTabs: ['exam_landing', 'take_exam'],
  });
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isSystemDocsOpen, setIsSystemDocsOpen] = useState(false);
  const [autoOpenShareExamId, setAutoOpenShareExamId] = useState<string | null>(null);
  const backfillingUidRef = useRef<string | null>(null);

  // Close mobile sidebar drawer on browser/phone Back gesture
  useModalBack({
    isOpen: isMobileSidebarOpen,
    modalId: 'mobile-sidebar-drawer',
    onClose: () => setIsMobileSidebarOpen(false),
  });

  // Scoped Workspace State (Strict UID isolation)
  const [questions, setQuestions] = useState<Question[]>([]);
  const [exams, setExams] = useState<Exam[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [customSubjects, setCustomSubjects] = useState<SubjectItem[]>([]);
  const [submissions, setSubmissions] = useState<StudentSubmission[]>([]);
  const [classes, setClasses] = useState<Classroom[]>([]);
  const [enrollments, setEnrollments] = useState<ClassEnrollment[]>([]);
  const [assignedExams, setAssignedExams] = useState<StudentAssignedExamItem[]>([]);
  const [studentHubProfiles, setStudentHubProfiles] = useState<HubLearningProfile[]>([]);
  const [lastHubSyncNotice, setLastHubSyncNotice] = useState<string | null>(null);
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState(false);
  const [isSeedingSamples, setIsSeedingSamples] = useState(false);

  const mergedSubjects = useMemo(() => mergeSubjectsList(customSubjects), [customSubjects]);

  // Interactive flow state
  const [activeExamForTaking, setActiveExamForTaking] = useState<Exam | null>(null);
  const [activeExamOwnerId, setActiveExamOwnerId] = useState<string | undefined>(undefined);
  const [activeStudentName, setActiveStudentName] = useState<string>('');
  const [activeStudentClass, setActiveStudentClass] = useState<string>('');
  const [reviewSubmission, setReviewSubmission] = useState<StudentSubmission | null>(null);
  const [reviewExamOverride, setReviewExamOverride] = useState<Exam | undefined>(undefined);
  const [reviewAnswerCheck, setReviewAnswerCheck] = useState<ExamAnswerReviewCheck | null>(null);
  const [reviewIsTeacherPreview, setReviewIsTeacherPreview] = useState<boolean>(false);
  const [pendingExamEntryAfterAuth, setPendingExamEntryAfterAuth] = useState<ExamUrlEntry | null>(null);
  const [selectedExamIdForResults, setSelectedExamIdForResults] = useState<string | null>(null);
  const [reviewingSubmissionForTeacher, setReviewingSubmissionForTeacher] = useState<StudentSubmission | null>(null);
  const [isRefreshingSubmissions, setIsRefreshingSubmissions] = useState(false);
  const [lastSubmissionsSyncAt, setLastSubmissionsSyncAt] = useState<string | null>(null);
  const [submissionsSyncError, setSubmissionsSyncError] = useState<string | null>(null);
  const [submitSyncError, setSubmitSyncError] = useState<string | null>(null);
  const [isRetryingSubmit, setIsRetryingSubmit] = useState(false);
  const [pendingCloudSubmitPayload, setPendingCloudSubmitPayload] = useState<{
    exam: Exam;
    rawSubmission: StudentSubmission;
    ownerId: string;
  } | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(PENDING_CLOUD_SUBMIT_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  // Preload questions & folder target for ExamCreator + persistent active folder explorer state
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [creatorInitialQuestions, setCreatorInitialQuestions] = useState<Question[]>([]);
  const [creatorInitialTitle, setCreatorInitialTitle] = useState<string>('');
  const [creatorInitialGrade, setCreatorInitialGrade] = useState<ChemGrade>('12');
  const [creatorInitialFolderId, setCreatorInitialFolderId] = useState<string | null>(null);

  // Direct Join via link/QR state
  const [directJoinExam, setDirectJoinExam] = useState<Exam | null>(null);
  const [directJoinOwnerId, setDirectJoinOwnerId] = useState<string | undefined>(undefined);
  const [directJoinCode, setDirectJoinCode] = useState<string>(() =>
    initialDirectEntry
      ? initialDirectEntry.kind === 'examCode'
        ? normalizeExamCode(initialDirectEntry.value)
        : initialDirectEntry.value
      : ''
  );
  const [directJoinEntryKind, setDirectJoinEntryKind] = useState<ExamUrlEntry['kind']>(() =>
    initialDirectEntry ? initialDirectEntry.kind : 'examCode'
  );
  const [directJoinStatus, setDirectJoinStatus] = useState<ExamLandingStatus>(() =>
    initialDirectEntry ? 'loading' : 'found'
  );
  const [directJoinMessage, setDirectJoinMessage] = useState<string | undefined>(undefined);
  // Chặn gọi lặp lookup cùng 1 mã đề thi (tránh dư thừa Firestore Read khi effect/route kích hoạt lại)
  const directLookupInFlightRef = useRef<string | null>(null);
  const lastLoadedDirectExamKeyRef = useRef<string | null>(null);

  const activeUid = userProfile?.uid || userProfile?.id || '';
  const activeUserRole = userProfile?.role;
  const isTeacherOrAdmin = isTeacherOrAdminRole(activeUserRole);
  const isAdminScope = isSuperAdminUser(userProfile);
  const isLiveMonitoringTab = activeTab === 'exam_results';

  const userProfileRef = useRef<User | null>(userProfile);
  userProfileRef.current = userProfile;
  const hydratedUidRef = useRef<string | null>(null);
  const fetchedStudentSubsUidRef = useRef<string | null>(null);

  // Protect ongoing exam session from accidental Back button / swipe exit
  useNavigationGuard(
    activeTab === 'take_exam' && Boolean(activeExamForTaking),
    'Bạn đang trong phiên làm bài thi. Nếu quay lại ngay bây giờ, bài làm chưa nộp sẽ bị hủy. Bạn có chắc chắn muốn quay lại không?'
  );

  const resetWorkspaceMemoryState = useCallback(() => {
    setQuestions([]);
    setExams([]);
    setFolders([]);
    setCustomSubjects([]);
    setSubmissions([]);
    setClasses([]);
    setEnrollments([]);
    setAssignedExams([]);
    setSelectedExamIdForResults(null);
    setReviewingSubmissionForTeacher(null);
    setCurrentFolderId(null);
    setCreatorInitialFolderId(null);
    setStudentHubProfiles([]);
    setLastHubSyncNotice(null);
  }, []);

  // Load workspace when authenticated user changes
  const hydrateAuthenticatedWorkspace = useCallback(async (user: User) => {
    const uid = user.uid || user.id;
    if (!uid) return;

    StorageService.setActiveWorkspaceUid(uid);
    setQuestions(StorageService.getQuestions(uid));
    setExams(StorageService.getExams(uid));
    setFolders(StorageService.getFolders(uid));
    setCustomSubjects(StorageService.getSubjects(uid));
    setSubmissions(StorageService.getSubmissions(undefined, uid));

    setIsLoadingWorkspace(true);
    try {
      if (isTeacherOrAdminRole(user.role)) {
        const ws = await fetchTeacherWorkspaceFromFirestore(uid, user.email, {
          isAdmin: isSuperAdminUser(user),
        });
        setQuestions(ws.questions);
        setFolders(ws.folders);
        setCustomSubjects(ws.subjects || []);
        setExams(ws.exams);
        setSubmissions(ws.submissions);
        setLastSubmissionsSyncAt(new Date().toISOString());
        setSubmissionsSyncError(null);
        setClasses(ws.classes);
        setEnrollments(ws.enrollments);

        StorageService.saveQuestions(ws.questions, uid);
        StorageService.saveFolders(ws.folders, uid);
        StorageService.saveSubjects(ws.subjects || [], uid);
        StorageService.saveExams(ws.exams, uid);
        StorageService.saveSubmissions(ws.submissions, uid);

        // One-time background backfill: permanently assign a unique 6-char publicCode to legacy exams
        const missingPublicCodes = ws.exams.filter((ex) => !normalizePublicExamCode(ex.publicCode));
        if (missingPublicCodes.length > 0 && backfillingUidRef.current !== uid) {
          backfillingUidRef.current = uid;
          void (async () => {
            try {
              const allocatedMap = new Map<string, string>();
              for (const legacyExam of missingPublicCodes) {
                const res = await allocateExamPublicCodeOnServer({
                  examId: legacyExam.id,
                  examCode: legacyExam.code,
                  isPublished: legacyExam.isPublished,
                });
                if (res.ok && res.publicCode) {
                  allocatedMap.set(legacyExam.id, res.publicCode);
                }
              }
              if (allocatedMap.size > 0) {
                setExams((prev) => {
                  const next = prev.map((item) => {
                    const assigned = allocatedMap.get(item.id);
                    return assigned && !normalizePublicExamCode(item.publicCode)
                      ? { ...item, publicCode: assigned }
                      : item;
                  });
                  StorageService.saveExams(next, uid);
                  return next;
                });
              }
            } catch (err) {
              console.warn('[HQTest] Backfill publicCode notice:', err);
            } finally {
              if (backfillingUidRef.current === uid) {
                backfillingUidRef.current = null;
              }
            }
          })();
        }
      } else if (user.role === 'student') {
        const sws = await fetchStudentWorkspaceFromFirestore(uid, user.email);
        setEnrollments(sws.enrollments);
        setAssignedExams(sws.assignedExams);
        setSubmissions(sws.submissions);
        setStudentHubProfiles(sws.hubProfiles || []);
        StorageService.saveSubmissions(sws.submissions, uid);

        if (
          sws.hubLinkMatch?.matched &&
          sws.hubLinkMatch.classCode &&
          (!user.hubSynced ||
            user.hubClassCode !== sws.hubLinkMatch.classCode ||
            (sws.hubLinkMatch.studentCode && user.hubStudentCode !== sws.hubLinkMatch.studentCode) ||
            user.className !== sws.hubLinkMatch.classCode)
        ) {
          const preservedManual =
            user.manualClassName ||
            (user.className && user.className !== sws.hubLinkMatch.classCode
              ? user.className
              : undefined);
          setLocalUpdatedProfile({
            ...user,
            className: sws.hubLinkMatch.classCode,
            ...(preservedManual ? { manualClassName: preservedManual } : {}),
            hubClassCode: sws.hubLinkMatch.classCode,
            hubClassName: sws.hubLinkMatch.className || user.hubClassName,
            hubStudentCode: sws.hubLinkMatch.studentCode || user.hubStudentCode,
            hubSynced: true,
            hubSyncedAt: new Date().toISOString(),
            hubProfileDocId: sws.hubLinkMatch.hubDocId || user.hubProfileDocId,
          });
        }
      }
    } catch (err) {
      console.warn('[HQTest Workspace] Could not sync remote workspace:', err);
    } finally {
      setIsLoadingWorkspace(false);
    }
  }, [setLocalUpdatedProfile]);

  // Hydrate workspace from Firestore ONCE per authenticated UID (never re-trigger on tab/profile updates)
  useEffect(() => {
    if (authState === 'authenticated' && activeUid && userProfileRef.current) {
      if (hydratedUidRef.current !== activeUid) {
        hydratedUidRef.current = activeUid;
        void hydrateAuthenticatedWorkspace(userProfileRef.current);
      }
    } else if (
      authState === 'unauthenticated' ||
      authState === 'locked' ||
      authState === 'rejected' ||
      authState === 'pending_approval'
    ) {
      hydratedUidRef.current = null;
      fetchedStudentSubsUidRef.current = null;
      resetWorkspaceMemoryState();
    }
  }, [authState, activeUid, hydrateAuthenticatedWorkspace, resetWorkspaceMemoryState]);

  // Keep active tab aligned with authenticated user's role without triggering Firestore reads
  useEffect(() => {
    if (authState !== 'authenticated' || !activeUserRole) return;
    if (pendingExamEntryAfterAuth) return;
    setActiveTab(
      (prev) => {
        if (
          guestExamMode ||
          prev === 'exam_landing' ||
          prev === 'take_exam' ||
          prev === 'review_submission'
        ) {
          return prev;
        }
        const defaultForRole = getDefaultTabForRole(activeUserRole);
        // Preserve a valid tab restored from URL ?tab=... (or already navigated to)
        if (
          isTabAllowedForRole(prev, activeUserRole) &&
          !(
            isSuperAdminRole(activeUserRole) &&
            prev === 'dashboard' &&
            initialExplicitTabRef.current !== 'dashboard'
          )
        ) {
          return prev;
        }
        return defaultForRole;
      },
      { replace: true, skipGuard: true }
    );
  }, [authState, activeUserRole, guestExamMode, pendingExamEntryAfterAuth, setActiveTab]);

  // Keep realtime onSnapshot ONLY on the live score monitoring screen (`exam_results`)
  useEffect(() => {
    if (
      authState !== 'authenticated' ||
      !activeUid ||
      !isTeacherOrAdmin ||
      !isLiveMonitoringTab
    ) {
      return;
    }

    const unsubscribe = subscribeTeacherSubmissions(
      activeUid,
      (liveSubs) => {
        setSubmissions(liveSubs);
        StorageService.saveSubmissions(liveSubs, activeUid);
        setLastSubmissionsSyncAt(new Date().toISOString());
        setSubmissionsSyncError(null);
      },
      (err) => {
        const errMsg =
          (err as { message?: string } | undefined)?.message ||
          'Mất kết nối lắng nghe bài nộp realtime từ Firestore.';
        setSubmissionsSyncError(errMsg);
      },
      { isAdmin: isAdminScope }
    );

    return () => {
      unsubscribe();
    };
  }, [authState, activeUid, isTeacherOrAdmin, isAdminScope, isLiveMonitoringTab]);

  const handleRefreshTeacherSubmissions = useCallback(async () => {
    if (!activeUid) return;
    setIsRefreshingSubmissions(true);
    try {
      const fresh = await fetchTeacherSubmissionsFromFirestore(activeUid, {
        isAdmin: isAdminScope,
      });
      setSubmissions(fresh);
      StorageService.saveSubmissions(fresh, activeUid);
      setLastSubmissionsSyncAt(new Date().toISOString());
      setSubmissionsSyncError(null);
    } catch (err) {
      console.warn('[HQTest] Không thể làm mới danh sách bài nộp:', err);
      setSubmissionsSyncError(
        (err as { message?: string } | undefined)?.message ||
          'Không thể đồng bộ lại danh sách bài nộp từ Firestore.'
      );
    } finally {
      setIsRefreshingSubmissions(false);
    }
  }, [activeUid, isAdminScope]);

  const reloadDataFromStorage = useCallback(() => {
    if (!activeUid) return;
    setQuestions(StorageService.getQuestions(activeUid));
    setExams(StorageService.getExams(activeUid));
    setFolders(StorageService.getFolders(activeUid));
    setCustomSubjects(StorageService.getSubjects(activeUid));
    setSubmissions(StorageService.getSubmissions(undefined, activeUid));
  }, [activeUid]);

  const resolveDirectExamByCode = useCallback(
    async (
      rawValue: string,
      kind: ExamUrlEntry['kind'] = 'examCode',
      options?: { forceRefresh?: boolean }
    ) => {
      const clean =
        kind === 'examCode'
          ? normalizeExamCode(rawValue)
          : kind === 'publicCode'
          ? normalizePublicExamCode(rawValue) || rawValue.trim().toUpperCase()
          : rawValue.trim();
      if (!clean) return;

      const lookupKey = `${kind}:${clean}`;
      // Tránh gọi trùng lặp nếu đề thi này đang tải hoặc đã tải thành công (trừ khi bấm thử tải lại)
      if (!options?.forceRefresh) {
        if (directLookupInFlightRef.current === lookupKey) return;
        if (lastLoadedDirectExamKeyRef.current === lookupKey) return;
      }

      if (typeof window !== 'undefined') {
        try {
          if (kind === 'publicCode') {
            const expectedPath = `/${clean}`;
            if (window.location.pathname !== expectedPath || window.location.search) {
              window.history.replaceState({}, '', expectedPath);
            }
          } else if (kind === 'examCode') {
            const expected = `/?examCode=${encodeURIComponent(clean)}`;
            if (window.location.search !== `?examCode=${encodeURIComponent(clean)}`) {
              window.history.replaceState({}, '', expected);
            }
          }
          // For 'invalidPublicUrl', keep the invalid pathname visible as-is
        } catch {
          // Ignore history restrictions
        }
      }

      directLookupInFlightRef.current = lookupKey;
      setGuestExamMode(true);
      setDirectJoinEntryKind(kind);
      setDirectJoinCode(clean);
      setDirectJoinExam(null);
      setDirectJoinOwnerId(undefined);
      setDirectJoinStatus('loading');
      setDirectJoinMessage(undefined);
      setActiveTab('exam_landing', { preserveUrl: true, skipGuard: true });

      try {
        const res = await StorageService.checkExamStatusAsync(clean, kind, {
          forceRefresh: options?.forceRefresh,
        });
        setDirectJoinStatus(res.status);
        setDirectJoinMessage(res.message);
        setDirectJoinExam(res.exam || null);
        setDirectJoinOwnerId(res.ownerId);
        lastLoadedDirectExamKeyRef.current = res.status === 'found' && res.exam ? lookupKey : null;
      } catch (err) {
        console.error('[HQTest] Lỗi tải thông tin bài thi:', err);
        setDirectJoinStatus('unexpected_error');
        setDirectJoinMessage('Đã xảy ra lỗi không mong muốn khi tải thông tin bài thi. Vui lòng thử tải lại.');
        setDirectJoinExam(null);
        setDirectJoinOwnerId(undefined);
        lastLoadedDirectExamKeyRef.current = null;
      } finally {
        if (directLookupInFlightRef.current === lookupKey) {
          directLookupInFlightRef.current = null;
        }
      }
    },
    [setActiveTab]
  );

  useEffect(() => {
    if (authState === 'authenticated' && activeUid && pendingExamEntryAfterAuth) {
      const entryToResume = pendingExamEntryAfterAuth;
      setPendingExamEntryAfterAuth(null);
      void resolveDirectExamByCode(entryToResume.value, entryToResume.kind);
    }
  }, [authState, activeUid, pendingExamEntryAfterAuth, resolveDirectExamByCode]);

  // Fetch student submissions ONCE per session when opening an exam link directly (avoid re-fetching on every tab revisit)
  useEffect(() => {
    if (
      activeTab !== 'exam_landing' ||
      !activeUid ||
      isTeacherOrAdmin ||
      fetchedStudentSubsUidRef.current === activeUid
    ) {
      return;
    }
    let cancelled = false;
    fetchedStudentSubsUidRef.current = activeUid;
    void fetchStudentSubmissionsFromFirestore(activeUid).then((cloudSubs) => {
      if (cancelled || cloudSubs.length === 0) return;
      setSubmissions((prev) => {
        const merged = new Map<string, StudentSubmission>();
        for (const sub of cloudSubs) {
          merged.set(sub.id, sub);
        }
        for (const sub of prev) {
          if (!merged.has(sub.id)) {
            merged.set(sub.id, sub);
          }
        }
        return Array.from(merged.values()).sort(
          (a, b) => Date.parse(b.submittedAt || '') - Date.parse(a.submittedAt || '')
        );
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, activeUid, isTeacherOrAdmin]);

  const resolveDirectExamFromUrl = useCallback(async () => {
    if (typeof window === 'undefined') return;
    const entry = extractExamEntryFromLocation(window.location);
    if (!entry) return;
    await resolveDirectExamByCode(entry.value, entry.kind);
  }, [resolveDirectExamByCode]);

  // URL Routing, QR Scan Detection & Cross-Tab Storage Sync (decoupled from userProfile updates)
  useEffect(() => {
    const handleStorageUpdate = () => {
      reloadDataFromStorage();
    };
    const handleRouteChange = () => {
      const entry = extractExamEntryFromLocation(window.location);
      if (entry) {
        void resolveDirectExamFromUrl();
      } else {
        directLookupInFlightRef.current = null;
        lastLoadedDirectExamKeyRef.current = null;
        setDirectJoinExam(null);
        setDirectJoinCode('');
        setDirectJoinEntryKind('examCode');
        setGuestExamMode(false);
        const currentRole = userProfileRef.current?.role;
        setActiveTab(
          (prev) =>
            prev === 'exam_landing'
              ? currentRole
                ? getDefaultTabForRole(currentRole)
                : 'dashboard'
              : prev,
          { replace: true, skipGuard: true }
        );
      }
    };

    window.addEventListener('storage', handleStorageUpdate);
    window.addEventListener('hqtest_exams_updated', handleStorageUpdate);

    void resolveDirectExamFromUrl();
    window.addEventListener('popstate', handleRouteChange);
    window.addEventListener('hashchange', handleRouteChange);

    return () => {
      window.removeEventListener('storage', handleStorageUpdate);
      window.removeEventListener('hqtest_exams_updated', handleStorageUpdate);
      window.removeEventListener('popstate', handleRouteChange);
      window.removeEventListener('hashchange', handleRouteChange);
    };
  }, [reloadDataFromStorage, resolveDirectExamFromUrl, setActiveTab]);

  const clearExamUrlParam = () => {
    if (typeof window !== 'undefined') {
      try {
        if (window.location.pathname !== '/' || window.location.search || window.location.hash) {
          window.history.replaceState({}, '', '/');
        }
      } catch {
        // Ignore history restriction
      }
    }
  };

  // --- Handlers for Teacher Actions (Strictly Owner-Scoped + Firestore Persisted) ---
  const handleSaveQuestionsToBank = (newQuestions: Question[]) => {
    if (!activeUid) return;
    const nowIso = new Date().toISOString();
    const scoped = newQuestions.map((q) => {
      const normalizedGrade = normalizeQuestionGrade(q.grade);
      return {
        ...q,
        ...(normalizedGrade ? { grade: normalizedGrade } : {}),
        subjectId: q.subjectId || DEFAULT_SUBJECT_ID,
        subjectName: q.subjectName || DEFAULT_SUBJECT_NAME,
        ownerId: activeUid,
        authorId: activeUid,
        updatedAt: nowIso,
      };
    });
    scoped.forEach((q) => StorageService.addQuestion(q, activeUid));
    setQuestions(StorageService.getQuestions(activeUid));
    void saveQuestionsBatchToFirestore(scoped, activeUid).catch((err) => {
      console.warn('[HQTest] Could not sync question batch to Firestore:', err);
    });
    setActiveTab('question_bank');
  };

  const handleFileParsedRecord = (rec: {
    fileName: string;
    fileType: 'docx' | 'pdf' | 'text';
    examTitle: string;
    totalQuestions: number;
    grade: ChemGrade;
  }) => {
    if (!activeUid) return;
    const uploadRecord: UploadRecord = {
      id: `up_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ownerId: activeUid,
      fileName: rec.fileName,
      fileType: rec.fileType,
      examTitle: rec.examTitle,
      totalQuestions: rec.totalQuestions,
      grade: rec.grade,
      createdAt: new Date().toISOString(),
    };
    void saveUploadRecordToFirestore(uploadRecord, activeUid).catch((err) => {
      console.warn('[HQTest] Could not save upload record:', err);
    });
  };

  const handleCreateExamFromParsed = (title: string, parsedQuestions: Question[], grade: ChemGrade) => {
    setCreatorInitialTitle(title);
    setCreatorInitialQuestions(parsedQuestions);
    setCreatorInitialGrade(grade);
    setCreatorInitialFolderId(currentFolderId);
    setActiveTab('create_exam');
  };

  const handleCreateExamFromSelected = (selectedQuestions: Question[]) => {
    const distinctSubjects = Array.from(
      new Set(
        selectedQuestions
          .map((q) => q.subjectName?.trim() || DEFAULT_SUBJECT_NAME)
          .filter(Boolean)
      )
    );
    const subjectLabel = distinctSubjects.length === 1 ? ` ${distinctSubjects[0]}` : '';
    setCreatorInitialTitle(`Đề thi chọn lọc${subjectLabel} (${selectedQuestions.length} câu)`);
    setCreatorInitialQuestions(selectedQuestions);
    setCreatorInitialFolderId(currentFolderId);
    setActiveTab('create_exam');
  };

  const handleSaveExam = (newExam: Exam) => {
    if (!activeUid) return;
    const resolvedFolderId = normalizeFolderId(newExam.folderId);
    const scopedExam: Exam = {
      ...newExam,
      id: newExam.id,
      examId: newExam.examId || newExam.id,
      folderId: resolvedFolderId,
      ownerId: activeUid,
      authorId: activeUid,
      createdBy: newExam.createdBy || activeUid,
      updatedBy: activeUid,
      authorName: userProfile?.name || newExam.authorName || APP_CONFIG.APP_AUTHOR,
    };
    StorageService.addExam(scopedExam, activeUid);
    setExams(StorageService.getExams(activeUid));
    // Xóa cache localStorage cũ của đề thi này để học sinh luôn nhận bản mới sau khi giáo viên lưu
    clearExamLocalStorageCache({
      examId: scopedExam.id,
      examCode: scopedExam.code,
      publicCode: scopedExam.publicCode,
    });
    // Preserve & activate the exact folder where the exam was saved so user lands directly in that subfolder
    setCurrentFolderId(resolvedFolderId);
    setCreatorInitialFolderId(resolvedFolderId);
    setCreatorInitialQuestions([]);
    setAutoOpenShareExamId(scopedExam.id);
    setActiveTab('exam_manager', { skipGuard: true });
  };

  const handleExamUpdated = (updatedExam: Exam) => {
    if (!activeUid) return;
    const scopedExam: Exam = {
      ...updatedExam,
      examId: updatedExam.examId || updatedExam.id,
      folderId: normalizeFolderId(updatedExam.folderId),
      ownerId: updatedExam.ownerId || activeUid,
    };
    StorageService.addExam(scopedExam, activeUid);
    setExams(StorageService.getExams(activeUid));
    // Xóa cache đề thi khi giáo viên cập nhật đề
    clearExamLocalStorageCache({
      examId: scopedExam.id,
      examCode: scopedExam.code,
      publicCode: scopedExam.publicCode,
    });
  };

  const handleSubmissionsRegraded = (regradedSubs: StudentSubmission[]) => {
    if (!activeUid || !Array.isArray(regradedSubs) || regradedSubs.length === 0) return;
    const updatedById = new Map(regradedSubs.map((s) => [s.id, s]));
    setSubmissions((prev) => {
      const merged = prev.map((sub) => updatedById.get(sub.id) || sub);
      // Include any cloud-regraded submissions not yet in local state
      const existingIds = new Set(merged.map((s) => s.id));
      for (const s of regradedSubs) {
        if (!existingIds.has(s.id)) {
          merged.push(s);
        }
      }
      StorageService.saveSubmissions(merged, activeUid);
      return merged;
    });
  };

  const handleToggleExamPublish = (examId: string) => {
    if (!activeUid) return;
    const updated = exams.map((e) =>
      e.id === examId
        ? { ...e, isPublished: !e.isPublished, ownerId: activeUid, updatedAt: new Date().toISOString() }
        : e
    );
    StorageService.saveExams(updated, activeUid);
    setExams(updated);

    const toggled = updated.find((e) => e.id === examId);
    if (toggled) {
      void syncExamToFirestore(toggled, activeUid).catch((err) => {
        console.warn('Could not sync publish toggle to Firestore:', err);
      });
      void syncExamLinkStatusOnServer({
        action: 'set_active',
        examId: toggled.id,
        examCode: toggled.code,
        publicCode: toggled.publicCode,
        isActive: toggled.isPublished,
      }).catch((err) => {
        console.warn('Could not sync examLinks active status:', err);
      });
    }
  };

  const handleDeleteExam = (examId: string) => {
    if (!activeUid) return;
    const target = exams.find((e) => e.id === examId);
    const updated = exams.filter((e) => e.id !== examId);
    StorageService.saveExams(updated, activeUid);
    setExams(updated);

    if (target) {
      void deleteExamFromFirestore(target).catch((err) => {
        console.warn('Could not delete exam from Firestore:', err);
      });
      void syncExamLinkStatusOnServer({
        action: 'delete',
        examId: target.id,
        examCode: target.code,
        publicCode: target.publicCode,
      }).catch((err) => {
        console.warn('Could not sync examLinks deletion:', err);
      });
    }
  };

  const handleAddSubject = (subject: SubjectItem) => {
    if (!activeUid) return;
    const scoped: SubjectItem = {
      ...subject,
      ownerId: activeUid,
      authorId: activeUid,
    };
    setCustomSubjects((prev) => {
      const exists = prev.some(
        (s) => s.id === scoped.id || s.name.trim().toLowerCase() === scoped.name.trim().toLowerCase()
      );
      const next = exists
        ? prev.map((s) => (s.id === scoped.id ? scoped : s))
        : [...prev, scoped];
      StorageService.saveSubjects(next, activeUid);
      return next;
    });
    void saveSubjectToFirestore(scoped, activeUid).catch((err) => {
      console.warn('[HQTest] Could not save subject to Firestore:', err);
    });
  };

  const handleAddQuestion = (q: Question) => {
    if (!activeUid) return;
    const normalizedGrade = normalizeQuestionGrade(q.grade);
    const scoped: Question = {
      ...q,
      ...(normalizedGrade ? { grade: normalizedGrade } : {}),
      ownerId: activeUid,
      authorId: activeUid,
    };
    StorageService.addQuestion(scoped, activeUid);
    setQuestions(StorageService.getQuestions(activeUid));
    void saveQuestionToFirestore(scoped, activeUid).catch((err) => {
      console.warn('[HQTest] Could not save question to Firestore:', err);
    });
  };

  const handleAddQuestionsBatch = async (
    newQuestions: Question[]
  ): Promise<{ savedCount: number; firestoreSynced: boolean; error?: string }> => {
    if (!activeUid) {
      return {
        savedCount: 0,
        firestoreSynced: false,
        error: 'Phiên đăng nhập giáo viên chưa sẵn sàng. Vui lòng thử lại.',
      };
    }
    if (newQuestions.length === 0) {
      return { savedCount: 0, firestoreSynced: true };
    }

    const nowIso = new Date().toISOString();
    const scoped: Question[] = [];
    for (const q of newQuestions) {
      const normalizedGrade = normalizeQuestionGrade(q.grade);
      if (!normalizedGrade) {
        return {
          savedCount: 0,
          firestoreSynced: false,
          error: `Câu hỏi "${q.code || q.id}" chưa có khối lớp hợp lệ (10, 11 hoặc 12).`,
        };
      }
      scoped.push({
        ...q,
        grade: normalizedGrade,
        subjectId: q.subjectId || DEFAULT_SUBJECT_ID,
        subjectName: q.subjectName || DEFAULT_SUBJECT_NAME,
        ownerId: activeUid,
        authorId: activeUid,
        updatedAt: nowIso,
      });
    }

    try {
      await saveQuestionsBatchToFirestore(scoped, activeUid);
      scoped.forEach((q) => StorageService.addQuestion(q, activeUid));
      setQuestions(StorageService.getQuestions(activeUid));
      return { savedCount: scoped.length, firestoreSynced: true };
    } catch (err) {
      console.warn('[HQTest] Could not sync Word question batch to Firestore:', err);
      return {
        savedCount: 0,
        firestoreSynced: false,
        error:
          err instanceof Error
            ? err.message
            : 'Không thể lưu câu hỏi lên Firestore. Vui lòng thử lại.',
      };
    }
  };

  const handleUpdateQuestion = (q: Question) => {
    if (!activeUid) return;
    const scoped: Question = {
      ...q,
      ownerId: activeUid,
      authorId: activeUid,
      updatedAt: new Date().toISOString(),
    };
    StorageService.updateQuestion(scoped, activeUid);
    setQuestions(StorageService.getQuestions(activeUid));
    void saveQuestionToFirestore(scoped, activeUid).catch((err) => {
      console.warn('[HQTest] Could not update question in Firestore:', err);
    });
  };

  const handleDeleteQuestion = (id: string) => {
    if (!activeUid) return;
    StorageService.deleteQuestion(id, activeUid);
    setQuestions(StorageService.getQuestions(activeUid));
    void deleteQuestionFromFirestore(id).catch((err) => {
      console.warn('[HQTest] Could not delete question from Firestore:', err);
    });
  };

  const handleBulkDeleteQuestions = (ids: string[]) => {
    if (!activeUid || ids.length === 0) return;
    const removeSet = new Set(ids);
    const remaining = questions.filter((q) => !removeSet.has(q.id));
    StorageService.saveQuestions(remaining, activeUid);
    setQuestions(remaining);
    void deleteQuestionsBatchFromFirestore(ids).catch((err) => {
      console.warn('[HQTest] Could not bulk delete questions from Firestore:', err);
    });
  };

  const handleToggleQuestionCityShare = async (q: Question, isSharedCity: boolean) => {
    if (!activeUid) return;
    const previousQuestions = questions;
    const scoped: Question = {
      ...q,
      isSharedCity,
      cityStatus: 'pending',
      ownerId: activeUid,
      authorId: q.authorId || activeUid,
      authorName: q.authorName || userProfile?.name,
      authorSchool: q.authorSchool || userProfile?.school,
      updatedAt: new Date().toISOString(),
    };
    StorageService.updateQuestion(scoped, activeUid);
    setQuestions(StorageService.getQuestions(activeUid));
    try {
      await updateQuestionCityShareInFirestore(scoped, isSharedCity, activeUid, {
        authorName: userProfile?.name,
        authorSchool: userProfile?.school,
      });
    } catch (err) {
      StorageService.saveQuestions(previousQuestions, activeUid);
      setQuestions(previousQuestions);
      console.warn('[HQTest] Could not update question isSharedCity in Firestore:', err);
      throw err;
    }
  };

  const handleCreateFolder = async (input: {
    name: string;
    parentId: string | null;
    description?: string;
  }) => {
    if (!activeUid) {
      throw new Error('Bạn cần đăng nhập để tạo thư mục.');
    }
    const created = await createFolderInFirestore(input, activeUid);
    setFolders((prev) => {
      const next = [...prev, created];
      StorageService.saveFolders(next, activeUid);
      return next;
    });
  };

  const handleRenameFolder = async (
    folder: Folder,
    updates: { name: string; description?: string }
  ) => {
    if (!activeUid) {
      throw new Error('Bạn cần đăng nhập để cập nhật thư mục.');
    }
    const updated = await updateFolderInFirestore(
      {
        ...folder,
        name: updates.name,
        description: updates.description,
      },
      activeUid
    );
    setFolders((prev) => {
      const next = prev.map((f) => (f.id === updated.id ? updated : f));
      StorageService.saveFolders(next, activeUid);
      return next;
    });
  };

  const handleMoveFolder = async (folder: Folder, targetParentId: string | null) => {
    if (!activeUid) {
      throw new Error('Bạn cần đăng nhập để di chuyển thư mục.');
    }
    const cleanTarget = normalizeFolderId(targetParentId);
    if (!canMoveFolder(folder.id, cleanTarget, folders)) {
      throw new Error('Không thể di chuyển thư mục vào chính nó hoặc thư mục con của nó.');
    }
    const updated = await updateFolderInFirestore(
      {
        ...folder,
        parentId: cleanTarget,
      },
      activeUid
    );
    setFolders((prev) => {
      const next = prev.map((f) => (f.id === updated.id ? updated : f));
      StorageService.saveFolders(next, activeUid);
      return next;
    });
  };

  const handleDeleteFolder = async (folder: Folder) => {
    if (!activeUid) {
      throw new Error('Bạn cần đăng nhập để xóa thư mục.');
    }
    const parentOfDeleted = normalizeFolderId(folder.parentId);
    const { folders: nextFolders, exams: nextExams } = await deleteFolderAndReparentInFirestore(
      folder,
      folders,
      exams,
      activeUid
    );
    StorageService.saveFolders(nextFolders, activeUid);
    StorageService.saveExams(nextExams, activeUid);
    setFolders(nextFolders);
    setExams(nextExams);
    if (currentFolderId === folder.id) {
      setCurrentFolderId(parentOfDeleted);
    }
  };

  const handleMoveExam = async (
    exam: Exam,
    targetFolderId: string | null,
    updates?: { title?: string; description?: string }
  ) => {
    if (!activeUid) {
      throw new Error('Bạn cần đăng nhập để di chuyển đề thi.');
    }
    const updatedExam = await moveExamToFolderInFirestore(
      exam,
      targetFolderId,
      activeUid,
      updates
    );
    StorageService.addExam(updatedExam, activeUid);
    setExams(StorageService.getExams(activeUid));
  };

  const handleSaveClass = async (cls: Classroom) => {
    if (!activeUid) return;
    const scopedCls: Classroom = {
      ...cls,
      ownerId: activeUid,
      teacherName: userProfile?.name || cls.teacherName,
      school: userProfile?.school || cls.school,
    };
    await saveClassroomToFirestore(scopedCls, activeUid);
    setClasses((prev) => {
      const idx = prev.findIndex((c) => c.id === scopedCls.id);
      if (idx === -1) return [scopedCls, ...prev];
      const next = [...prev];
      next[idx] = scopedCls;
      return next;
    });
  };

  const handleDeleteClass = async (cls: Classroom) => {
    await deleteClassroomFromFirestore(cls);
    setClasses((prev) => prev.filter((c) => c.id !== cls.id));
    setEnrollments((prev) => prev.filter((en) => en.classId !== cls.id));
  };

  const handleRemoveEnrollment = async (enrollmentId: string, hubProfileDocId?: string) => {
    await removeStudentEnrollmentFromFirestore(enrollmentId, hubProfileDocId);
    setEnrollments((prev) => prev.filter((en) => en.id !== enrollmentId));
  };

  const handleRefreshTeacherHub = async () => {
    if (!activeUid || !userProfile) return;
    const ws = await fetchTeacherWorkspaceFromFirestore(activeUid, userProfile.email, {
      isAdmin: isAdminScope,
      forceRefresh: true,
    });
    setClasses(ws.classes);
    setEnrollments(ws.enrollments);
  };

  const handleAddHubStudent = async (params: {
    classCode: string;
    classId: string;
    className: string;
    stt: number;
    studentCode?: string;
    studentName: string;
    studentEmail?: string;
    studentUid?: string;
  }) => {
    if (!activeUid) return;
    const savedProfile = await saveHubStudentProfile({
      ...params,
      ownerId: activeUid,
    });
    const matchedClass = classes.find(
      (c) => c.id === params.classId || normalizeExamCode(c.classCode) === normalizeExamCode(params.classCode)
    );
    const enrollment = mapHubProfileToEnrollment(savedProfile, matchedClass);
    setEnrollments((prev) => {
      const filtered = prev.filter((en) => en.id !== enrollment.id);
      return sortHubProfilesByStt([...filtered, enrollment]);
    });
  };

  const handleImportExcelStudents = async (classroom: Classroom, rows: ParsedRosterRow[]) => {
    if (!activeUid) {
      throw new Error('Vui lòng đăng nhập để nhập danh sách lớp từ Excel.');
    }
    const summary = await importClassRosterFromExcelToHub({
      classroom,
      rows,
      ownerId: activeUid,
    });
    const importedEnrollments = summary.profiles.map((p) =>
      mapHubProfileToEnrollment(p, classroom)
    );
    const importedIds = new Set(importedEnrollments.map((e) => e.id));
    const importedEmails = new Set(
      importedEnrollments.map((e) => (e.studentEmail || '').trim().toLowerCase()).filter(Boolean)
    );
    const normCode = normalizeExamCode(classroom.classCode);

    setEnrollments((prev) => {
      const kept = prev.filter((en) => {
        if (importedIds.has(en.id)) return false;
        const sameClass = en.classId === classroom.id || normalizeExamCode(en.classCode) === normCode;
        const email = (en.studentEmail || '').trim().toLowerCase();
        if (sameClass && email && importedEmails.has(email)) return false;
        return true;
      });
      return sortHubProfilesByStt([...kept, ...importedEnrollments]);
    });
    return summary;
  };

  const handleLearningPathSaved = (profileDocId: string, path: AiLearningPathRecord) => {
    setEnrollments((prev) =>
      prev.map((en) =>
        en.hubProfileDocId === profileDocId || en.id === profileDocId
          ? { ...en, aiLearningPath: path }
          : en
      )
    );
    setStudentHubProfiles((prev) =>
      prev.map((p) => (p.id === profileDocId ? { ...p, aiLearningPath: path } : p))
    );
  };

  const handleLinkHubProfile = async (
    classCode: string,
    stt: number
  ): Promise<{ success: boolean; message: string }> => {
    if (!activeUid || !userProfile) {
      return { success: false, message: 'Vui lòng đăng nhập để liên kết hồ sơ Hub.' };
    }
    try {
      const profile = await linkStudentUidToHubProfile({
        classCode,
        stt,
        studentUid: activeUid,
        studentName: userProfile.name,
        studentEmail: userProfile.email,
      });
      const freshProfiles = await fetchStudentHubProfilesByUid(activeUid, userProfile.email).catch(
        () => [profile]
      );
      setStudentHubProfiles(freshProfiles.length > 0 ? freshProfiles : [profile]);
      setEnrollments((prev) => {
        const mapped = mapHubProfileToEnrollment(profile);
        const filtered = prev.filter((e) => normalizeExamCode(e.classCode) !== normalizeExamCode(mapped.classCode));
        return sortHubProfilesByStt([...filtered, mapped]);
      });
      return {
        success: true,
        message: `Đã liên kết tài khoản với hub_learning_profiles/${profile.id} (STT #${profile.stt}).`,
      };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Không thể liên kết hồ sơ Hub.',
      };
    }
  };

  const handleAwardPlaygroundReward = async (params: {
    activityCode: string;
    activityTitle: string;
    score: number;
    maxScore: number;
    xpReward: number;
    badge?: { id: string; name: string; icon?: string };
  }) => {
    if (!activeUid || !userProfile) {
      return { synced: false, xpEarned: params.xpReward, error: 'Chưa đăng nhập.' };
    }
    const outcome = await awardPlaygroundRewardToHubProfile({
      studentUid: activeUid,
      studentEmail: userProfile.email,
      studentName: userProfile.name,
      preferredClassCode: studentHubProfiles[0]?.classCode || enrollments[0]?.classCode,
      ...params,
    });
    if (outcome.synced) {
      const freshProfiles = await fetchStudentHubProfilesByUid(activeUid, userProfile.email).catch(
        () => studentHubProfiles
      );
      setStudentHubProfiles(freshProfiles);
    }
    return outcome;
  };

  const handleSeedStarterSamples = async () => {
    if (!activeUid || !userProfile) return;
    setIsSeedingSamples(true);
    try {
      const seeded = StorageService.seedStarterSamplesForTeacher(activeUid, userProfile.name);
      setFolders(seeded.folders);
      setQuestions(seeded.questions);
      setExams(seeded.exams);

      await Promise.all([
        ...seeded.folders.map((f) => saveFolderToFirestore(f, activeUid).catch(() => {})),
        saveQuestionsBatchToFirestore(seeded.questions, activeUid).catch(() => {}),
        ...seeded.exams.map((ex) => syncExamToFirestore(ex, activeUid).catch(() => {})),
      ]);
    } finally {
      setIsSeedingSamples(false);
    }
  };

  const handleOpenExamResults = (examId: string) => {
    setSelectedExamIdForResults(examId);
    setActiveTab('exam_results');
    void handleRefreshTeacherSubmissions();
  };

  // --- Handlers for Student & Exam Taking Actions ---
  const handleStartExam = (exam: Exam, name: string, cls: string, ownerId?: string) => {
    if (!isTeacherOrAdminRole(userProfile?.role)) {
      const attemptSummary = getStudentExamAttemptSummary(
        exam,
        submissions,
        activeUid || undefined
      );
      if (!attemptSummary.canAttempt) {
        setDirectJoinExam(sanitizeExamForStudent(exam));
        setDirectJoinCode(exam.code || '');
        setDirectJoinEntryKind('examCode');
        setDirectJoinOwnerId(ownerId || exam.ownerId);
        setDirectJoinStatus('found');
        setDirectJoinMessage(undefined);
        setActiveTab('exam_landing', { skipGuard: true });
        return;
      }
    }

    const sanitizedExam = sanitizeExamForStudent(exam);
    // Lưu đề thi vào localStorage (hqtest_exam_${examId}) để nếu học sinh lỡ F5 trong lúc làm bài sẽ lấy từ cache (0 Read)
    saveExamToLocalStorageCache(sanitizedExam, {
      ownerId: ownerId || exam.ownerId,
      authScope: activeUid || 'guest',
    });

    setActiveExamForTaking(sanitizedExam);
    setActiveExamOwnerId(ownerId || exam.ownerId);
    setActiveStudentName(name);
    setActiveStudentClass(cls);
    setSubmitSyncError(null);
    setPendingCloudSubmitPayload(null);

    if (typeof window !== 'undefined') {
      try {
        const currentEntry = extractExamEntryFromLocation(window.location);
        const normalizedPubCode = normalizePublicExamCode(exam.publicCode);
        if (normalizedPubCode) {
          const shortPath = `/${normalizedPubCode}`;
          if (window.location.pathname !== shortPath || window.location.search) {
            window.history.replaceState({}, '', shortPath);
          }
        } else if (currentEntry?.kind === 'publicCode') {
          const shortPath = `/${normalizePublicExamCode(currentEntry.value) || currentEntry.value}`;
          if (window.location.pathname !== shortPath || window.location.search) {
            window.history.replaceState({}, '', shortPath);
          }
        } else if (exam.code) {
          const normalized = normalizeExamCode(exam.code);
          const nextUrl = `/?examCode=${encodeURIComponent(normalized)}`;
          window.history.replaceState({}, '', nextUrl);
        }
      } catch {
        // Ignore history restriction
      }
    }
    setActiveTab('take_exam', { preserveUrl: true, skipGuard: true });
  };

  const handleFinishExam = async (rawSubmission: StudentSubmission) => {
    setSubmitSyncError(null);
    setPendingCloudSubmitPayload(null);

    let finalSubmission: StudentSubmission = {
      ...rawSubmission,
      studentId: activeUid || rawSubmission.studentId || 'guest_student',
      ownerId: activeExamOwnerId || rawSubmission.ownerId,
    };
    let examForReview: Exam | undefined = activeExamForTaking
      ? sanitizeExamForStudent(activeExamForTaking)
      : undefined;
    let nextReviewCheck: ExamAnswerReviewCheck | null = null;
    let nextIsTeacherPreview = false;
    let cloudSubmitFailed = false;

    if (activeExamForTaking) {
      const teacherMaster =
        isTeacherOrAdminRole(userProfile?.role)
          ? exams.find((e) => e.id === activeExamForTaking.id)
          : undefined;
      const resolvedOwnerId = activeExamOwnerId || activeExamForTaking.ownerId;

      if (teacherMaster) {
        // Teacher previewing their own exam in-browser
        nextIsTeacherPreview = true;
        const graded = gradeSubmission(
          teacherMaster,
          finalSubmission.studentId,
          rawSubmission.studentName,
          rawSubmission.studentClass,
          rawSubmission.startedAt,
          rawSubmission.answers,
          rawSubmission.tabSwitchesCount || 0,
          rawSubmission.attemptId
        );
        finalSubmission = {
          ...graded,
          id: rawSubmission.id,
          ownerId: resolvedOwnerId || activeUid,
          durationSeconds: rawSubmission.durationSeconds,
          submittedAt: rawSubmission.submittedAt,
          status: rawSubmission.status,
        };
        examForReview = teacherMaster;
        nextReviewCheck = {
          allowed: true,
          reason: 'allowed',
          score: finalSubmission.totalScore,
          minScore: 0,
        };
      } else if (resolvedOwnerId) {
        // Cloud exam: server-authoritative grading & floor-score verification
        const serverRes = await submitAndGradeExamOnServer({
          submissionId: rawSubmission.id,
          attemptId: rawSubmission.attemptId,
          examCode: activeExamForTaking.code,
          publicCode: normalizePublicExamCode(activeExamForTaking.publicCode) || undefined,
          examTitle: activeExamForTaking.title,
          studentName: rawSubmission.studentName,
          studentClass: rawSubmission.studentClass,
          startedAt: rawSubmission.startedAt,
          durationSeconds: rawSubmission.durationSeconds,
          answers: rawSubmission.answers,
          tabSwitchesCount: rawSubmission.tabSwitchesCount || 0,
          status: rawSubmission.status === 'timed_out' ? 'timed_out' : 'completed',
        });

        if (serverRes.ok && serverRes.submission) {
          finalSubmission = serverRes.submission;
          nextReviewCheck = serverRes.answerReviewCheck || null;
          examForReview = sanitizeExamForStudent(activeExamForTaking);
        } else {
          // Never fabricate a 0-score submission on Firestore; keep student's attempt intact and allow retry unless attempts are exhausted
          cloudSubmitFailed = true;
          const isAttemptLimitError = serverRes.code === 'MAX_ATTEMPTS_EXCEEDED';
          const errMessage =
            serverRes.error ||
            'Không thể kết nối máy chủ chấm điểm để ghi nhận bài làm. Vui lòng thử nộp lại.';
          setSubmitSyncError(errMessage);
          if (!isAttemptLimitError) {
            const retryPayload = {
              exam: activeExamForTaking,
              rawSubmission,
              ownerId: resolvedOwnerId,
            };
            setPendingCloudSubmitPayload(retryPayload);
            try {
              if (typeof window !== 'undefined' && window.localStorage) {
                window.localStorage.setItem(
                  PENDING_CLOUD_SUBMIT_STORAGE_KEY,
                  JSON.stringify(retryPayload)
                );
              }
            } catch {}
          }
          nextReviewCheck = {
            allowed: false,
            reason: 'server_unavailable',
            score: finalSubmission.totalScore,
            minScore: activeExamForTaking.answerReviewMinScore ?? 8.0,
            message: errMessage,
          };
        }
      } else {
        // Built-in local sample/demo exam (no remote owner)
        const localMaster = StorageService.getExamByCode(
          activeExamForTaking.code,
          activeUid || undefined
        );
        if (localMaster) {
          const graded = gradeSubmission(
            localMaster,
            finalSubmission.studentId,
            rawSubmission.studentName,
            rawSubmission.studentClass,
            rawSubmission.startedAt,
            rawSubmission.answers,
            rawSubmission.tabSwitchesCount || 0,
            rawSubmission.attemptId
          );
          finalSubmission = {
            ...graded,
            id: rawSubmission.id,
            durationSeconds: rawSubmission.durationSeconds,
            submittedAt: rawSubmission.submittedAt,
            status: rawSubmission.status,
          };
          const policyCheck = evaluateLocalAnswerReviewPolicy(
            localMaster,
            finalSubmission.totalScore
          );
          nextReviewCheck = policyCheck;
          examForReview = policyCheck.allowed
            ? localMaster
            : sanitizeExamForStudent(localMaster);
        }
      }
    }

    if (!cloudSubmitFailed) {
      // Nộp bài thành công: tự động xóa cache đề thi khỏi localStorage để giải phóng dung lượng và tránh giữ bản cũ
      if (activeExamForTaking) {
        clearExamLocalStorageCache({
          examId: activeExamForTaking.id,
          examCode: activeExamForTaking.code,
          publicCode: activeExamForTaking.publicCode,
        });
      }
      lastLoadedDirectExamKeyRef.current = null;
      if (activeUid) {
        StorageService.addSubmission(finalSubmission, activeUid);
        setSubmissions(StorageService.getSubmissions(undefined, activeUid));
      } else {
        setSubmissions((prev) => [
          finalSubmission,
          ...prev.filter((s) => s.id !== finalSubmission.id),
        ]);
      }
    }

    if (activeUid && !cloudSubmitFailed) {

      // Sync exam result into dbHub -> hub_learning_profiles/${classCode}_${stt} by studentUid
      if (!nextIsTeacherPreview && userProfile?.role === 'student') {
        void recordExamResultToHubProfile({
          studentUid: activeUid,
          studentEmail: userProfile.email,
          studentName: userProfile.name || finalSubmission.studentName,
          preferredClassCode:
            studentHubProfiles[0]?.classCode ||
            enrollments[0]?.classCode ||
            finalSubmission.studentClass,
          submission: finalSubmission,
          source: 'exam_bank',
        }).then(async (hubOutcome) => {
          if (hubOutcome.synced) {
            setLastHubSyncNotice(
              `Đã ghi kết quả bài thi "${finalSubmission.examTitle}" (${finalSubmission.totalScore.toFixed(
                2
              )} điểm) và cộng +${hubOutcome.xpEarned} XP vào hub_learning_profiles/${hubOutcome.profileDocId}.`
            );
            const freshProfiles = await fetchStudentHubProfilesByUid(
              activeUid,
              userProfile.email
            ).catch(() => null);
            if (freshProfiles) setStudentHubProfiles(freshProfiles);
          }
        });
      }
    }
    setReviewIsTeacherPreview(nextIsTeacherPreview);
    setReviewAnswerCheck(nextReviewCheck);
    setReviewExamOverride(examForReview);
    setReviewSubmission(finalSubmission);
    setActiveTab('review_submission', { skipGuard: true, replace: true });
  };

  const handleRetryCloudSubmission = async () => {
    if (!pendingCloudSubmitPayload || isRetryingSubmit) return;
    setIsRetryingSubmit(true);
    try {
      const { exam, rawSubmission } = pendingCloudSubmitPayload;
      const serverRes = await submitAndGradeExamOnServer({
        submissionId: rawSubmission.id,
        attemptId: rawSubmission.attemptId,
        examCode: exam.code,
        publicCode: normalizePublicExamCode(exam.publicCode) || undefined,
        examTitle: exam.title,
        studentName: rawSubmission.studentName,
        studentClass: rawSubmission.studentClass,
        startedAt: rawSubmission.startedAt,
        durationSeconds: rawSubmission.durationSeconds,
        answers: rawSubmission.answers,
        tabSwitchesCount: rawSubmission.tabSwitchesCount || 0,
        status: rawSubmission.status === 'timed_out' ? 'timed_out' : 'completed',
      });

      if (serverRes.ok && serverRes.submission) {
        setSubmitSyncError(null);
        setPendingCloudSubmitPayload(null);
        // Nộp lại thành công: xóa cache đề thi khỏi localStorage
        clearExamLocalStorageCache({
          examId: exam.id,
          examCode: exam.code,
          publicCode: exam.publicCode,
        });
        lastLoadedDirectExamKeyRef.current = null;
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.removeItem(PENDING_CLOUD_SUBMIT_STORAGE_KEY);
          }
        } catch {}
        setReviewSubmission(serverRes.submission);
        setReviewAnswerCheck(serverRes.answerReviewCheck || null);
        setReviewExamOverride(sanitizeExamForStudent(exam));
        if (activeUid) {
          StorageService.addSubmission(serverRes.submission, activeUid);
          setSubmissions(StorageService.getSubmissions(undefined, activeUid));
          if (userProfile?.role === 'student') {
            void recordExamResultToHubProfile({
              studentUid: activeUid,
              studentEmail: userProfile.email,
              studentName: userProfile.name || serverRes.submission.studentName,
              preferredClassCode:
                studentHubProfiles[0]?.classCode ||
                enrollments[0]?.classCode ||
                serverRes.submission.studentClass,
              submission: serverRes.submission,
              source: 'exam_bank',
            }).then(async (hubOutcome) => {
              if (hubOutcome.synced) {
                setLastHubSyncNotice(
                  `Đã ghi kết quả bài thi "${serverRes.submission!.examTitle}" và cộng +${hubOutcome.xpEarned} XP vào hub_learning_profiles/${hubOutcome.profileDocId}.`
                );
                const freshProfiles = await fetchStudentHubProfilesByUid(
                  activeUid,
                  userProfile.email
                ).catch(() => null);
                if (freshProfiles) setStudentHubProfiles(freshProfiles);
              }
            });
          }
        }
      } else {
        setSubmitSyncError(
          serverRes.error || 'Vẫn chưa thể gửi bài làm lên máy chủ. Vui lòng kiểm tra mạng và thử lại.'
        );
      }
    } finally {
      setIsRetryingSubmit(false);
    }
  };

  const handleReviewSubmission = (sub: StudentSubmission) => {
    const teacherOwnedExam =
      userProfile?.role === 'teacher'
        ? exams.find((e) => e.id === sub.examId)
        : undefined;
    const matchingAssigned = assignedExams.find(
      (a) =>
        a.exam.id === sub.examId ||
        normalizeExamCode(a.exam.code) === normalizeExamCode(sub.examCode)
    )?.exam;
    const localBuiltIn = StorageService.getBuiltInPublicExams().find(
      (e) =>
        e.id === sub.examId ||
        normalizeExamCode(e.code) === normalizeExamCode(sub.examCode)
    );
    const isTeacherOwn = Boolean(teacherOwnedExam);
    const baseExam = teacherOwnedExam || matchingAssigned || localBuiltIn;

    setReviewIsTeacherPreview(isTeacherOwn);
    setReviewAnswerCheck(
      !isTeacherOwn && localBuiltIn && !localBuiltIn.ownerId
        ? evaluateLocalAnswerReviewPolicy(localBuiltIn, sub.totalScore)
        : null
    );
    setReviewExamOverride(
      baseExam ? (isTeacherOwn ? baseExam : sanitizeExamForStudent(baseExam)) : undefined
    );
    setReviewSubmission(sub);
    setActiveTab('review_submission');
  };

  const handleJoinClassByCode = async (code: string) => {
    if (!userProfile) {
      return { success: false, errorMessage: 'Vui lòng đăng nhập tài khoản học sinh để tham gia lớp.' };
    }
    const res = await joinClassByCode(userProfile, code);
    if (res.success && userProfile) {
      await hydrateAuthenticatedWorkspace(userProfile);
    }
    return res;
  };

  const handleLogout = async () => {
    clearExamUrlParam();
    directLookupInFlightRef.current = null;
    lastLoadedDirectExamKeyRef.current = null;
    setGuestExamMode(false);
    setDirectJoinExam(null);
    setActiveExamForTaking(null);
    setReviewSubmission(null);
    resetWorkspaceMemoryState();
    await logout();
  };

  const handleExitGuestModeToAuth = () => {
    clearExamUrlParam();
    directLookupInFlightRef.current = null;
    lastLoadedDirectExamKeyRef.current = null;
    setGuestExamMode(false);
    setDirectJoinExam(null);
    setActiveExamForTaking(null);
    setReviewSubmission(null);
  };

  const resetToRoleHome = () => {
    clearExamUrlParam();
    directLookupInFlightRef.current = null;
    lastLoadedDirectExamKeyRef.current = null;
    setDirectJoinExam(null);
    setActiveExamForTaking(null);
    setReviewSubmission(null);
    if (userProfile) {
      setGuestExamMode(false);
      setActiveTab(getDefaultTabForRole(userProfile.role));
    } else {
      setGuestExamMode(false);
    }
  };

  // --- Determine whether we are in Guest Direct-Exam Flow vs Auth Gate vs Authenticated App ---
  const isAuthenticatedSession = authState === 'authenticated' && Boolean(userProfile);
  const isGuestDirectExamFlow =
    guestExamMode ||
    ['exam_landing', 'take_exam', 'review_submission'].includes(activeTab) && !isAuthenticatedSession;

  if (!isAuthenticatedSession && !isGuestDirectExamFlow) {
    return (
      <ErrorBoundary fallbackTitle="Không thể khởi tạo cổng đăng nhập" onResetToHome={() => window.location.reload()}>
        <AuthPortal
          onQuickExamCodeLookup={(code) => {
            void resolveDirectExamByCode(
              code,
              isValidPublicExamCode(code) ? 'publicCode' : 'examCode'
            );
          }}
        />
      </ErrorBoundary>
    );
  }

  const isWorkspaceShell =
    isAuthenticatedSession &&
    isTeacherOrAdminRole(userProfile?.role) &&
    !['exam_landing', 'take_exam', 'review_submission'].includes(activeTab);

  const renderWorkspaceSubNav = () => {
    if (['upload_exam', 'create_exam'].includes(activeTab)) {
      return (
        <div className="mb-5 flex flex-wrap items-center gap-2 bg-white border border-slate-200 rounded-2xl p-2 shadow-2xs">
          <button
            type="button"
            onClick={() => setActiveTab('upload_exam')}
            className={`px-4 py-2 min-h-[40px] rounded-xl text-sm font-semibold transition-colors ${
              activeTab === 'upload_exam'
                ? 'bg-teal-600 text-white shadow-xs'
                : 'text-slate-700 hover:bg-slate-100'
            }`}
          >
            Tải file Word / PDF tự động
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('create_exam')}
            className={`px-4 py-2 min-h-[40px] rounded-xl text-sm font-semibold transition-colors ${
              activeTab === 'create_exam'
                ? 'bg-teal-600 text-white shadow-xs'
                : 'text-slate-700 hover:bg-slate-100'
            }`}
          >
            Soạn đề &amp; Ma trận đề thi
          </button>
        </div>
      );
    }

    if (['exam_manager', 'folder_manager'].includes(activeTab)) {
      return (
        <div className="mb-5 flex flex-wrap items-center gap-2 bg-white border border-slate-200 rounded-2xl p-2 shadow-2xs">
          <button
            type="button"
            onClick={() => setActiveTab('exam_manager')}
            className="px-4 py-2 min-h-[40px] rounded-xl text-sm font-semibold transition-colors bg-teal-600 text-white shadow-xs"
          >
            Đề thi &amp; Cây thư mục ({exams.length} đề · {folders.length} thư mục)
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('question_bank')}
            className="px-4 py-2 min-h-[40px] rounded-xl text-sm font-semibold text-slate-700 hover:bg-slate-100 transition-colors"
          >
            Ngân hàng câu hỏi ({questions.length})
          </button>
        </div>
      );
    }

    return null;
  };

  const renderMainViewportContent = () => (
    <ErrorBoundary fallbackTitle="Không thể hiển thị nội dung" onResetToHome={resetToRoleHome}>
      {postSyncNotice && isAuthenticatedSession && (
        <div className="mb-4 px-4 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center justify-between gap-2">
          <span>{postSyncNotice}</span>
          <button
            type="button"
            onClick={clearPostSyncNotice}
            className="text-emerald-700 hover:text-emerald-950 font-bold text-[11px]"
          >
            Đóng
          </button>
        </div>
      )}

      {isLoadingWorkspace && isAuthenticatedSession && activeTab !== 'take_exam' && activeTab !== 'exam_landing' && (
        <div className="mb-4 px-4 py-2 rounded-xl bg-teal-50 border border-teal-200 text-teal-800 text-xs font-semibold flex items-center gap-2">
          <div className="w-3.5 h-3.5 border-2 border-teal-600 border-t-transparent rounded-full animate-spin" />
          <span>Đang đồng bộ không gian dữ liệu riêng từ Cloud Firestore...</span>
        </div>
      )}

      {/* --- DIRECT EXAM JOIN LANDING (Guests & Students) --- */}
      {activeTab === 'exam_landing' && (() => {
        const isTeacherOrAdmin = isTeacherOrAdminRole(userProfile?.role);
        const directAttemptSummary =
          directJoinExam && !isTeacherOrAdmin
            ? getStudentExamAttemptSummary(directJoinExam, submissions, activeUid || undefined)
            : null;
        return (
          <ExamJoinLanding
            exam={directJoinExam}
            examCode={directJoinCode}
            entryKind={directJoinEntryKind}
            status={directJoinStatus}
            statusMessage={directJoinMessage}
            currentUser={userProfile}
            attemptSummary={directAttemptSummary}
            isTeacherOrAdmin={isTeacherOrAdmin}
            onStartExam={(ex, name, cls) => {
              handleStartExam(ex, name, cls, directJoinOwnerId);
            }}
            onViewLatestSubmission={(sub) => {
              handleReviewSubmission(sub);
            }}
            onPasswordVerified={(unlockedExam) => {
              const sanitizedUnlocked = sanitizeExamForStudent(unlockedExam);
              // Lưu cache đề thi đã mở khóa bằng mật khẩu để F5 không cần tải lại từ Firestore
              saveExamToLocalStorageCache(sanitizedUnlocked, {
                ownerId: directJoinOwnerId || unlockedExam.ownerId,
                authScope: activeUid || 'guest',
              });
              setDirectJoinExam(sanitizedUnlocked);
              setDirectJoinStatus('found');
              setDirectJoinMessage(undefined);
            }}
            onRequestLoginForProtectedExam={() => {
              const entry = extractExamEntryFromLocation(window.location);
              if (entry && entry.kind !== 'invalidPublicUrl') {
                setPendingExamEntryAfterAuth(entry);
              } else if (directJoinCode) {
                setPendingExamEntryAfterAuth({
                  value: directJoinCode,
                  kind: directJoinEntryKind,
                });
              }
              setGuestExamMode(false);
              setActiveTab('dashboard');
            }}
            onRetryLookup={() =>
              void resolveDirectExamByCode(directJoinCode, directJoinEntryKind, {
                forceRefresh: true,
              })
            }
            onBackToHome={() => {
              if (isAuthenticatedSession && userProfile) {
                resetToRoleHome();
              } else {
                handleExitGuestModeToAuth();
              }
            }}
          />
        );
      })()}

      {/* --- SHARED EXAM TAKING & RESULT VIEWS --- */}
      {activeTab === 'take_exam' &&
        (activeExamForTaking ? (() => {
          const isTeacherOrAdmin = isTeacherOrAdminRole(userProfile?.role);
          const takingAttemptSummary = !isTeacherOrAdmin
            ? getStudentExamAttemptSummary(activeExamForTaking, submissions, activeUid || undefined)
            : null;
          return (
            <ExamTaker
              exam={activeExamForTaking}
              studentName={activeStudentName || userProfile?.name || 'Thí sinh'}
              studentClass={activeStudentClass || userProfile?.className || 'Tự do'}
              attemptNumber={takingAttemptSummary?.nextAttemptNumber ?? 1}
              maxAttempts={normalizeMaxAttempts(activeExamForTaking.maxAttempts)}
              onFinishExam={handleFinishExam}
              onExitWithoutSave={() => {
                directLookupInFlightRef.current = null;
                lastLoadedDirectExamKeyRef.current = null;
                if (isAuthenticatedSession && userProfile) {
                  clearExamUrlParam();
                  setGuestExamMode(false);
                  setActiveTab(
                    isTeacherOrAdminRole(userProfile.role)
                      ? 'exam_manager'
                      : 'student_home',
                    { skipGuard: true }
                  );
                } else {
                  handleExitGuestModeToAuth();
                }
              }}
            />
          );
        })() : (
          <div className="max-w-xl mx-auto py-12 px-4 text-center bg-white border border-slate-200 rounded-3xl shadow-lg space-y-4">
            <h2 className="text-lg font-extrabold text-slate-900">Không tìm thấy phiên làm bài</h2>
            <p className="text-xs text-slate-600">Vui lòng chọn hoặc nhập mã bài thi để bắt đầu lại.</p>
            <button
              type="button"
              onClick={resetToRoleHome}
              className="px-5 py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold"
            >
              Quay về trang chủ
            </button>
          </div>
        ))}

      {activeTab === 'review_submission' &&
        (reviewSubmission ? (() => {
          const isTeacherOrAdmin = isTeacherOrAdminRole(userProfile?.role);
          const resolvedReviewExam =
            reviewExamOverride ||
            (directJoinExam && doesSubmissionMatchExam(reviewSubmission, directJoinExam, { ignoreOwnerMismatch: true })
              ? directJoinExam
              : undefined) ||
            assignedExams.find((a) =>
              doesSubmissionMatchExam(reviewSubmission, a.exam, { ignoreOwnerMismatch: true })
            )?.exam ||
            exams.find((e) =>
              doesSubmissionMatchExam(reviewSubmission, e, { ignoreOwnerMismatch: true })
            );
          const subsForCount =
            !submitSyncError &&
            reviewSubmission.status !== 'in_progress' &&
            !submissions.some((s) => s.id === reviewSubmission.id)
              ? [reviewSubmission, ...submissions]
              : submissions;
          const reviewAttemptSummary =
            !reviewIsTeacherPreview && !isTeacherOrAdmin && resolvedReviewExam
              ? getStudentExamAttemptSummary(
                  resolvedReviewExam,
                  subsForCount,
                  activeUid || reviewSubmission.studentId || undefined
                )
              : null;
          const handleRetakeReviewedExam =
            resolvedReviewExam && reviewAttemptSummary?.canAttempt
              ? () => {
                  const hasReadyQuestions =
                    Array.isArray(resolvedReviewExam.questions) &&
                    resolvedReviewExam.questions.length > 0;
                  if (hasReadyQuestions && !resolvedReviewExam.requiresPassword) {
                    handleStartExam(
                      resolvedReviewExam,
                      reviewSubmission.studentName || userProfile?.name || 'Thí sinh',
                      reviewSubmission.studentClass || userProfile?.className || 'Tự do',
                      resolvedReviewExam.ownerId || reviewSubmission.ownerId
                    );
                  } else if (resolvedReviewExam.code || reviewSubmission.examCode) {
                    const codeToOpen = resolvedReviewExam.code || reviewSubmission.examCode;
                    void resolveDirectExamByCode(
                      codeToOpen,
                      isValidPublicExamCode(codeToOpen) ? 'publicCode' : 'examCode'
                    );
                  }
                }
              : undefined;

          return (
            <ExamResultView
              submission={reviewSubmission}
              exam={reviewExamOverride}
              answerReviewCheck={reviewAnswerCheck}
              attemptSummary={reviewAttemptSummary}
              submitSyncError={submitSyncError}
              isRetryingSubmit={isRetryingSubmit}
              onRetrySubmit={pendingCloudSubmitPayload ? () => void handleRetryCloudSubmission() : undefined}
              onRetakeExam={handleRetakeReviewedExam}
              isTeacherPreview={reviewIsTeacherPreview}
              onUnlockAnswers={(hydrated) => setReviewExamOverride(hydrated)}
              onBackToHome={() => {
                if (isAuthenticatedSession && userProfile) {
                  clearExamUrlParam();
                  setGuestExamMode(false);
                  setActiveTab(
                    isTeacherOrAdminRole(userProfile.role)
                      ? 'exam_manager'
                      : 'student_home'
                  );
                } else {
                  handleExitGuestModeToAuth();
                }
              }}
            />
          );
        })() : (
          <div className="max-w-xl mx-auto py-12 px-4 text-center bg-white border border-slate-200 rounded-3xl shadow-lg space-y-4">
            <h2 className="text-lg font-extrabold text-slate-900">Chưa có dữ liệu bài làm để xem lại</h2>
            <button
              type="button"
              onClick={resetToRoleHome}
              className="px-5 py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold"
            >
              Quay về trang chủ
            </button>
          </div>
        ))}

      {/* --- AUTHENTICATED TEACHER & ADMIN WORKSPACE VIEWS --- */}
      {isAuthenticatedSession &&
        userProfile &&
        isTeacherOrAdminRole(userProfile.role) &&
        !['exam_landing', 'take_exam', 'review_submission'].includes(activeTab) && (
          <ProtectedRoute
            allowedRoles={['teacher', 'admin', 'super_admin']}
            onBackHome={resetToRoleHome}
          >
            {renderWorkspaceSubNav()}

            {isSuperAdminUser(userProfile) &&
              (activeTab === 'admin_dashboard' ||
                activeTab === 'admin_users' ||
                activeTab === 'admin_curriculum' ||
                activeTab === 'city_admin_panel') &&
              (isAdminClaimVerified ? (
                activeTab === 'admin_curriculum' ? (
                  <CurriculumCatalogManager
                    currentUser={userProfile}
                    subjects={mergedSubjects}
                  />
                ) : (
                  <AdminDashboard
                    currentUser={userProfile}
                    questions={questions}
                    exams={exams}
                    submissions={submissions}
                    folders={folders}
                    sectionFocus={
                      activeTab === 'city_admin_panel'
                        ? 'city_governance'
                        : activeTab === 'admin_users'
                        ? 'users'
                        : 'overview'
                    }
                    onNavigate={(tab) => setActiveTab(tab)}
                    onDataResetOrRestored={reloadDataFromStorage}
                    onExamCloned={(clonedExam) => {
                      setExams((prev) => {
                        const updated = [
                          clonedExam,
                          ...prev.filter((e) => e.id !== clonedExam.id),
                        ];
                        if (activeUid) {
                          StorageService.saveExams(updated, activeUid);
                        }
                        return updated;
                      });
                    }}
                    onQuestionCloned={(clonedQuestion) => {
                      if (activeUid) {
                        StorageService.addQuestion(clonedQuestion, activeUid);
                      }
                      setQuestions((prev) => [
                        clonedQuestion,
                        ...prev.filter((item) => item.id !== clonedQuestion.id),
                      ]);
                    }}
                    onExamShareStatusChanged={(examId, nextStatus, reviewNote) => {
                      setExams((prev) => {
                        const updated = prev.map((ex) =>
                          ex.id === examId
                            ? {
                                ...ex,
                                share_status: nextStatus,
                                ...(nextStatus === 'city_public'
                                  ? { cityApprovedAt: new Date().toISOString() }
                                  : {}),
                                ...(reviewNote ? { cityReviewNote: reviewNote } : {}),
                                updatedAt: new Date().toISOString(),
                              }
                            : ex
                        );
                        if (activeUid) {
                          StorageService.saveExams(updated, activeUid);
                        }
                        return updated;
                      });
                    }}
                    onQuestionCityStatusChanged={(questionIds, nextStatus) => {
                      const idSet = new Set(questionIds);
                      setQuestions((prev) => {
                        let changed = false;
                        const updated = prev.map((item) => {
                          if (!idSet.has(item.id)) return item;
                          changed = true;
                          return {
                            ...item,
                            cityStatus: nextStatus,
                            updatedAt: new Date().toISOString(),
                          };
                        });
                        if (changed && activeUid) {
                          StorageService.saveQuestions(updated, activeUid);
                        }
                        return changed ? updated : prev;
                      });
                    }}
                  />
                )
              ) : (
                <div className="max-w-lg mx-auto my-10 bg-white border border-rose-200 rounded-3xl p-7 shadow-sm text-center space-y-4">
                  <h2 className="text-base font-extrabold text-slate-900">
                    Chưa xác thực quyền Super Admin
                  </h2>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Phiên Firebase Authentication của bạn được giữ nguyên, nhưng tài khoản chưa được xác nhận quyền Super Admin hợp lệ. Vui lòng nhấn làm mới phiên để đồng bộ lại quyền.
                  </p>
                  <button
                    type="button"
                    onClick={() => void refreshProfile()}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold"
                  >
                    Làm mới phiên &amp; Kiểm tra lại
                  </button>
                </div>
              ))}

            {activeTab === 'dashboard' && (
              <TeacherDashboard
                currentUser={userProfile}
                questions={questions}
                exams={exams}
                submissions={submissions}
                enrollments={enrollments}
                classesCount={classes.length}
                isSeedingSamples={isSeedingSamples}
                onNavigate={(tab) => setActiveTab(tab)}
                onOpenExamResults={handleOpenExamResults}
                onTogglePublish={handleToggleExamPublish}
                onSeedStarterSamples={handleSeedStarterSamples}
              />
            )}

            {activeTab === 'upload_exam' && (
              <ExamUploader
                onSaveToQuestionBank={handleSaveQuestionsToBank}
                onCreateExamFromParsed={handleCreateExamFromParsed}
                onFileParsedRecord={handleFileParsedRecord}
              />
            )}

            {activeTab === 'shuffle_exam' && (
              <ShuffleExamTab
                exams={exams}
                defaultSchoolName={userProfile.school || ''}
              />
            )}

            {activeTab === 'question_bank' && (
              <QuestionBank
                questions={questions}
                folders={folders}
                subjects={mergedSubjects}
                currentUserId={activeUid}
                onAddSubject={handleAddSubject}
                onAddQuestion={handleAddQuestion}
                onAddQuestionsBatch={handleAddQuestionsBatch}
                onUpdateQuestion={handleUpdateQuestion}
                onToggleQuestionCityShare={handleToggleQuestionCityShare}
                onDeleteQuestion={handleDeleteQuestion}
                onBulkDeleteQuestions={handleBulkDeleteQuestions}
                onCreateExamFromSelected={handleCreateExamFromSelected}
              />
            )}

            {activeTab === 'city_exam_bank' && (
              <CityExamRepository
                currentUser={userProfile}
                onExamCloned={(clonedExam) => {
                  if (activeUid) {
                    StorageService.addExam(clonedExam, activeUid);
                  }
                  setExams((prev) => [clonedExam, ...prev.filter((e) => e.id !== clonedExam.id)]);
                }}
                onQuestionCloned={(clonedQuestion) => {
                  if (activeUid) {
                    StorageService.addQuestion(clonedQuestion, activeUid);
                  }
                  setQuestions((prev) => [
                    clonedQuestion,
                    ...prev.filter((item) => item.id !== clonedQuestion.id),
                  ]);
                }}
                onExamShareStatusChanged={(examId, nextStatus, reviewNote) => {
                  setExams((prev) => {
                    const updated = prev.map((ex) =>
                      ex.id === examId
                        ? {
                            ...ex,
                            share_status: nextStatus,
                            ...(nextStatus === 'city_public'
                              ? { cityApprovedAt: new Date().toISOString() }
                              : {}),
                            ...(reviewNote ? { cityReviewNote: reviewNote } : {}),
                            updatedAt: new Date().toISOString(),
                          }
                        : ex
                    );
                    if (activeUid) {
                      StorageService.saveExams(updated, activeUid);
                    }
                    return updated;
                  });
                }}
                onQuestionCityStatusChanged={(questionIds, nextStatus) => {
                  const idSet = new Set(questionIds);
                  setQuestions((prev) => {
                    let changed = false;
                    const updated = prev.map((item) => {
                      if (!idSet.has(item.id)) return item;
                      changed = true;
                      return {
                        ...item,
                        cityStatus: nextStatus,
                        updatedAt: new Date().toISOString(),
                      };
                    });
                    if (changed && activeUid) {
                      StorageService.saveQuestions(updated, activeUid);
                    }
                    return changed ? updated : prev;
                  });
                }}
                onOpenPersonalExams={() => setActiveTab('exam_manager')}
                onOpenPersonalQuestionBank={() => setActiveTab('question_bank')}
              />
            )}

            {activeTab === 'create_exam' && (
              <ExamCreator
                key={`${creatorInitialFolderId || 'root'}_${creatorInitialQuestions.length}_${creatorInitialTitle}`}
                initialTitle={creatorInitialTitle || 'Đề kiểm tra mới'}
                initialQuestions={creatorInitialQuestions}
                initialGrade={creatorInitialGrade}
                initialFolderId={creatorInitialFolderId}
                folders={folders}
                bankQuestions={questions}
                subjects={mergedSubjects}
                currentUserId={activeUid}
                currentUserName={userProfile.name}
                currentUserSchool={userProfile.school}
                currentUserDepartment={userProfile.department}
                onSaveExam={handleSaveExam}
                onCancel={() => setActiveTab('exam_manager')}
              />
            )}

            {(activeTab === 'exam_manager' || activeTab === 'folder_manager' || activeTab === 'online_exams') && (
              <ExamManager
                exams={exams}
                folders={folders}
                submissions={submissions}
                currentUserId={activeUid}
                currentUser={userProfile}
                userRole={isSuperAdminUser(userProfile) ? 'admin' : 'teacher'}
                mode={activeTab === 'online_exams' ? 'online' : 'all'}
                activeFolderId={currentFolderId}
                onActiveFolderChange={setCurrentFolderId}
                autoOpenShareExamId={autoOpenShareExamId}
                onClearAutoOpenShare={() => setAutoOpenShareExamId(null)}
                onCreateNew={(folderId) => {
                  const targetFolder = normalizeFolderId(folderId);
                  setCurrentFolderId(targetFolder);
                  setCreatorInitialQuestions([]);
                  setCreatorInitialTitle('Đề kiểm tra mới');
                  setCreatorInitialFolderId(targetFolder);
                  setActiveTab('create_exam');
                }}
                onOpenResults={handleOpenExamResults}
                onTakeExamAsPreview={(ex) => handleStartExam(ex, userProfile.name, 'Giáo viên xem thử', activeUid)}
                onTogglePublish={handleToggleExamPublish}
                onExamUpdated={handleExamUpdated}
                onSubmissionsRegraded={handleSubmissionsRegraded}
                onCreateFolder={handleCreateFolder}
                onRenameFolder={handleRenameFolder}
                onMoveFolder={handleMoveFolder}
                onDeleteFolder={handleDeleteFolder}
                onMoveExam={handleMoveExam}
                onDeleteExam={handleDeleteExam}
              />
            )}

            {activeTab === 'class_manager' && (
              <ClassManager
                currentUser={userProfile}
                classes={classes}
                enrollments={enrollments}
                exams={exams}
                submissions={submissions}
                onSaveClass={handleSaveClass}
                onDeleteClass={handleDeleteClass}
                onRemoveEnrollment={handleRemoveEnrollment}
                onRefreshHub={handleRefreshTeacherHub}
                onAddHubStudent={handleAddHubStudent}
                onImportExcelStudents={handleImportExcelStudents}
                onLearningPathSaved={handleLearningPathSaved}
              />
            )}

            {activeTab === 'exam_results' && (() => {
              const targetExam = exams.find((e) => e.id === selectedExamIdForResults) || exams[0];
              const isAdminMode = isSuperAdminUser(userProfile);
              const examSubs = targetExam
                ? submissions.filter((s) =>
                    doesSubmissionMatchExam(s, targetExam, {
                      ignoreOwnerMismatch: isAdminMode,
                    })
                  )
                : [];
              return (
                <ExamResults
                  exam={targetExam}
                  exams={exams}
                  submissions={examSubs}
                  allSubmissions={submissions}
                  enrollments={enrollments}
                  currentUserId={activeUid}
                  isAdmin={isAdminMode}
                  syncError={submissionsSyncError}
                  onSelectExam={(examId) => setSelectedExamIdForResults(examId)}
                  onInspectSubmission={(sub) => {
                    setReviewingSubmissionForTeacher(sub);
                    if (sub.examId) {
                      setSelectedExamIdForResults(sub.examId);
                    }
                    setActiveTab('teacher_submission_review');
                  }}
                  onBack={() => navigateBackOrTab('exam_manager')}
                  onShareExam={(ex) => {
                    setAutoOpenShareExamId(ex.id);
                    setActiveTab('exam_manager');
                  }}
                  onRefresh={handleRefreshTeacherSubmissions}
                  isRefreshing={isRefreshingSubmissions}
                  lastSyncedAt={lastSubmissionsSyncAt}
                />
              );
            })()}

            {activeTab === 'teacher_submission_review' && (() => {
              if (!reviewingSubmissionForTeacher) {
                return (
                  <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center space-y-4 shadow-xs">
                    <h2 className="text-lg font-bold text-slate-900">
                      Chưa chọn bài làm học sinh để xem chi tiết
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateBackOrTab('exam_results')}
                      className="px-4 py-2.5 min-h-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-sm font-semibold"
                    >
                      Quay lại danh sách kết quả
                    </button>
                  </div>
                );
              }

              const targetSub = reviewingSubmissionForTeacher;
              const cleanSubCode = normalizeExamCode(targetSub.examCode);
              const matchedExam =
                exams.find((e) => e.id === targetSub.examId) ||
                exams.find((e) => cleanSubCode && normalizeExamCode(e.code) === cleanSubCode) ||
                exams.find((e) => e.id === selectedExamIdForResults);

              return (
                <TeacherSubmissionReviewPage
                  submission={targetSub}
                  exam={matchedExam}
                  currentUserId={activeUid}
                  isAdmin={isSuperAdminUser(userProfile)}
                  onBackToStudentList={() => {
                    navigateBackOrTab('exam_results');
                  }}
                />
              );
            })()}

            {activeTab === 'user_guide' && (
              <UserGuideView
                onNavigate={(tab) => setActiveTab(tab)}
                onOpenSystemDocs={() => setIsSystemDocsOpen(true)}
              />
            )}

            {activeTab === 'system_settings' && (
              <SystemSettingsView
                currentUser={userProfile}
                onProfileUpdated={(updated) => setLocalUpdatedProfile(updated)}
                onOpenSystemDocs={() => setIsSystemDocsOpen(true)}
                onOpenAdminLegacy={
                  isSuperAdminUser(userProfile) ? () => setActiveTab('admin_dashboard') : undefined
                }
              />
            )}

            {![
              'dashboard',
              'admin_dashboard',
              'admin_users',
              'admin_curriculum',
              'city_admin_panel',
              'upload_exam',
              'shuffle_exam',
              'question_bank',
              'city_exam_bank',
              'folder_manager',
              'create_exam',
              'exam_manager',
              'online_exams',
              'class_manager',
              'exam_results',
              'teacher_submission_review',
              'user_guide',
              'system_settings',
            ].includes(activeTab) && (
              isSuperAdminUser(userProfile) ? (
                <AdminDashboard
                  currentUser={userProfile}
                  questions={questions}
                  exams={exams}
                  submissions={submissions}
                  folders={folders}
                  onNavigate={(tab) => setActiveTab(tab)}
                  onDataResetOrRestored={reloadDataFromStorage}
                />
              ) : (
                <TeacherDashboard
                  currentUser={userProfile}
                  questions={questions}
                  exams={exams}
                  submissions={submissions}
                  enrollments={enrollments}
                  classesCount={classes.length}
                  isSeedingSamples={isSeedingSamples}
                  onNavigate={(tab) => setActiveTab(tab)}
                  onOpenExamResults={handleOpenExamResults}
                  onTogglePublish={handleToggleExamPublish}
                  onSeedStarterSamples={handleSeedStarterSamples}
                />
              )
            )}
          </ProtectedRoute>
        )}

      {/* --- AUTHENTICATED STUDENT VIEWS --- */}
      {isAuthenticatedSession &&
        userProfile?.role === 'student' &&
        !['exam_landing', 'take_exam', 'review_submission'].includes(activeTab) && (
          <ProtectedRoute allowedRoles={['student']} onBackHome={resetToRoleHome}>
            <StudentHome
              currentUser={userProfile}
              exams={exams}
              submissions={submissions}
              enrollments={enrollments}
              assignedExams={assignedExams}
              hubProfiles={studentHubProfiles}
              lastHubSyncNotice={lastHubSyncNotice}
              onJoinClassByCode={handleJoinClassByCode}
              onLinkHubProfile={handleLinkHubProfile}
              onAwardPlaygroundReward={handleAwardPlaygroundReward}
              onStartExam={handleStartExam}
              onOpenExamLanding={(code) =>
                void resolveDirectExamByCode(
                  code,
                  isValidPublicExamCode(code) ? 'publicCode' : 'examCode'
                )
              }
              onReviewSubmission={handleReviewSubmission}
              onLearningPathSaved={handleLearningPathSaved}
            />
          </ProtectedRoute>
        )}
    </ErrorBoundary>
  );

  const renderFooter = () => (
    <footer className="border-t border-slate-200 bg-white py-5 text-xs text-slate-600">
      <div className="max-w-7xl mx-auto px-4 flex flex-col md:flex-row items-center justify-between gap-4">
        <div className="text-center md:text-left space-y-1">
          <p className="font-bold text-slate-800 text-sm">
            {APP_CONFIG.APP_NAME} – {APP_CONFIG.APP_DESCRIPTION}
          </p>
          <p className="text-slate-500 flex flex-wrap items-center justify-center md:justify-start gap-2">
            <span>
              Tác giả: <strong className="text-slate-700 font-semibold">{APP_CONFIG.APP_AUTHOR}</strong>
            </span>
            <span className="hidden sm:inline">•</span>
            <span>{APP_CONFIG.APP_SCHOOL}</span>
          </p>
        </div>
        <div className="flex items-center gap-3 text-slate-500 text-xs shrink-0">
          <button
            type="button"
            onClick={() => setIsSystemDocsOpen(true)}
            className="hover:text-teal-700 font-medium transition-colors"
          >
            Hồ sơ kiến trúc &amp; Giới thiệu
          </button>
          <span>•</span>
          <span>Phiên bản {APP_CONFIG.APP_VERSION}</span>
          <span>•</span>
          <span>Bộ GD&amp;ĐT</span>
        </div>
      </div>
    </footer>
  );

  if (isWorkspaceShell && userProfile) {
    const isAdminSession = isSuperAdminUser(userProfile);
    const pendingCityExams = exams.filter((e) => e.share_status === 'pending_review');
    const workspaceNotifications: HeaderNotificationItem[] = pendingCityExams.map((exam) => ({
      id: `city_review_${exam.id}`,
      title: isAdminSession
        ? `Đề thi chờ duyệt Kho TP: ${exam.title}`
        : `Đang chờ duyệt Kho TP: ${exam.title}`,
      subtitle: `Mã phòng: ${exam.code} · Khối ${exam.grade}`,
      targetTab: isAdminSession ? 'city_exam_bank' : 'exam_manager',
    }));

    return (
      <div className="h-screen flex overflow-hidden bg-slate-50 dark:bg-slate-950 font-sans transition-colors">
        {/* Fixed Header (h-16) cố định trên cùng */}
        <Header
          workspaceMode
          currentUser={userProfile}
          isGuest={false}
          activeTab={activeTab}
          setActiveTab={(tab) => {
            setGuestExamMode(false);
            setActiveTab(tab);
          }}
          onOpenMobileMenu={() => setIsMobileSidebarOpen(true)}
          onOpenSystemDocs={() => setIsSystemDocsOpen(true)}
          onProfileUpdated={(updated) => setLocalUpdatedProfile(updated)}
          onLogout={handleLogout}
          notificationCount={workspaceNotifications.length}
          notifications={workspaceNotifications}
        />

        <WorkspaceSidebar
          activeTab={activeTab}
          userRole={userProfile.role}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
          onSelectTab={(tab) => {
            setGuestExamMode(false);
            if (tab === 'create_exam') {
              setCreatorInitialQuestions([]);
              setCreatorInitialTitle('Đề kiểm tra mới');
              setCreatorInitialFolderId(null);
            }
            setActiveTab(tab);
          }}
          onOpenSystemDocs={() => setIsSystemDocsOpen(true)}
          isMobileOpen={isMobileSidebarOpen}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
        />

        {/* Main Container: pt-16 (tránh Fixed Header) và pb-12 (tránh Fixed Footer) */}
        <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
          <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pt-16 pb-12">
            <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
              {renderMainViewportContent()}
            </div>
          </main>
        </div>

        {/* Fixed Footer (h-10) cố định dưới đáy màn hình */}
        <WorkspaceFooter />

        <SystemDesignModal isOpen={isSystemDocsOpen} onClose={() => setIsSystemDocsOpen(false)} />
        <NavigationConfirmDialog />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col font-sans transition-colors">
      {/* Global Header (Hide during ongoing exam for full concentration) */}
      {activeTab !== 'take_exam' && (
        <Header
          currentUser={userProfile}
          isGuest={!isAuthenticatedSession}
          activeTab={activeTab}
          setActiveTab={(tab) => {
            if (isAuthenticatedSession) {
              setGuestExamMode(false);
            }
            setActiveTab(tab);
          }}
          onOpenSystemDocs={() => setIsSystemDocsOpen(true)}
          onProfileUpdated={(updated) => setLocalUpdatedProfile(updated)}
          onLogout={isAuthenticatedSession ? handleLogout : undefined}
          onRequestAuth={handleExitGuestModeToAuth}
        />
      )}

      {/* Main Content Viewport */}
      <main
        className={
          activeTab === 'take_exam'
            ? 'flex-1 w-full min-h-0 flex flex-col'
            : 'flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6'
        }
      >
        {renderMainViewportContent()}
      </main>

      {/* Footer */}
      {activeTab !== 'take_exam' && renderFooter()}

      {/* System Technical Architecture & Design Modal */}
      <SystemDesignModal isOpen={isSystemDocsOpen} onClose={() => setIsSystemDocsOpen(false)} />
      <NavigationConfirmDialog />
    </div>
  );
}
