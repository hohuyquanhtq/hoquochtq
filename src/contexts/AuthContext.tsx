import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { User as FirebaseUser } from 'firebase/auth';
import { User, UserRole } from '../types';
import { subscribeAuthState, auth, firebaseInitError } from '../services/firebase';
import {
  fetchUserProfileFromFirestore,
  syncUserProfileByUid,
  autoInitializeDefaultStudentProfile,
  reloadAndRefreshCurrentUser,
  verifyCurrentUserAdminClaim,
  loadPendingDraft,
  logoutAccount,
  mapFirebaseAuthError,
  ProfileAccessError,
  ProfileDiagnosticError,
  PendingProfileDraft,
  SyncProfileByUidOptions,
} from '../services/authService';
import { StorageService } from '../services/storage';
import {
  isApprovedAccountStatus,
  isDefaultSuperAdminEmail,
  isSuperAdminDebugEnabled,
  isSuperAdminRole,
  isSuperAdminUser,
} from '../constants/superAdmin';

export type SessionAuthState =
  | 'initializing'
  | 'unauthenticated'
  | 'authenticated'
  | 'pending_approval'
  | 'rejected'
  | 'locked'
  | 'missing_profile'
  | 'profile_read_error'
  | 'firebase_error';

interface AuthContextValue {
  authState: SessionAuthState;
  firebaseUser: FirebaseUser | null;
  userProfile: User | null;
  isAdminClaimVerified: boolean;
  authError: string | null;
  authDiagnostic: ProfileDiagnosticError | null;
  pendingDraft: PendingProfileDraft | null;
  postSyncNotice: string | null;
  clearPostSyncNotice: () => void;
  refreshProfile: () => Promise<{
    success: boolean;
    emailVerified: boolean;
    errorMessage?: string;
  }>;
  retrySyncMissingProfile: (
    options?: SyncProfileByUidOptions | Omit<PendingProfileDraft, 'uid' | 'email'>
  ) => Promise<{
    success: boolean;
    user?: User;
    errorMessage?: string;
    errorDiagnostic?: ProfileDiagnosticError;
    warningMessage?: string;
  }>;
  quickInitDefaultStudent: () => Promise<{
    success: boolean;
    user?: User;
    errorMessage?: string;
  }>;
  setLocalUpdatedProfile: (profile: User) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authState, setAuthState] = useState<SessionAuthState>(() =>
    firebaseInitError ? 'firebase_error' : 'initializing'
  );
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<User | null>(null);
  const [isAdminClaimVerified, setIsAdminClaimVerified] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(firebaseInitError);
  const [authDiagnostic, setAuthDiagnostic] = useState<ProfileDiagnosticError | null>(null);
  const [pendingDraft, setPendingDraft] = useState<PendingProfileDraft | null>(null);
  const [postSyncNotice, setPostSyncNotice] = useState<string | null>(null);

  const clearPostSyncNotice = useCallback(() => {
    setPostSyncNotice(null);
  }, []);

  const resolveUserSession = useCallback(async (fbUser: FirebaseUser | null) => {
    if (firebaseInitError) {
      setAuthState('firebase_error');
      setAuthError(firebaseInitError);
      setAuthDiagnostic(null);
      setFirebaseUser(null);
      setUserProfile(null);
      setIsAdminClaimVerified(false);
      StorageService.clearActiveWorkspaceMemory();
      return;
    }

    if (!fbUser) {
      setFirebaseUser(null);
      setUserProfile(null);
      setIsAdminClaimVerified(false);
      setPendingDraft(null);
      setAuthError(null);
      setAuthDiagnostic(null);
      StorageService.clearActiveWorkspaceMemory();
      setAuthState('unauthenticated');
      return;
    }

    setFirebaseUser(fbUser);
    setAuthError(null);
    setAuthDiagnostic(null);

    const isDebugMode = isSuperAdminDebugEnabled(fbUser.email);
    const isAllowlistedSuperAdmin = isDefaultSuperAdminEmail(fbUser.email);

    try {
      let profile = await fetchUserProfileFromFirestore(fbUser);

      // Avoid brief flash if signup just triggered onAuthStateChanged while initial setDoc is finishing
      if (!profile && loadPendingDraft(fbUser.uid)) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        profile = await fetchUserProfileFromFirestore(fbUser);
      }

      // If still missing profile (!userDoc.exists()), NEVER trap in a Firestore diagnostic error screen.
      // Route smoothly to the friendly role-selection / onboarding form.
      if (!profile) {
        StorageService.clearActiveWorkspaceMemory();
        setUserProfile(null);
        setIsAdminClaimVerified(false);
        setPendingDraft(loadPendingDraft(fbUser.uid));
        setAuthState('missing_profile');
        return;
      }

      let hasAdminClaim = false;
      try {
        const tokenRes = await fbUser.getIdTokenResult();
        hasAdminClaim =
          tokenRes?.claims?.admin === true ||
          isSuperAdminRole(tokenRes?.claims?.role as string | undefined);
      } catch {
        hasAdminClaim = false;
      }

      const isSuperAdminAccount = isSuperAdminUser(profile);

      // Allow allowlisted Super Admins and active admins/{uid} users direct access without blocking on
      // emailVerified or server Custom Claim API failures; refresh claims asynchronously in background.
      if (isSuperAdminAccount && !hasAdminClaim) {
        void verifyCurrentUserAdminClaim()
          .then((res) => {
            if (res.isAdmin) {
              setIsAdminClaimVerified(true);
            }
          })
          .catch(() => {});
      }

      setIsAdminClaimVerified(hasAdminClaim || isSuperAdminAccount || isAllowlistedSuperAdmin);
      setUserProfile(profile);

      if (profile.status === 'locked') {
        StorageService.clearActiveWorkspaceMemory();
        setAuthState('locked');
        return;
      }

      if (profile.status === 'rejected') {
        StorageService.clearActiveWorkspaceMemory();
        setAuthState('rejected');
        return;
      }

      if (profile.role === 'teacher' && !isApprovedAccountStatus(profile.status)) {
        StorageService.clearActiveWorkspaceMemory();
        setAuthState('pending_approval');
        return;
      }

      StorageService.setActiveWorkspaceUid(profile.uid || profile.id);
      setAuthState('authenticated');
    } catch (err) {
      console.error('[HQTest AuthContext] Failed to resolve user profile:', err);
      StorageService.clearActiveWorkspaceMemory();
      setPendingDraft(loadPendingDraft(fbUser.uid));

      // Allowlisted Super Admins are never locked out by transient GET users/{uid} issues
      if (isAllowlistedSuperAdmin && !isDebugMode) {
        const cleanEmail = (fbUser.email || '').trim().toLowerCase();
        const fallbackAdmin: User = {
          id: fbUser.uid,
          uid: fbUser.uid,
          email: cleanEmail,
          name: (fbUser.displayName || '').trim() || cleanEmail.split('@')[0] || 'Super Admin HQTest',
          role: 'super_admin',
          status: 'approved',
          approval_status: 'approved',
          pilot_group: 'host_school',
          createdAt: new Date().toISOString(),
        };
        setIsAdminClaimVerified(true);
        setUserProfile(fallbackAdmin);
        StorageService.setActiveWorkspaceUid(fbUser.uid);
        setAuthState('authenticated');
        return;
      }

      setIsAdminClaimVerified(false);

      // Only show technical Firestore diagnostic screen when Super Admin debug flag is explicitly enabled
      if (isDebugMode) {
        if (err instanceof ProfileAccessError) {
          setAuthDiagnostic(err.diagnostic);
          setAuthError(err.diagnostic.userMessage);
        } else {
          setAuthError(mapFirebaseAuthError(err));
        }
        setAuthState('profile_read_error');
        return;
      }

      // Regular users (teachers & students): NEVER block with FirestoreErrorDiagnostic!
      // Guide them gracefully to the onboarding / profile completion screen with a friendly message.
      setAuthDiagnostic(null);
      setAuthError(
        'Chưa tải được hồ sơ hiện tại. Vui lòng hoàn tất thông tin bên dưới hoặc nhấn thử lại.'
      );
      setAuthState('missing_profile');
    }
  }, []);

  useEffect(() => {
    if (firebaseInitError) {
      setAuthState('firebase_error');
      setAuthError(firebaseInitError);
      return;
    }

    const unsubscribe = subscribeAuthState((fbUser) => {
      void resolveUserSession(fbUser);
    });

    return () => unsubscribe();
  }, [resolveUserSession]);

  const refreshProfile = useCallback(async () => {
    const refreshRes = await reloadAndRefreshCurrentUser();
    const current = auth?.currentUser || firebaseUser || null;
    if (current) {
      setFirebaseUser(current);
    }
    await resolveUserSession(current);
    return {
      success: refreshRes.success,
      emailVerified: refreshRes.emailVerified,
      errorMessage: refreshRes.errorMessage,
    };
  }, [firebaseUser, resolveUserSession]);

  const retrySyncMissingProfile = useCallback(
    async (options?: SyncProfileByUidOptions | Omit<PendingProfileDraft, 'uid' | 'email'>) => {
      const current = auth?.currentUser || firebaseUser;
      if (!current) {
        return { success: false, errorMessage: 'Không tìm thấy phiên đăng nhập Firebase hiện tại.' };
      }

      const draft = loadPendingDraft(current.uid);
      let syncOpts: SyncProfileByUidOptions;

      if (options && 'intendedRole' in options) {
        syncOpts = options;
      } else if (options) {
        syncOpts = {
          intendedRole: options.role,
          name: options.name,
          phone: options.phone,
          school: options.school,
          className: options.className,
          classCode: options.classCode,
        };
      } else if (draft) {
        syncOpts = {
          intendedRole: draft.role,
          name: draft.name,
          phone: draft.phone,
          school: draft.school,
          className: draft.className,
          classCode: draft.classCode,
        };
      } else {
        return { success: false, errorMessage: 'Vui lòng điền thông tin hồ sơ để hoàn tất.' };
      }

      try {
        const res = await syncUserProfileByUid(current, syncOpts);
        if (!res.success || !res.user) {
          if (res.errorDiagnostic && isSuperAdminDebugEnabled(current.email)) {
            setAuthDiagnostic(res.errorDiagnostic);
          }
          return {
            success: false,
            errorMessage: res.errorMessage || 'Chưa thể lưu hồ sơ. Vui lòng thử lại.',
            errorDiagnostic: isSuperAdminDebugEnabled(current.email)
              ? res.errorDiagnostic
              : undefined,
          };
        }

        setAuthDiagnostic(null);
        setPostSyncNotice('Hoàn tất hồ sơ thành công');
        setUserProfile(res.user);
        setPendingDraft(null);
        await resolveUserSession(auth?.currentUser || current);
        return {
          success: true,
          user: res.user,
          warningMessage: res.warningMessage,
        };
      } catch (err) {
        return { success: false, errorMessage: mapFirebaseAuthError(err) };
      }
    },
    [firebaseUser, resolveUserSession]
  );

  const quickInitDefaultStudent = useCallback(async () => {
    const current = auth?.currentUser || firebaseUser;
    if (!current) {
      return { success: false, errorMessage: 'Không tìm thấy phiên đăng nhập Firebase hiện tại.' };
    }
    const res = await autoInitializeDefaultStudentProfile(current);
    if (!res.success || !res.user) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Không thể khởi tạo hồ sơ Học sinh mặc định.',
      };
    }
    setAuthDiagnostic(null);
    setPostSyncNotice('Đã khởi tạo hồ sơ Học sinh mặc định');
    setUserProfile(res.user);
    setPendingDraft(null);
    await resolveUserSession(auth?.currentUser || current);
    return {
      success: true,
      user: res.user,
    };
  }, [firebaseUser, resolveUserSession]);

  const setLocalUpdatedProfile = useCallback((profile: User) => {
    setUserProfile(profile);
  }, []);

  const logout = useCallback(async () => {
    StorageService.clearActiveWorkspaceMemory();
    setUserProfile(null);
    setIsAdminClaimVerified(false);
    setPendingDraft(null);
    setAuthError(null);
    setAuthDiagnostic(null);
    setPostSyncNotice(null);
    await logoutAccount();
    setAuthState('unauthenticated');
  }, []);

  return (
    <AuthContext.Provider
      value={{
        authState,
        firebaseUser,
        userProfile,
        isAdminClaimVerified,
        authError,
        authDiagnostic,
        pendingDraft,
        postSyncNotice,
        clearPostSyncNotice,
        refreshProfile,
        retrySyncMissingProfile,
        quickInitDefaultStudent,
        setLocalUpdatedProfile,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}

export function canAccessRole(user: User | null, allowedRoles: UserRole[]): boolean {
  if (!user) return false;
  if (user.status && !isApprovedAccountStatus(user.status)) return false;
  if (allowedRoles.includes(user.role)) return true;
  if (
    isSuperAdminRole(user.role) &&
    (allowedRoles.includes('admin') || allowedRoles.includes('super_admin'))
  ) {
    return true;
  }
  return false;
}
