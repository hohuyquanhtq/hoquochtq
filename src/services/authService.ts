import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  updatePassword,
  updateProfile,
  EmailAuthProvider,
  reauthenticateWithCredential,
  sendEmailVerification,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  db,
  firebaseInitError,
  getFirebaseProjectInfo,
  stripUndefinedDeep,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  User,
  UserRole,
  AccountStatus,
  ClassJoinLookup,
  ClassEnrollment,
} from '../types';
import { normalizeExamCode } from '../utils/urlHelper';
import {
  DEFAULT_SUPER_ADMIN_EMAILS,
  EXPECTED_PRIMARY_ADMIN_EMAIL,
  isApprovedAccountStatus,
  isDefaultSuperAdminEmail,
  isSuperAdminDebugEnabled,
  isSuperAdminRole,
} from '../constants/superAdmin';
import {
  normalizeHubEmail,
  reconcileHubProfilesByEmailOnAuth,
  syncAndLinkStudentWithHubByEmail,
} from './hubService';
import {
  USER_PROFILE_CACHE_TTL_MS,
  getCachedValue,
  invalidateCacheByPrefix,
  removeCachedValue,
  setCachedValue,
} from '../utils/firestoreCache';
import { clearAllExamLocalStorageCaches } from '../utils/examLocalCache';

export {
  DEFAULT_SUPER_ADMIN_EMAILS,
  EXPECTED_PRIMARY_ADMIN_EMAIL,
  isApprovedAccountStatus,
  isDefaultSuperAdminEmail,
  isSuperAdminDebugEnabled,
  isSuperAdminRole,
};
const PENDING_PROFILE_STORAGE_KEY = 'hqtest_pending_profile_draft';

export interface PendingProfileDraft {
  uid: string;
  email: string;
  name: string;
  role: 'teacher' | 'student';
  phone?: string;
  school?: string;
  department?: string;
  className?: string;
  classCode?: string;
}

export interface RegisterTeacherInput {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  phone?: string;
  school?: string;
  department?: string;
}

export interface RegisterStudentInput {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  classCode?: string;
  className?: string;
}

export type ProfileErrorCategory =
  | 'profile_not_found'
  | 'read_permission_denied'
  | 'write_permission_denied'
  | 'authentication_required'
  | 'admin_not_initialized'
  | 'profile_creation_failed'
  | 'pending_approval'
  | 'locked'
  | 'rejected'
  | 'project_mismatch'
  | 'network_error'
  | 'unexpected_error';

export interface ProfileDiagnosticError {
  category: ProfileErrorCategory;
  code: string;
  operation: 'GET' | 'CREATE' | 'UPDATE' | 'LIST';
  path: string;
  projectId: string;
  databaseId: string;
  uid?: string;
  userMessage: string;
}

export class ProfileAccessError extends Error {
  public readonly diagnostic: ProfileDiagnosticError;
  constructor(diagnostic: ProfileDiagnosticError) {
    super(diagnostic.userMessage);
    this.name = 'ProfileAccessError';
    this.diagnostic = diagnostic;
  }
}

export interface AuthActionResult {
  success: boolean;
  user?: User;
  warningMessage?: string;
  profileSyncFailed?: boolean;
  verifiedFromServer?: boolean;
  errorMessage?: string;
  errorDiagnostic?: ProfileDiagnosticError;
}

export interface AccountSyncDiagnostic {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  projectId: string;
  databaseId: string;
  projectMismatchSuspected: boolean;
  userDocExists: boolean;
  userDocMissingFields: string[];
  userDocError?: ProfileDiagnosticError;
  adminDocExists: boolean;
  adminDocActive: boolean;
  adminDocError?: string;
  adminDocDiagnostic?: ProfileDiagnosticError;
  hasAdminClaim: boolean;
  hasTrustedAdminAuthority: boolean;
  existingRole?: UserRole;
  existingStatus?: AccountStatus;
  existingName?: string;
}

export interface SyncProfileByUidOptions {
  intendedRole: 'super_admin' | 'admin' | 'teacher' | 'student';
  name?: string;
  phone?: string;
  school?: string;
  department?: string;
  className?: string;
  classCode?: string;
}

export function isValidEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function classifyFirestoreOperationError(
  error: unknown,
  operation: 'GET' | 'CREATE' | 'UPDATE' | 'LIST',
  path: string,
  uid?: string
): ProfileDiagnosticError {
  const errObj = error as { code?: string; message?: string } | undefined;
  const code = (errObj?.code || 'unknown').toLowerCase();
  const rawMessage = (errObj?.message || String(error || '')).toLowerCase();
  const projectInfo = getFirebaseProjectInfo();

  let category: ProfileErrorCategory = 'unexpected_error';
  let userMessage = `Đã xảy ra lỗi không mong muốn khi ${operation} ${path} (mã lỗi: ${code}).`;

  if (
    projectInfo.projectMismatchSuspected ||
    (code.includes('not-found') && rawMessage.includes('database')) ||
    code.includes('app-not-authorized') ||
    code.includes('invalid-api-key') ||
    (code.includes('failed-precondition') && rawMessage.includes('project'))
  ) {
    category = 'project_mismatch';
    userMessage = `Firebase có thể đang kết nối nhầm Project hoặc sai Database ID (hiện tại: Project "${projectInfo.projectId}", DB "${projectInfo.databaseId}", mã lỗi: ${code}).`;
  } else if (
    code.includes('network-request-failed') ||
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    rawMessage.includes('network') ||
    rawMessage.includes('failed to fetch') ||
    rawMessage.includes('offline')
  ) {
    category = 'network_error';
    userMessage = `Lỗi kết nối mạng tới máy chủ Firebase Firestore khi thực hiện ${operation} ${path} (mã lỗi: ${code}). Vui lòng kiểm tra Internet và thử lại.`;
  } else if (code.includes('unauthenticated')) {
    category = 'authentication_required';
    userMessage = `Yêu cầu đăng nhập Firebase Authentication (Authentication required) trước khi ${operation} ${path} (mã lỗi: ${code}).`;
  } else if (
    code.includes('permission-denied') ||
    rawMessage.includes('missing or insufficient permissions')
  ) {
    if (operation === 'GET' || operation === 'LIST') {
      category = 'read_permission_denied';
      userMessage = `Không đủ quyền đọc hồ sơ — Permission denied / Missing or insufficient permissions (${operation} ${path}, mã lỗi: ${code}). Vui lòng kiểm tra Firestore Security Rules hoặc trạng thái tài khoản.`;
    } else if (operation === 'CREATE') {
      category = 'profile_creation_failed';
      userMessage = `Không thể tạo hồ sơ trên Firestore — Profile creation failed: Permission denied / Missing or insufficient permissions (${operation} ${path}, mã lỗi: ${code}).`;
    } else {
      category = 'write_permission_denied';
      userMessage = `Không đủ quyền ghi hồ sơ — Permission denied / Missing or insufficient permissions (${operation} ${path}, mã lỗi: ${code}).`;
    }
  }

  const diagnostic: ProfileDiagnosticError = {
    category,
    code,
    operation,
    path,
    projectId: projectInfo.projectId,
    databaseId: projectInfo.databaseId,
    uid,
    userMessage,
  };

  console.error('[HQTest Firestore Diagnostic]', {
    category: diagnostic.category,
    code: diagnostic.code,
    operation: diagnostic.operation,
    path: diagnostic.path,
    projectId: diagnostic.projectId,
    databaseId: diagnostic.databaseId,
    uid: diagnostic.uid,
    message: errObj?.message || String(error || ''),
  });

  return diagnostic;
}

export function mapFirebaseAuthError(error: unknown): string {
  if (error instanceof ProfileAccessError) {
    return error.diagnostic.userMessage;
  }

  const errObj = error as { code?: string; message?: string } | undefined;
  const code = (errObj?.code || '').toLowerCase();
  const rawMessage = (errObj?.message || String(error || '')).toLowerCase();

  if (code.includes('email-already-in-use')) {
    return 'Email này đã được đăng ký trước đó. Vui lòng đăng nhập hoặc sử dụng chức năng Quên mật khẩu.';
  }
  if (code.includes('invalid-email')) {
    return 'Địa chỉ email không hợp lệ. Vui lòng kiểm tra lại định dạng email.';
  }
  if (code.includes('weak-password')) {
    return 'Mật khẩu quá yếu. Vui lòng sử dụng mật khẩu có ít nhất 8 ký tự.';
  }
  if (code.includes('invalid-credential') || code.includes('invalid-login-credentials')) {
    return 'Email hoặc mật khẩu không chính xác. Vui lòng kiểm tra lại.';
  }
  if (code.includes('user-not-found')) {
    return 'Tài khoản với email này không tồn tại trong hệ thống.';
  }
  if (code.includes('wrong-password')) {
    return 'Mật khẩu chưa chính xác. Vui lòng thử lại.';
  }
  if (code.includes('user-disabled')) {
    return 'Tài khoản đã bị vô hiệu hóa bởi Quản trị viên.';
  }
  if (code.includes('too-many-requests')) {
    return 'Bạn đã thử quá nhiều lần. Vui lòng đợi vài phút rồi thử lại.';
  }
  if (code.includes('requires-recent-login')) {
    return 'Phiên đăng nhập đã cũ. Vui lòng nhập mật khẩu hiện tại hoặc đăng nhập lại để tiếp tục.';
  }
  if (code.includes('operation-not-allowed')) {
    return 'Phương thức đăng nhập Email/Mật khẩu chưa được bật trong Firebase Console (Authentication → Sign-in method).';
  }
  if (
    code.includes('network-request-failed') ||
    code.includes('unavailable') ||
    rawMessage.includes('network') ||
    rawMessage.includes('failed to fetch') ||
    rawMessage.includes('offline')
  ) {
    return 'Lỗi kết nối mạng tới máy chủ Firebase. Vui lòng kiểm tra Internet và thử lại.';
  }
  if (code.includes('permission-denied') || rawMessage.includes('missing or insufficient permissions')) {
    return 'Thao tác Firestore bị từ chối (permission-denied). Vui lòng kiểm tra Firestore Security Rules và quyền tài khoản.';
  }

  return errObj?.message || 'Đã xảy ra lỗi xác thực không mong muốn. Vui lòng thử lại.';
}

function savePendingDraft(draft: PendingProfileDraft): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      // Security: NEVER store password in storage!
      window.sessionStorage.setItem(PENDING_PROFILE_STORAGE_KEY, JSON.stringify(draft));
    }
  } catch {
    // ignore storage errors
  }
}

export function loadPendingDraft(uid?: string): PendingProfileDraft | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(PENDING_PROFILE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PendingProfileDraft;
      if (uid && parsed.uid !== uid) return null;
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function clearPendingDraft(): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(PENDING_PROFILE_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

async function enrollStudentByClassCodeInternal(
  studentUid: string,
  studentName: string,
  studentEmail: string,
  rawClassCode: string
): Promise<{ joined: boolean; className?: string; warning?: string }> {
  const code = normalizeExamCode(rawClassCode);
  if (!code || !/^[A-Z0-9-]+$/.test(code)) {
    return {
      joined: false,
      warning: `Mã lớp "${rawClassCode}" không đúng định dạng (chỉ gồm chữ in hoa, số và dấu gạch ngang). Tài khoản đã tạo thành công, bạn có thể tham gia lớp sau trong trang Học sinh.`,
    };
  }

  try {
    const joinSnap = await getDoc(doc(db, 'classJoinCodes', code));
    if (!joinSnap.exists()) {
      return {
        joined: false,
        warning: `Không tìm thấy lớp học có mã "${code}". Tài khoản đã được tạo, bạn có thể nhập lại mã lớp sau khi đăng nhập.`,
      };
    }

    const lookup = joinSnap.data() as ClassJoinLookup;
    if (!lookup.isActive) {
      return {
        joined: false,
        warning: `Lớp học "${lookup.className}" (${code}) hiện đang tạm khóa nhận học sinh mới.`,
      };
    }

    const enrollmentId = `${lookup.classId}_${studentUid}`;
    const nowIso = new Date().toISOString();
    const enrollmentPayload: ClassEnrollment & { serverJoinedAt: unknown } = {
      id: enrollmentId,
      classId: lookup.classId,
      classCode: lookup.classCode,
      className: lookup.className,
      teacherId: lookup.teacherId,
      teacherName: lookup.teacherName,
      studentId: studentUid,
      studentName: studentName.slice(0, 150),
      studentEmail: studentEmail.slice(0, 200),
      studentClassName: lookup.className.slice(0, 80),
      joinedAt: nowIso,
      serverJoinedAt: serverTimestamp(),
    };

    await setDoc(doc(db, 'classEnrollments', enrollmentId), stripUndefinedDeep(enrollmentPayload));
    return { joined: true, className: lookup.className };
  } catch (err) {
    console.warn('[HQTest Auth] Could not enroll in class code during signup:', err);
    return {
      joined: false,
      warning: `Tài khoản đã được tạo thành công nhưng chưa thể tự động vào lớp "${code}". Bạn có thể vào lớp trong mục Học sinh.`,
    };
  }
}

async function syncTeacherRecordDoc(
  uid: string,
  payload: {
    email: string;
    name?: string;
    role: 'super_admin' | 'admin' | 'teacher';
    status: AccountStatus;
    approval_status?: 'pending' | 'approved' | 'rejected';
    pilot_group?: 'host_school' | 'expanded_pilot' | 'standard';
    phone?: string;
    school?: string;
    department?: string;
    createdAt?: unknown;
  }
): Promise<void> {
  if (firebaseInitError || !uid) return;
  const nowIso = new Date().toISOString();
  const teacherRef = doc(db, 'teachers', uid);

  try {
    const existingSnap = await getDoc(teacherRef).catch(() => null);
    if (existingSnap && existingSnap.exists()) {
      const existingData = existingSnap.data() as Record<string, unknown>;
      const updatePayload = stripUndefinedDeep({
        uid: existingData.uid || uid,
        email: existingData.email || payload.email,
        ...(payload.name ? { name: payload.name.slice(0, 150) } : {}),
        role: payload.role,
        status: payload.status,
        ...(payload.approval_status ? { approval_status: payload.approval_status } : {}),
        ...(payload.pilot_group ? { pilot_group: payload.pilot_group } : {}),
        ...(payload.phone ? { phone: payload.phone.slice(0, 32) } : {}),
        ...(payload.school ? { school: payload.school.slice(0, 200) } : {}),
        ...(payload.department ? { department: payload.department.slice(0, 150) } : {}),
        createdAt: existingData.createdAt || payload.createdAt || nowIso,
        updatedAt: nowIso,
        serverUpdatedAt: serverTimestamp(),
      });
      await updateDoc(teacherRef, updatePayload);
      return;
    }

    const createPayload = stripUndefinedDeep({
      uid,
      email: payload.email,
      ...(payload.name ? { name: payload.name.slice(0, 150) } : {}),
      role: payload.role,
      status: payload.status,
      ...(payload.approval_status ? { approval_status: payload.approval_status } : {}),
      ...(payload.pilot_group ? { pilot_group: payload.pilot_group } : {}),
      ...(payload.phone ? { phone: payload.phone.slice(0, 32) } : {}),
      ...(payload.school ? { school: payload.school.slice(0, 200) } : {}),
      ...(payload.department ? { department: payload.department.slice(0, 150) } : {}),
      createdAt: payload.createdAt || nowIso,
      updatedAt: nowIso,
      serverCreatedAt: serverTimestamp(),
      serverUpdatedAt: serverTimestamp(),
    });
    await setDoc(teacherRef, createPayload);
  } catch (err) {
    console.warn('[HQTest Auth] Could not sync teachers/{uid} record:', err);
  }
}

export async function createOrSyncUserProfileDoc(
  fbUser: FirebaseUser,
  draft: Omit<PendingProfileDraft, 'uid' | 'email'>
): Promise<{ user: User; warningMessage?: string }> {
  const nowIso = new Date().toISOString();
  const email = normalizeHubEmail(fbUser.email);
  const isDefaultSuperAdmin = isDefaultSuperAdminEmail(email);

  const safeRole: UserRole = isDefaultSuperAdmin
    ? 'super_admin'
    : draft.role === 'teacher'
    ? 'teacher'
    : 'student';
  const initialStatus: AccountStatus = isDefaultSuperAdmin
    ? 'approved'
    : safeRole === 'teacher'
    ? 'pending'
    : 'active';

  let resolvedClassName = (draft.className || '').trim();
  const typedManualClassName = safeRole === 'student' && resolvedClassName ? resolvedClassName : undefined;
  let warningMessage: string | undefined;

  const userPayload = stripUndefinedDeep({
    uid: fbUser.uid,
    email,
    name: draft.name.trim().slice(0, 150) || email.split('@')[0] || 'Người dùng HQTest',
    role: safeRole,
    status: initialStatus,
    ...(isDefaultSuperAdmin
      ? {
          approval_status: 'approved' as const,
          pilot_group: 'host_school' as const,
        }
      : safeRole === 'teacher'
      ? {
          approval_status: 'pending' as const,
          pilot_group: 'standard' as const,
        }
      : {}),
    ...(draft.phone?.trim() ? { phone: draft.phone.trim().slice(0, 32) } : {}),
    ...(draft.school?.trim() ? { school: draft.school.trim().slice(0, 200) } : {}),
    ...(draft.department?.trim() ? { department: draft.department.trim().slice(0, 150) } : {}),
    ...(resolvedClassName ? { className: resolvedClassName.slice(0, 80) } : {}),
    ...(typedManualClassName ? { manualClassName: typedManualClassName.slice(0, 80) } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    serverCreatedAt: serverTimestamp(),
    serverUpdatedAt: serverTimestamp(),
  });

  await setDoc(doc(db, 'users', fbUser.uid), userPayload);

  if (isDefaultSuperAdmin || safeRole === 'teacher') {
    await syncTeacherRecordDoc(fbUser.uid, {
      email,
      name: userPayload.name,
      role: isDefaultSuperAdmin ? 'super_admin' : 'teacher',
      status: initialStatus,
      approval_status: isDefaultSuperAdmin ? 'approved' : 'pending',
      pilot_group: isDefaultSuperAdmin ? 'host_school' : 'standard',
      phone: draft.phone?.trim(),
      school: draft.school?.trim(),
      department: draft.department?.trim(),
      createdAt: nowIso,
    });
  }

  if (safeRole === 'student' && draft.classCode?.trim()) {
    const enrollRes = await enrollStudentByClassCodeInternal(
      fbUser.uid,
      userPayload.name,
      email,
      draft.classCode.trim()
    );
    if (enrollRes.joined && enrollRes.className) {
      resolvedClassName = enrollRes.className;
      await updateDoc(doc(db, 'users', fbUser.uid), {
        className: resolvedClassName.slice(0, 80),
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      }).catch(() => {});
    } else if (enrollRes.warning) {
      warningMessage = enrollRes.warning;
    }
  }

  clearPendingDraft();

  return {
    user: {
      id: fbUser.uid,
      uid: fbUser.uid,
      name: userPayload.name,
      email,
      role: safeRole,
      status: initialStatus,
      ...(isDefaultSuperAdmin
        ? { approval_status: 'approved' as const, pilot_group: 'host_school' as const }
        : safeRole === 'teacher'
        ? { approval_status: 'pending' as const, pilot_group: 'standard' as const }
        : {}),
      phone: userPayload.phone,
      school: userPayload.school,
      department: userPayload.department,
      className: resolvedClassName || userPayload.className,
      manualClassName: typedManualClassName,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    warningMessage,
  };
}

function toIsoString(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val.trim() || undefined;
  if (val instanceof Date) return isNaN(val.getTime()) ? undefined : val.toISOString();
  if (typeof val === 'object') {
    const maybeTs = val as { toDate?: () => Date; seconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      const d = maybeTs.toDate();
      return isNaN(d.getTime()) ? undefined : d.toISOString();
    }
    if (typeof maybeTs.seconds === 'number') {
      const d = new Date(maybeTs.seconds * 1000);
      return isNaN(d.getTime()) ? undefined : d.toISOString();
    }
  }
  return undefined;
}

function parseUserDoc(
  uid: string,
  fbUser: FirebaseUser,
  raw: Record<string, unknown>,
  hasTrustedAdminAuthority: boolean
): User {
  const cleanEmail = String(raw.email || fbUser.email || '').trim().toLowerCase();
  const isAllowlistedSuperAdmin = isDefaultSuperAdminEmail(cleanEmail);

  const role: UserRole =
    hasTrustedAdminAuthority || isAllowlistedSuperAdmin
      ? 'super_admin'
      : ((raw.role as UserRole) || 'student');
  const status: AccountStatus =
    hasTrustedAdminAuthority || isAllowlistedSuperAdmin
      ? 'approved'
      : ((raw.status as AccountStatus) || (role === 'teacher' ? 'pending' : 'active'));

  const cleanName =
    String(raw.name || fbUser.displayName || '').trim() ||
    cleanEmail.split('@')[0] ||
    'Người dùng HQTest';

  const rawApproval = raw.approval_status;
  const approval_status =
    hasTrustedAdminAuthority || isAllowlistedSuperAdmin
      ? ('approved' as const)
      : rawApproval === 'pending' || rawApproval === 'approved' || rawApproval === 'rejected'
      ? rawApproval
      : role === 'teacher'
      ? isApprovedAccountStatus(status)
        ? 'approved'
        : status === 'rejected'
        ? 'rejected'
        : 'pending'
      : undefined;

  const rawPilotGroup = raw.pilot_group;
  const pilot_group =
    rawPilotGroup === 'host_school' ||
    rawPilotGroup === 'expanded_pilot' ||
    rawPilotGroup === 'standard'
      ? rawPilotGroup
      : isSuperAdminRole(role)
      ? 'host_school'
      : role === 'teacher'
      ? 'standard'
      : undefined;

  return {
    id: uid,
    uid,
    email: cleanEmail,
    name: cleanName,
    role,
    status,
    approval_status,
    pilot_group,
    department: typeof raw.department === 'string' ? raw.department : undefined,
    phone: typeof raw.phone === 'string' ? raw.phone : undefined,
    school: typeof raw.school === 'string' ? raw.school : undefined,
    className: typeof raw.className === 'string' ? raw.className : undefined,
    manualClassName: typeof raw.manualClassName === 'string' ? raw.manualClassName : undefined,
    hubClassCode: typeof raw.hubClassCode === 'string' ? raw.hubClassCode : undefined,
    hubClassName: typeof raw.hubClassName === 'string' ? raw.hubClassName : undefined,
    hubStudentCode: typeof raw.hubStudentCode === 'string' ? raw.hubStudentCode : undefined,
    hubSynced: raw.hubSynced === true,
    hubSyncedAt: toIsoString(raw.hubSyncedAt),
    hubProfileDocId: typeof raw.hubProfileDocId === 'string' ? raw.hubProfileDocId : undefined,
    approvedBy: typeof raw.approvedBy === 'string' ? raw.approvedBy : undefined,
    approvedAt: toIsoString(raw.approvedAt),
    createdAt: toIsoString(raw.createdAt) || new Date().toISOString(),
    updatedAt: toIsoString(raw.updatedAt),
  };
}

interface TrustedAdminStatus {
  adminDocExists: boolean;
  adminDocActive: boolean;
  adminDocError?: string;
  adminDocDiagnostic?: ProfileDiagnosticError;
  hasAdminClaim: boolean;
  claimApiError?: string;
}

const inFlightAdminClaimSyncs = new Map<string, Promise<TrustedAdminStatus>>();

async function callSetAdminClaimsApi(fbUser: FirebaseUser): Promise<{
  ok: boolean;
  errorMessage?: string;
}> {
  try {
    const idToken = await fbUser.getIdToken();
    const response = await fetch('/api/admin/set-claims', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({}),
    });

    const payload = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      success?: boolean;
      error?: string;
    };

    if (!response.ok || payload.ok === false) {
      return {
        ok: false,
        errorMessage:
          (typeof payload.error === 'string' && payload.error.trim()) ||
          `Không thể thiết lập quyền Admin từ máy chủ (HTTP ${response.status}).`,
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      errorMessage:
        err instanceof Error && err.message
          ? `Không thể kết nối API cấp quyền Admin (/api/admin/set-claims): ${err.message}`
          : 'Không thể kết nối API cấp quyền Admin (/api/admin/set-claims).',
    };
  }
}

async function readTrustedAdminStatusInternal(
  fbUser: FirebaseUser,
  options?: { attemptClaimApi?: boolean; forceTokenRefresh?: boolean }
): Promise<TrustedAdminStatus> {
  let hasAdminClaim = false;
  let adminDocExists = false;
  let adminDocActive = false;
  let adminDocError: string | undefined;
  let adminDocDiagnostic: ProfileDiagnosticError | undefined;
  let claimApiError: string | undefined;

  const adminPath = `admins/${fbUser.uid}`;
  const authEmail = (fbUser.email || '').trim().toLowerCase();

  try {
    if (options?.forceTokenRefresh) {
      await fbUser.getIdToken(true).catch(() => {});
    }
    const tokenResult = await fbUser.getIdTokenResult();
    hasAdminClaim =
      tokenResult?.claims?.admin === true ||
      isSuperAdminRole(tokenResult?.claims?.role as string | undefined);
  } catch {
    hasAdminClaim = false;
  }

  const isAllowlisted = isDefaultSuperAdminEmail(authEmail);

  try {
    const adminRef = doc(db, 'admins', fbUser.uid);
    const adminSnap = options?.forceTokenRefresh
      ? await getDocFromServer(adminRef).catch((serverErr) => {
          const code = ((serverErr as { code?: string })?.code || '').toLowerCase();
          if (code.includes('unavailable')) {
            return getDoc(adminRef);
          }
          throw serverErr;
        })
      : await getDoc(adminRef);
    adminDocExists = adminSnap.exists();
    if (adminSnap.exists()) {
      const data = adminSnap.data() as Record<string, unknown>;
      const docUid = typeof data.uid === 'string' ? data.uid.trim() : '';
      const docEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
      const isUidOk = !docUid || docUid === fbUser.uid;
      const isEmailOk = !docEmail || (Boolean(authEmail) && docEmail === authEmail);
      const isRoleOk = isSuperAdminRole(data.role as string | undefined);
      const isActiveOk = data.isActive === true || data.active === true;

      adminDocActive = isUidOk && isEmailOk && isRoleOk && isActiveOk;

      if (!adminDocActive) {
        const mismatches: string[] = [];
        if (!isUidOk) mismatches.push('uid không khớp');
        if (!isEmailOk) mismatches.push('email không khớp Firebase Auth');
        if (!isRoleOk) mismatches.push('role != "super_admin" / "admin"');
        if (!isActiveOk) mismatches.push('isActive != true');
        adminDocError = `Document admins/${fbUser.uid} chưa hợp lệ (${mismatches.join(', ')}).`;
      }
    }
  } catch (err) {
    // Never disrupt regular students/teachers when probing admins/{uid}
    if (isAllowlisted || options?.attemptClaimApi) {
      adminDocDiagnostic = classifyFirestoreOperationError(err, 'GET', adminPath, fbUser.uid);
      adminDocError = adminDocDiagnostic.userMessage;
    }
  }

  // Only invoke server claim setup for verified allowlisted Super Admins or active admins/{uid} records
  const shouldAttemptClaimSetup =
    !hasAdminClaim &&
    Boolean(isAllowlisted || adminDocActive || (options?.attemptClaimApi && adminDocExists));

  if (shouldAttemptClaimSetup) {
    const apiRes = await callSetAdminClaimsApi(fbUser);
    if (apiRes.ok) {
      try {
        await fbUser.getIdToken(true);
        const refreshedTokenResult = await fbUser.getIdTokenResult();
        hasAdminClaim =
          refreshedTokenResult?.claims?.admin === true ||
          isSuperAdminRole(refreshedTokenResult?.claims?.role as string | undefined);
      } catch (err) {
        claimApiError =
          err instanceof Error
            ? `Không thể làm mới ID Token sau khi cấp quyền Admin: ${err.message}`
            : 'Không thể làm mới ID Token sau khi cấp quyền Admin.';
      }
    } else {
      claimApiError = apiRes.errorMessage;
    }
  }

  return {
    adminDocExists,
    adminDocActive,
    adminDocError,
    adminDocDiagnostic,
    hasAdminClaim,
    claimApiError,
  };
}

async function readTrustedAdminStatus(
  fbUser: FirebaseUser,
  options?: { attemptClaimApi?: boolean; forceTokenRefresh?: boolean }
): Promise<TrustedAdminStatus> {
  const inflightKey = fbUser.uid;
  const existing = inFlightAdminClaimSyncs.get(inflightKey);
  if (existing) {
    return existing;
  }

  const task = readTrustedAdminStatusInternal(fbUser, options).finally(() => {
    inFlightAdminClaimSyncs.delete(inflightKey);
  });
  inFlightAdminClaimSyncs.set(inflightKey, task);
  return task;
}

export async function verifyCurrentUserAdminClaim(): Promise<{
  isAdmin: boolean;
  errorMessage?: string;
}> {
  const currentUser = auth?.currentUser;
  if (firebaseInitError || !currentUser) {
    return { isAdmin: false, errorMessage: 'Chưa đăng nhập Firebase Authentication.' };
  }
  const status = await readTrustedAdminStatus(currentUser, {
    attemptClaimApi: true,
    forceTokenRefresh: true,
  });
  return {
    isAdmin: status.hasAdminClaim,
    errorMessage: status.hasAdminClaim
      ? undefined
      : status.claimApiError || status.adminDocError || 'Tài khoản chưa có quyền Admin (token.claims.admin != true).',
  };
}

export async function inspectAccountSyncStatus(
  fbUser: FirebaseUser,
  forceTokenRefresh = false
): Promise<AccountSyncDiagnostic> {
  if (forceTokenRefresh) {
    await fbUser.reload().catch(() => {});
    await fbUser.getIdToken(true).catch(() => {});
  }

  const projectInfo = getFirebaseProjectInfo();
  const userPath = `users/${fbUser.uid}`;

  let userSnapExists = false;
  let raw: Record<string, unknown> | null = null;
  let userDocError: ProfileDiagnosticError | undefined;

  try {
    const userRef = doc(db, 'users', fbUser.uid);
    const userSnap = forceTokenRefresh
      ? await getDocFromServer(userRef).catch((serverErr) => {
          const code = ((serverErr as { code?: string })?.code || '').toLowerCase();
          if (code.includes('unavailable')) {
            return getDoc(userRef);
          }
          throw serverErr;
        })
      : await getDoc(userRef);
    userSnapExists = userSnap.exists();
    raw = userSnap.exists() ? (userSnap.data() as Record<string, unknown>) : null;
  } catch (err) {
    userDocError = classifyFirestoreOperationError(err, 'GET', userPath, fbUser.uid);
  }

  const adminInfo = await readTrustedAdminStatus(fbUser, {
    attemptClaimApi: isSuperAdminRole(raw?.role as string | undefined) || forceTokenRefresh,
    forceTokenRefresh,
  });

  const requiredFields = [
    'uid',
    'email',
    'role',
    'status',
    'createdAt',
    'updatedAt',
  ];
  const userDocMissingFields = raw
    ? requiredFields.filter((field) => raw![field] === undefined || raw![field] === null || raw![field] === '')
    : requiredFields;

  const existingRole = typeof raw?.role === 'string' ? (raw.role as UserRole) : undefined;
  const existingStatus = typeof raw?.status === 'string' ? (raw.status as AccountStatus) : undefined;
  const existingName = typeof raw?.name === 'string' ? raw.name : undefined;

  const cleanAuthEmail = (fbUser.email || '').trim().toLowerCase();
  const hasTrustedAdminAuthority =
    adminInfo.hasAdminClaim ||
    adminInfo.adminDocActive ||
    isDefaultSuperAdminEmail(cleanAuthEmail);

  return {
    uid: fbUser.uid,
    email: cleanAuthEmail,
    emailVerified: Boolean(fbUser.emailVerified),
    displayName: (fbUser.displayName || '').trim(),
    projectId: projectInfo.projectId,
    databaseId: projectInfo.databaseId,
    projectMismatchSuspected: projectInfo.projectMismatchSuspected,
    userDocExists: userSnapExists,
    userDocMissingFields,
    userDocError,
    adminDocExists: adminInfo.adminDocExists,
    adminDocActive: adminInfo.adminDocActive,
    adminDocError: adminInfo.claimApiError || adminInfo.adminDocError,
    adminDocDiagnostic: adminInfo.adminDocDiagnostic,
    hasAdminClaim: adminInfo.hasAdminClaim,
    hasTrustedAdminAuthority,
    existingRole,
    existingStatus,
    existingName,
  };
}

const inFlightProfileFetches = new Map<string, Promise<User | null>>();

export async function fetchUserProfileFromFirestore(
  fbUser: FirebaseUser,
  forceServer = false
): Promise<User | null> {
  if (firebaseInitError || !fbUser?.uid) return null;

  const profileCacheKey = `user_profile:${fbUser.uid}`;
  if (!forceServer) {
    const cachedProfile = getCachedValue<User>(profileCacheKey);
    if (cachedProfile && cachedProfile.uid === fbUser.uid) {
      return cachedProfile;
    }
  }

  const inflightKey = `${fbUser.uid}:${forceServer ? 'server' : 'cache'}`;
  const existingTask = inFlightProfileFetches.get(inflightKey);
  if (existingTask) return existingTask;

  const task = fetchUserProfileFromFirestoreInternal(fbUser, forceServer).then((resolved) => {
    if (resolved && resolved.uid === fbUser.uid) {
      setCachedValue(profileCacheKey, resolved, USER_PROFILE_CACHE_TTL_MS);
    }
    return resolved;
  }).finally(() => {
    inFlightProfileFetches.delete(inflightKey);
  });

  inFlightProfileFetches.set(inflightKey, task);
  return task;
}

async function fetchUserProfileFromFirestoreInternal(
  fbUser: FirebaseUser,
  forceServer = false
): Promise<User | null> {
  const userPath = `users/${fbUser.uid}`;
  const userRef = doc(db, 'users', fbUser.uid);
  const cleanEmail = (fbUser.email || '').trim().toLowerCase();
  const isAllowlistedSuperAdmin = isDefaultSuperAdminEmail(cleanEmail);

  let userSnap: Awaited<ReturnType<typeof getDoc>> | null = null;
  let readError: unknown = null;
  try {
    userSnap = forceServer ? await getDocFromServer(userRef) : await getDoc(userRef);
  } catch (err) {
    readError = err;
    if (!isAllowlistedSuperAdmin) {
      const diag = classifyFirestoreOperationError(err, 'GET', userPath, fbUser.uid);
      throw new ProfileAccessError(diag);
    }
    console.warn('[HQTest Auth] GET users/{uid} failed for allowlisted Super Admin, continuing gracefully:', err);
  }

  const raw = userSnap?.exists() ? (userSnap.data() as Record<string, unknown>) : null;

  const adminInfo = await readTrustedAdminStatus(fbUser, {
    attemptClaimApi: isAllowlistedSuperAdmin,
  });
  const hasTrustedAdminAuthority =
    isAllowlistedSuperAdmin || adminInfo.adminDocActive || adminInfo.hasAdminClaim;

  // Automatically elevate and synchronize Super Admin accounts on both `users` and `teachers` collections
  if (hasTrustedAdminAuthority) {
    const nowIso = new Date().toISOString();
    const resolvedName =
      (typeof raw?.name === 'string' && raw.name.trim()) ||
      (fbUser.displayName || '').trim() ||
      cleanEmail.split('@')[0] ||
      'Super Admin HQTest';
    const resolvedPilotGroup =
      raw?.pilot_group === 'host_school' ||
      raw?.pilot_group === 'expanded_pilot' ||
      raw?.pilot_group === 'standard'
        ? raw.pilot_group
        : 'host_school';

    if (!userSnap?.exists() || !raw) {
      const newSuperAdminProfile = stripUndefinedDeep({
        uid: fbUser.uid,
        email: cleanEmail,
        name: resolvedName.slice(0, 150),
        role: 'super_admin' as const,
        status: 'approved' as const,
        approval_status: 'approved' as const,
        pilot_group: resolvedPilotGroup,
        createdAt: nowIso,
        updatedAt: nowIso,
        serverCreatedAt: serverTimestamp(),
        serverUpdatedAt: serverTimestamp(),
      });
      if (!readError) {
        await setDoc(userRef, newSuperAdminProfile).catch((err) => {
          console.warn('[HQTest Auth] Could not create Super Admin users/{uid}:', err);
        });
        await syncTeacherRecordDoc(fbUser.uid, {
          email: cleanEmail,
          name: resolvedName,
          role: 'super_admin',
          status: 'approved',
          approval_status: 'approved',
          pilot_group: resolvedPilotGroup,
          createdAt: nowIso,
        });
      }
      return parseUserDoc(fbUser.uid, fbUser, newSuperAdminProfile, true);
    }

    const needsElevation =
      raw.role !== 'super_admin' ||
      raw.status !== 'approved' ||
      raw.approval_status !== 'approved';

    if (needsElevation) {
      await updateDoc(
        userRef,
        stripUndefinedDeep({
          uid: raw.uid || fbUser.uid,
          email: raw.email || cleanEmail,
          ...(!raw.name ? { name: resolvedName.slice(0, 150) } : {}),
          role: 'super_admin',
          status: 'approved',
          approval_status: 'approved',
          ...(!raw.pilot_group ? { pilot_group: resolvedPilotGroup } : {}),
          createdAt: raw.createdAt || nowIso,
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        })
      ).catch((err) => {
        console.warn('[HQTest Auth] Could not elevate users/{uid} to super_admin:', err);
      });
    }

    // Always keep `teachers/{uid}` synchronized for Super Admin accounts
    await syncTeacherRecordDoc(fbUser.uid, {
      email: typeof raw.email === 'string' && raw.email.trim() ? raw.email.trim().toLowerCase() : cleanEmail,
      name: resolvedName,
      role: 'super_admin',
      status: 'approved',
      approval_status: 'approved',
      pilot_group: resolvedPilotGroup,
      phone: typeof raw.phone === 'string' ? raw.phone : undefined,
      school: typeof raw.school === 'string' ? raw.school : undefined,
      department: typeof raw.department === 'string' ? raw.department : undefined,
      createdAt: raw.createdAt || nowIso,
    });

    return parseUserDoc(
      fbUser.uid,
      fbUser,
      {
        ...raw,
        role: 'super_admin',
        status: 'approved',
        approval_status: 'approved',
      },
      true
    );
  }

  // For regular users (teachers & students): if users/{uid} does not exist yet,
  // auto-create from pending registration draft if available, or return null cleanly for onboarding.
  if (!userSnap?.exists() || !raw) {
    const draft = loadPendingDraft(fbUser.uid);
    if (draft && draft.name.trim().length >= 2) {
      try {
        const created = await createOrSyncUserProfileDoc(fbUser, {
          name: draft.name,
          role: draft.role,
          phone: draft.phone,
          school: draft.school,
          department: draft.department,
          className: draft.className,
          classCode: draft.classCode,
        });
        return created.user;
      } catch (err) {
        console.warn('[HQTest Auth] Auto-creating profile from pending draft failed:', err);
      }
    }
    return null;
  }

  // Require core identity/RBAC fields (supports Console Timestamp createdAt & optional name)
  const hasRequiredCore =
    typeof raw.uid === 'string' &&
    raw.uid.trim().length > 0 &&
    typeof raw.email === 'string' &&
    raw.email.trim().length > 0 &&
    typeof raw.role === 'string' &&
    typeof raw.status === 'string';

  if (!hasRequiredCore) {
    return null;
  }

  // Never trap regular users in an admin diagnostic screen if a stale doc had an unverified admin role
  const safeRaw =
    isSuperAdminRole(raw.role as string | undefined)
      ? { ...raw, role: 'teacher' as const }
      : raw;

  return parseUserDoc(fbUser.uid, fbUser, safeRaw, false);
}

export async function autoInitializeDefaultStudentProfile(
  fbUser: FirebaseUser
): Promise<AuthActionResult> {
  if (firebaseInitError || !fbUser?.uid) {
    return {
      success: false,
      errorMessage: 'Không tìm thấy phiên đăng nhập Firebase hiện tại.',
    };
  }

  const cleanEmail = (fbUser.email || '').trim().toLowerCase();
  const fallbackName =
    (fbUser.displayName || '').trim() ||
    (cleanEmail.includes('@') ? cleanEmail.split('@')[0] : '') ||
    'Học sinh HQTest';

  try {
    const created = await createOrSyncUserProfileDoc(fbUser, {
      name: fallbackName,
      role: 'student',
    });

    let resolvedUser = created.user;
    if (cleanEmail) {
      const hubMatch = await syncAndLinkStudentWithHubByEmail({
        uid: fbUser.uid,
        email: cleanEmail,
        studentName: resolvedUser.name,
        updateHqTestUserDoc: true,
      }).catch(() => null);

      if (hubMatch?.matched && hubMatch.classCode) {
        resolvedUser = {
          ...resolvedUser,
          className: hubMatch.classCode,
          hubClassCode: hubMatch.classCode,
          hubClassName: hubMatch.className || hubMatch.classCode,
          hubStudentCode: hubMatch.studentCode,
          hubSynced: true,
          hubSyncedAt: new Date().toISOString(),
          hubProfileDocId: hubMatch.hubDocId,
        };
      }
    }

    setCachedValue(`user_profile:${fbUser.uid}`, resolvedUser, USER_PROFILE_CACHE_TTL_MS);
    return {
      success: true,
      user: resolvedUser,
      verifiedFromServer: true,
      warningMessage: created.warningMessage,
    };
  } catch (err) {
    return {
      success: false,
      errorMessage: mapFirebaseAuthError(err),
    };
  }
}

export async function syncUserProfileByUid(
  fbUser: FirebaseUser,
  options: SyncProfileByUidOptions
): Promise<AuthActionResult> {
  if (firebaseInitError || !fbUser?.uid) {
    const projectInfo = getFirebaseProjectInfo();
    const diag: ProfileDiagnosticError = {
      category: 'authentication_required',
      code: 'authentication-required',
      operation: 'GET',
      path: 'users/{uid}',
      projectId: projectInfo.projectId,
      databaseId: projectInfo.databaseId,
      userMessage: 'Chưa xác thực đăng nhập Firebase (Authentication required). Vui lòng đăng nhập lại.',
    };
    return {
      success: false,
      errorMessage: diag.userMessage,
      errorDiagnostic: diag,
    };
  }

  const uid = (auth.currentUser || fbUser).uid;
  const userPath = `users/${uid}`;
  let currentOp: 'GET' | 'CREATE' | 'UPDATE' = 'GET';

  try {
    // 1. Refresh Auth user and force-refresh ID token so claims & email_verified reflect immediately
    await fbUser.reload().catch(() => {});
    await fbUser.getIdToken(true).catch(() => {});

    const currentFbUser = auth.currentUser || fbUser;
    const cleanEmail = (currentFbUser.email || '').trim().toLowerCase();
    if (!currentFbUser.uid || !cleanEmail) {
      return { success: false, errorMessage: 'Không xác định được UID hoặc Email từ Firebase Auth.' };
    }

    const userRef = doc(db, 'users', currentFbUser.uid);

    // 2. Inspect live Firestore documents & claims from server
    currentOp = 'GET';
    const [existingSnap, adminInfo] = await Promise.all([
      getDocFromServer(userRef),
      readTrustedAdminStatus(currentFbUser, {
        attemptClaimApi: isSuperAdminRole(options.intendedRole) || isDefaultSuperAdminEmail(cleanEmail),
        forceTokenRefresh: true,
      }),
    ]);

    const existingRaw = existingSnap.exists() ? (existingSnap.data() as Record<string, unknown>) : null;
    const isAllowlistedSuperAdmin = isDefaultSuperAdminEmail(cleanEmail);
    const hasTrustedAdminAuthority =
      adminInfo.hasAdminClaim || adminInfo.adminDocActive || isAllowlistedSuperAdmin;
    const wantsAdminRole = isSuperAdminRole(options.intendedRole);

    const nowIso = new Date().toISOString();
    let warningMessage: string | undefined;

    if (existingSnap.exists() && existingRaw) {
      // 3A. Preserve all existing valid fields; only update missing/required fields via updateDoc (never overwrite whole doc)
      if (wantsAdminRole && !hasTrustedAdminAuthority) {
        const projectInfo = getFirebaseProjectInfo();
        const diag: ProfileDiagnosticError = {
          category: 'admin_not_initialized',
          code: 'admin-role-not-initialized',
          operation: 'GET',
          path: `admins/${currentFbUser.uid}`,
          projectId: projectInfo.projectId,
          databaseId: projectInfo.databaseId,
          uid: currentFbUser.uid,
          userMessage:
            adminInfo.claimApiError ||
            adminInfo.adminDocError ||
            `Quyền Admin chưa được cấp Custom Claim (token.claims.admin != true) cho tài khoản ${cleanEmail} (UID: ${currentFbUser.uid}).`,
        };
        return {
          success: false,
          errorMessage: diag.userMessage,
          errorDiagnostic: diag,
        };
      }

      const existingName = typeof existingRaw.name === 'string' ? existingRaw.name.trim() : '';
      const candidateName = existingName || options.name?.trim() || currentFbUser.displayName?.trim() || '';
      if (!hasTrustedAdminAuthority && candidateName.length < 2) {
        return {
          success: false,
          errorMessage: 'Hồ sơ hiện tại còn thiếu Họ và tên. Vui lòng nhập Họ và tên (ít nhất 2 ký tự) để hoàn tất đồng bộ.',
        };
      }

      const patchPayload: Record<string, unknown> = {
        updatedAt: nowIso,
        serverUpdatedAt: serverTimestamp(),
      };

      if (!existingRaw.uid) patchPayload.uid = currentFbUser.uid;
      if (!existingRaw.email) patchPayload.email = cleanEmail;
      if (!existingName && candidateName) patchPayload.name = candidateName.slice(0, 150);
      if (!existingRaw.createdAt) patchPayload.createdAt = nowIso;
      if (!existingRaw.serverCreatedAt) patchPayload.serverCreatedAt = serverTimestamp();

      if (hasTrustedAdminAuthority) {
        if (existingRaw.role !== 'super_admin') patchPayload.role = 'super_admin';
        if (existingRaw.status !== 'approved') patchPayload.status = 'approved';
        if (existingRaw.approval_status !== 'approved') patchPayload.approval_status = 'approved';
        if (!existingRaw.pilot_group) patchPayload.pilot_group = 'host_school';
      }

      if (!existingRaw.school && options.school?.trim()) {
        patchPayload.school = options.school.trim().slice(0, 200);
      }
      if (!existingRaw.department && options.department?.trim()) {
        patchPayload.department = options.department.trim().slice(0, 150);
      }
      if (!existingRaw.phone && options.phone?.trim()) {
        patchPayload.phone = options.phone.trim().slice(0, 32);
      }
      if (!existingRaw.className && options.className?.trim()) {
        patchPayload.className = options.className.trim().slice(0, 80);
      }

      currentOp = 'UPDATE';
      await updateDoc(userRef, stripUndefinedDeep(patchPayload));

      if (hasTrustedAdminAuthority) {
        await syncTeacherRecordDoc(currentFbUser.uid, {
          email: cleanEmail,
          name: candidateName || cleanEmail.split('@')[0] || 'Super Admin HQTest',
          role: 'super_admin',
          status: 'approved',
          approval_status: 'approved',
          pilot_group: 'host_school',
          school: (existingRaw.school as string) || options.school?.trim(),
          department: (existingRaw.department as string) || options.department?.trim(),
          phone: (existingRaw.phone as string) || options.phone?.trim(),
          createdAt: existingRaw.createdAt || nowIso,
        });
      }
    } else {
      // 3B. Document users/{uid} does not exist yet
      if (wantsAdminRole || hasTrustedAdminAuthority) {
        // Security: NEVER create an admin profile from client without trusted server marker/claim/verified allowlist!
        if (!hasTrustedAdminAuthority) {
          const projectInfo = getFirebaseProjectInfo();
          const diag: ProfileDiagnosticError = {
            category: 'admin_not_initialized',
            code: 'admin-role-not-initialized',
            operation: 'GET',
            path: `admins/${currentFbUser.uid}`,
            projectId: projectInfo.projectId,
            databaseId: projectInfo.databaseId,
            uid: currentFbUser.uid,
            userMessage: `Quyền Admin chưa được khởi tạo (Admin role not initialized): Không thể tự cấp quyền Admin từ trình duyệt khi chưa có document admins/${currentFbUser.uid} hoặc Admin Custom Claim trên Firebase.`,
          };
          return {
            success: false,
            errorMessage: diag.userMessage,
            errorDiagnostic: diag,
          };
        }

        const confirmedName = options.name?.trim() || currentFbUser.displayName?.trim() || '';

        const adminProfilePayload = stripUndefinedDeep({
          uid: currentFbUser.uid,
          email: cleanEmail,
          ...(confirmedName ? { name: confirmedName.slice(0, 150) } : {}),
          role: 'super_admin' as const,
          status: 'approved' as const,
          approval_status: 'approved' as const,
          pilot_group: 'host_school' as const,
          ...(options.phone?.trim() ? { phone: options.phone.trim().slice(0, 32) } : {}),
          ...(options.school?.trim() ? { school: options.school.trim().slice(0, 200) } : {}),
          ...(options.department?.trim() ? { department: options.department.trim().slice(0, 150) } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });

        currentOp = 'CREATE';
        await setDoc(userRef, adminProfilePayload);
        await syncTeacherRecordDoc(currentFbUser.uid, {
          email: cleanEmail,
          name: confirmedName || cleanEmail.split('@')[0] || 'Super Admin HQTest',
          role: 'super_admin',
          status: 'approved',
          approval_status: 'approved',
          pilot_group: 'host_school',
          phone: options.phone?.trim(),
          school: options.school?.trim(),
          department: options.department?.trim(),
          createdAt: nowIso,
        });
      } else {
        const cleanName = options.name?.trim() || currentFbUser.displayName?.trim() || '';
        if (cleanName.length < 2) {
          return {
            success: false,
            errorMessage: 'Vui lòng nhập đầy đủ Họ và tên (ít nhất 2 ký tự) trước khi đồng bộ hồ sơ.',
          };
        }

        currentOp = 'CREATE';
        const created = await createOrSyncUserProfileDoc(currentFbUser, {
          name: cleanName,
          role: options.intendedRole === 'teacher' ? 'teacher' : 'student',
          phone: options.phone?.trim(),
          school: options.school?.trim(),
          department: options.department?.trim(),
          className: options.className?.trim(),
          classCode: options.classCode?.trim(),
        });
        warningMessage = created.warningMessage;
      }
    }

    // 4. Mandatory verification: read back directly from Firestore server
    currentOp = 'GET';
    const verifySnap = await getDocFromServer(userRef);
    if (!verifySnap.exists()) {
      return {
        success: false,
        errorMessage: `Đã gửi lệnh ghi nhưng không đọc lại được document ${userPath} từ máy chủ Firestore.`,
      };
    }

    const verifiedRaw = verifySnap.data() as Record<string, unknown>;
    let verifiedUser = parseUserDoc(currentFbUser.uid, currentFbUser, verifiedRaw, hasTrustedAdminAuthority);
    setCachedValue(`user_profile:${currentFbUser.uid}`, verifiedUser, USER_PROFILE_CACHE_TTL_MS);

    if (wantsAdminRole && (!isSuperAdminRole(verifiedUser.role) || !isApprovedAccountStatus(verifiedUser.status))) {
      return {
        success: false,
        errorMessage: 'Đồng bộ không đạt quyền Super Admin hợp lệ trên Firestore.',
      };
    }

    if (verifiedUser.role === 'student' && cleanEmail) {
      const hubMatch = await syncAndLinkStudentWithHubByEmail({
        uid: currentFbUser.uid,
        email: cleanEmail,
        studentName: verifiedUser.name,
        manualClassName: verifiedUser.manualClassName || verifiedUser.className || options.className?.trim(),
        updateHqTestUserDoc: true,
      }).catch(() => null);

      if (hubMatch?.matched && hubMatch.classCode) {
        const preservedManual =
          verifiedUser.manualClassName ||
          (verifiedUser.className && verifiedUser.className !== hubMatch.classCode
            ? verifiedUser.className
            : undefined);
        verifiedUser = {
          ...verifiedUser,
          className: hubMatch.classCode,
          ...(preservedManual ? { manualClassName: preservedManual } : {}),
          hubClassCode: hubMatch.classCode,
          hubClassName: hubMatch.className || verifiedUser.hubClassName,
          hubStudentCode: hubMatch.studentCode || verifiedUser.hubStudentCode,
          hubSynced: true,
          hubSyncedAt: new Date().toISOString(),
          hubProfileDocId: hubMatch.hubDocId || verifiedUser.hubProfileDocId,
        };
      }
    }

    clearPendingDraft();

    return {
      success: true,
      user: verifiedUser,
      verifiedFromServer: true,
      warningMessage,
    };
  } catch (err) {
    const diag = classifyFirestoreOperationError(err, currentOp, userPath, uid);
    try {
      handleFirestoreError(err, OperationType.WRITE, userPath);
    } catch {
      // handled cleanly via diag below
    }
    return {
      success: false,
      errorMessage: diag.userMessage,
      errorDiagnostic: diag,
    };
  }
}

export async function loginWithEmailPassword(
  email: string,
  password: string
): Promise<AuthActionResult> {
  if (firebaseInitError) {
    return {
      success: false,
      errorMessage: `Firebase chưa được khởi tạo sẵn sàng (${firebaseInitError}). Vui lòng tải lại trang.`,
    };
  }

  const cleanEmail = normalizeHubEmail(email);
  if (!cleanEmail || !isValidEmailFormat(cleanEmail)) {
    return { success: false, errorMessage: 'Vui lòng nhập địa chỉ email hợp lệ.' };
  }
  if (!password || password.length < 1) {
    return { success: false, errorMessage: 'Vui lòng nhập mật khẩu.' };
  }

  try {
    const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
    const profile = await fetchUserProfileFromFirestore(cred.user);

    if (!profile) {
      return {
        success: false,
        profileSyncFailed: true,
        errorMessage:
          'Tài khoản đã xác thực nhưng chưa có hồ sơ người dùng trên Firestore. Vui lòng hoàn tất thông tin hồ sơ để tiếp tục.',
      };
    }

    let resolvedProfile = profile;
    if (profile.role === 'student') {
      // Auto-match Hub roster & activate pending Hub records by normalized email (zero password changes)
      const hubMatch = await syncAndLinkStudentWithHubByEmail({
        uid: cred.user.uid,
        email: cleanEmail,
        studentName: profile.name,
        manualClassName: profile.manualClassName || profile.className,
        updateHqTestUserDoc: true,
      }).catch(() => null);

      if (hubMatch?.matched && hubMatch.classCode) {
        const preservedManual =
          profile.manualClassName ||
          (profile.className && profile.className !== hubMatch.classCode ? profile.className : undefined);
        resolvedProfile = {
          ...profile,
          className: hubMatch.classCode,
          ...(preservedManual ? { manualClassName: preservedManual } : {}),
          hubClassCode: hubMatch.classCode,
          hubClassName: hubMatch.className || profile.hubClassName,
          hubStudentCode: hubMatch.studentCode || profile.hubStudentCode,
          hubSynced: true,
          hubSyncedAt: new Date().toISOString(),
          hubProfileDocId: hubMatch.hubDocId || profile.hubProfileDocId,
        };
      }
    } else {
      await reconcileHubProfilesByEmailOnAuth({
        uid: cred.user.uid,
        email: cleanEmail,
        displayName: profile.name,
      }).catch(() => {});
    }

    return { success: true, user: resolvedProfile };
  } catch (err) {
    if (err instanceof ProfileAccessError) {
      return {
        success: false,
        errorMessage: err.diagnostic.userMessage,
        errorDiagnostic: err.diagnostic,
      };
    }
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function registerTeacherAccount(
  input: RegisterTeacherInput
): Promise<AuthActionResult> {
  if (firebaseInitError) {
    return {
      success: false,
      errorMessage: `Firebase chưa sẵn sàng (${firebaseInitError}).`,
    };
  }

  const cleanName = input.name.trim();
  const cleanEmail = input.email.trim().toLowerCase();
  if (cleanName.length < 2) {
    return { success: false, errorMessage: 'Vui lòng nhập đầy đủ Họ và tên (ít nhất 2 ký tự).' };
  }
  if (!isValidEmailFormat(cleanEmail)) {
    return { success: false, errorMessage: 'Địa chỉ email không hợp lệ.' };
  }
  if (input.password.length < 8) {
    return { success: false, errorMessage: 'Mật khẩu phải có ít nhất 8 ký tự.' };
  }
  if (input.password !== input.confirmPassword) {
    return { success: false, errorMessage: 'Mật khẩu xác nhận không khớp.' };
  }

  let createdFbUser: FirebaseUser | null = null;
  try {
    const cred = await createUserWithEmailAndPassword(auth, cleanEmail, input.password);
    createdFbUser = cred.user;
    await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});

    savePendingDraft({
      uid: cred.user.uid,
      email: cleanEmail,
      name: cleanName,
      role: 'teacher',
      phone: input.phone?.trim(),
      school: input.school?.trim(),
      department: input.department?.trim(),
    });

    const synced = await createOrSyncUserProfileDoc(cred.user, {
      name: cleanName,
      role: 'teacher',
      phone: input.phone?.trim(),
      school: input.school?.trim(),
      department: input.department?.trim(),
    });

    return { success: true, user: synced.user };
  } catch (err) {
    if (createdFbUser) {
      return {
        success: false,
        profileSyncFailed: true,
        errorMessage: `Tài khoản Auth đã được tạo nhưng chưa lưu được hồ sơ giáo viên lên Firestore (${mapFirebaseAuthError(err)}). Nhấn "Thử đồng bộ lại hồ sơ" để hoàn tất mà không cần tạo lại tài khoản.`,
      };
    }
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function registerStudentAccount(
  input: RegisterStudentInput
): Promise<AuthActionResult> {
  if (firebaseInitError) {
    return {
      success: false,
      errorMessage: `Firebase chưa sẵn sàng (${firebaseInitError}).`,
    };
  }

  const cleanName = input.name.trim();
  const cleanEmail = normalizeHubEmail(input.email);
  if (cleanName.length < 2) {
    return { success: false, errorMessage: 'Vui lòng nhập đầy đủ Họ và tên (ít nhất 2 ký tự).' };
  }
  if (!isValidEmailFormat(cleanEmail)) {
    return { success: false, errorMessage: 'Địa chỉ email không hợp lệ.' };
  }
  if (input.password.length < 8) {
    return { success: false, errorMessage: 'Mật khẩu phải có ít nhất 8 ký tự.' };
  }
  if (input.password !== input.confirmPassword) {
    return { success: false, errorMessage: 'Mật khẩu xác nhận không khớp.' };
  }

  let createdFbUser: FirebaseUser | null = null;
  try {
    const cred = await createUserWithEmailAndPassword(auth, cleanEmail, input.password);
    createdFbUser = cred.user;
    await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});

    savePendingDraft({
      uid: cred.user.uid,
      email: cleanEmail,
      name: cleanName,
      role: 'student',
      className: input.className?.trim(),
      classCode: input.classCode?.trim(),
    });

    const synced = await createOrSyncUserProfileDoc(cred.user, {
      name: cleanName,
      role: 'student',
      className: input.className?.trim(),
      classCode: input.classCode?.trim(),
    });

    // Auto-match Hub roster (hub_students / hub_learning_profiles / hub_classes) by normalized email,
    // activate pending Hub status -> "Đã kích hoạt" with HQTest uid, and assign canonical Hub classCode/studentCode.
    // Preserves student's chosen password untouched.
    const hubMatch = await syncAndLinkStudentWithHubByEmail({
      uid: cred.user.uid,
      email: cleanEmail,
      studentName: cleanName,
      manualClassName: input.className?.trim(),
      updateHqTestUserDoc: true,
    }).catch(() => null);

    let finalUser = synced.user;
    if (hubMatch?.matched && hubMatch.classCode) {
      const preservedManual =
        finalUser.manualClassName ||
        (input.className?.trim() && input.className.trim() !== hubMatch.classCode
          ? input.className.trim()
          : undefined);
      finalUser = {
        ...finalUser,
        className: hubMatch.classCode,
        ...(preservedManual ? { manualClassName: preservedManual } : {}),
        hubClassCode: hubMatch.classCode,
        hubClassName: hubMatch.className || hubMatch.classCode,
        hubStudentCode: hubMatch.studentCode,
        hubSynced: true,
        hubSyncedAt: new Date().toISOString(),
        hubProfileDocId: hubMatch.hubDocId,
      };
    }

    return {
      success: true,
      user: finalUser,
      warningMessage: synced.warningMessage,
    };
  } catch (err) {
    if (createdFbUser) {
      return {
        success: false,
        profileSyncFailed: true,
        errorMessage: `Tài khoản Auth đã tạo nhưng lỗi khi lưu hồ sơ học sinh lên Firestore (${mapFirebaseAuthError(err)}). Vui lòng nhấn "Thử đồng bộ lại hồ sơ".`,
      };
    }
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function requestPasswordReset(email: string): Promise<AuthActionResult> {
  if (firebaseInitError) {
    return { success: false, errorMessage: `Firebase chưa sẵn sàng (${firebaseInitError}).` };
  }
  const cleanEmail = email.trim().toLowerCase();
  if (!isValidEmailFormat(cleanEmail)) {
    return { success: false, errorMessage: 'Vui lòng nhập địa chỉ email hợp lệ để nhận liên kết đặt lại mật khẩu.' };
  }
  try {
    await sendPasswordResetEmail(auth, cleanEmail);
    return { success: true };
  } catch (err) {
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function changeCurrentUserPassword(
  currentPassword: string,
  newPassword: string,
  confirmNewPassword: string
): Promise<AuthActionResult> {
  if (firebaseInitError || !auth.currentUser || !auth.currentUser.email) {
    return { success: false, errorMessage: 'Bạn chưa đăng nhập hoặc phiên đăng nhập không hợp lệ.' };
  }
  if (!currentPassword) {
    return { success: false, errorMessage: 'Vui lòng nhập mật khẩu hiện tại.' };
  }
  if (newPassword.length < 8) {
    return { success: false, errorMessage: 'Mật khẩu mới phải có ít nhất 8 ký tự.' };
  }
  if (newPassword !== confirmNewPassword) {
    return { success: false, errorMessage: 'Mật khẩu mới và xác nhận mật khẩu không khớp.' };
  }

  try {
    const credential = EmailAuthProvider.credential(auth.currentUser.email, currentPassword);
    await reauthenticateWithCredential(auth.currentUser, credential);
    await updatePassword(auth.currentUser, newPassword);
    return { success: true };
  } catch (err) {
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function updateOwnUserProfile(
  uid: string,
  updates: { name: string; phone?: string; school?: string; department?: string; className?: string }
): Promise<AuthActionResult> {
  if (firebaseInitError || !auth.currentUser || auth.currentUser.uid !== uid) {
    return { success: false, errorMessage: 'Không thể xác thực người dùng để cập nhật hồ sơ.' };
  }

  const cleanName = updates.name.trim();
  if (cleanName.length < 2) {
    return { success: false, errorMessage: 'Họ và tên phải có ít nhất 2 ký tự.' };
  }

  const nowIso = new Date().toISOString();
  try {
    const payload = stripUndefinedDeep({
      name: cleanName.slice(0, 150),
      ...(updates.phone !== undefined ? { phone: updates.phone.trim().slice(0, 32) } : {}),
      ...(updates.school !== undefined ? { school: updates.school.trim().slice(0, 200) } : {}),
      ...(updates.department !== undefined ? { department: updates.department.trim().slice(0, 150) } : {}),
      ...(updates.className !== undefined ? { className: updates.className.trim().slice(0, 80) } : {}),
      updatedAt: nowIso,
      serverUpdatedAt: serverTimestamp(),
    });

    await updateDoc(doc(db, 'users', uid), payload);
    await updateProfile(auth.currentUser, { displayName: cleanName }).catch(() => {});
    const refreshed = await fetchUserProfileFromFirestore(auth.currentUser);
    return { success: true, user: refreshed || undefined };
  } catch (err) {
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function sendVerificationEmailToCurrentUser(): Promise<AuthActionResult> {
  if (firebaseInitError || !auth?.currentUser) {
    return { success: false, errorMessage: 'Chưa có tài khoản Firebase Auth đang đăng nhập.' };
  }
  if (auth.currentUser.emailVerified) {
    return {
      success: true,
      warningMessage: 'Email của tài khoản này đã được xác minh trước đó.',
    };
  }
  try {
    await sendEmailVerification(auth.currentUser);
    return { success: true };
  } catch (err) {
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}

export async function reloadAndRefreshCurrentUser(): Promise<{
  success: boolean;
  emailVerified: boolean;
  uid?: string;
  email?: string;
  errorMessage?: string;
}> {
  if (firebaseInitError || !auth?.currentUser) {
    return {
      success: false,
      emailVerified: false,
      errorMessage: 'Không tìm thấy phiên đăng nhập Firebase hiện tại.',
    };
  }
  try {
    await auth.currentUser.reload();
    await auth.currentUser.getIdToken(true);
    const refreshed = auth.currentUser;
    return {
      success: true,
      emailVerified: Boolean(refreshed.emailVerified),
      uid: refreshed.uid,
      email: refreshed.email || '',
    };
  } catch (err) {
    return {
      success: false,
      emailVerified: Boolean(auth.currentUser?.emailVerified),
      uid: auth.currentUser?.uid,
      email: auth.currentUser?.email || '',
      errorMessage: mapFirebaseAuthError(err),
    };
  }
}

export async function logoutAccount(): Promise<void> {
  clearPendingDraft();
  invalidateCacheByPrefix('user_profile:');
  invalidateCacheByPrefix('teacher_ws:');
  invalidateCacheByPrefix('student_ws:');
  invalidateCacheByPrefix('admin_users:');
  invalidateCacheByPrefix('city_');
  clearAllExamLocalStorageCaches();
  if (firebaseInitError) return;
  await signOut(auth);
}

/**
 * Helper to batch-sync local draft onboarding if needed
 */
export async function joinClassByCode(
  user: User,
  rawClassCode: string
): Promise<{ success: boolean; enrollment?: ClassEnrollment; errorMessage?: string }> {
  if (firebaseInitError || !auth.currentUser) {
    return { success: false, errorMessage: 'Vui lòng đăng nhập để tham gia lớp học.' };
  }
  const code = normalizeExamCode(rawClassCode);
  if (!code || !/^[A-Z0-9-]+$/.test(code)) {
    return { success: false, errorMessage: 'Mã lớp không hợp lệ.' };
  }

  try {
    const joinSnap = await getDoc(doc(db, 'classJoinCodes', code));
    if (!joinSnap.exists()) {
      return { success: false, errorMessage: `Không tìm thấy lớp học với mã "${code}".` };
    }
    const lookup = joinSnap.data() as ClassJoinLookup;
    if (!lookup.isActive) {
      return { success: false, errorMessage: `Lớp học "${lookup.className}" hiện đang tạm khóa ghi danh.` };
    }

    const enrollmentId = `${lookup.classId}_${auth.currentUser.uid}`;
    const nowIso = new Date().toISOString();
    const enrollment: ClassEnrollment = {
      id: enrollmentId,
      classId: lookup.classId,
      classCode: lookup.classCode,
      className: lookup.className,
      teacherId: lookup.teacherId,
      teacherName: lookup.teacherName,
      studentId: auth.currentUser.uid,
      studentName: user.name,
      studentEmail: user.email,
      studentClassName: user.className || lookup.className,
      joinedAt: nowIso,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'classEnrollments', enrollmentId), {
      ...stripUndefinedDeep(enrollment),
      serverJoinedAt: serverTimestamp(),
    });
    if (!user.className) {
      batch.update(doc(db, 'users', auth.currentUser.uid), {
        className: lookup.className.slice(0, 80),
        updatedAt: nowIso,
        serverUpdatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    removeCachedValue(`user_profile:${auth.currentUser.uid}`);
    invalidateCacheByPrefix(`student_ws:${auth.currentUser.uid}`);

    return { success: true, enrollment };
  } catch (err) {
    return { success: false, errorMessage: mapFirebaseAuthError(err) };
  }
}
