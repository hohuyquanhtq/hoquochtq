import { Exam } from '../types';
import {
  normalizeExamCode,
  normalizeExamCodeCompact,
  normalizePublicExamCode,
} from './urlHelper';

/**
 * Cơ chế Cache đề thi bằng localStorage cho HQTest nhằm giảm tối đa lượt Read Firestore
 * trên gói Firebase Spark (miễn phí).
 *
 * - Mỗi đề thi lưu thành 1 key riêng: `hqtest_exam_${examId}` kèm `updatedAt` và `version`.
 * - Lưu kèm bảng ánh xạ mã đề (`examCode` / `publicCode`) -> `examId` để khi học sinh
 *   truy cập link rút gọn hoặc nhấn F5 tải lại trang, hệ thống đọc thẳng từ localStorage
 *   với 0 lượt Read lên Firestore.
 * - Tự động xóa cache khi học sinh nộp bài thành công hoặc khi giáo viên cập nhật/xóa đề mới.
 */

export const EXAM_LOCAL_CACHE_PREFIX = 'hqtest_exam_';
const EXAM_CODE_INDEX_KEY = 'hqtest_exam_code_index_v1';

// Thời gian sống mặc định của cache đề thi trong localStorage (6 giờ)
export const EXAM_LOCAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export interface CachedExamPayload {
  examId: string;
  examCode: string;
  publicCode?: string;
  ownerId?: string;
  exam: Exam;
  updatedAt: string;
  version: string;
  cachedAt: number;
  expiresAt: number;
  authScope?: string;
}

type ExamCodeIndex = Record<string, string>;

function hasLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function getExamLocalCacheKey(examId: string): string {
  const safeId = (examId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${EXAM_LOCAL_CACHE_PREFIX}${safeId}`;
}

export function computeExamVersion(exam: Pick<Exam, 'id' | 'updatedAt' | 'createdAt' | 'totalQuestions'>): string {
  const stamp = (exam.updatedAt || exam.createdAt || '').trim();
  const count = typeof exam.totalQuestions === 'number' ? exam.totalQuestions : 0;
  return stamp ? `${stamp}#q${count}` : `v1#q${count}`;
}

function readCodeIndex(): ExamCodeIndex {
  if (!hasLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(EXAM_CODE_INDEX_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ExamCodeIndex) : {};
  } catch {
    return {};
  }
}

function writeCodeIndex(index: ExamCodeIndex): void {
  if (!hasLocalStorage()) return;
  try {
    window.localStorage.setItem(EXAM_CODE_INDEX_KEY, JSON.stringify(index));
  } catch {
    // Bỏ qua lỗi tràn dung lượng index
  }
}

function collectNormalizedLookupCodes(input: {
  examCode?: string;
  publicCode?: string;
}): string[] {
  const codes = new Set<string>();
  const addVariants = (raw?: string) => {
    if (!raw) return;
    const norm = normalizeExamCode(raw);
    const compact = normalizeExamCodeCompact(raw);
    const pub = normalizePublicExamCode(raw);
    if (norm) codes.add(norm);
    if (compact) codes.add(compact);
    if (pub) codes.add(pub);
  };
  addVariants(input.examCode);
  addVariants(input.publicCode);
  return Array.from(codes);
}

/**
 * Dọn các bản cache đề thi đã hết hạn hoặc cũ nhất khi localStorage gần đầy.
 */
function evictStaleExamCaches(forceRemoveOldest = false): void {
  if (!hasLocalStorage()) return;
  try {
    const now = Date.now();
    const entries: Array<{ key: string; cachedAt: number }> = [];

    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(EXAM_LOCAL_CACHE_PREFIX) || key === EXAM_CODE_INDEX_KEY) {
        continue;
      }
      try {
        const raw = window.localStorage.getItem(key);
        if (!raw) {
          window.localStorage.removeItem(key);
          continue;
        }
        const parsed = JSON.parse(raw) as Partial<CachedExamPayload>;
        if (!parsed || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= now) {
          window.localStorage.removeItem(key);
        } else {
          entries.push({ key, cachedAt: parsed.cachedAt || 0 });
        }
      } catch {
        window.localStorage.removeItem(key);
      }
    }

    if (forceRemoveOldest && entries.length > 0) {
      entries.sort((a, b) => a.cachedAt - b.cachedAt);
      const removeCount = Math.max(1, Math.ceil(entries.length / 2));
      for (let i = 0; i < removeCount; i++) {
        window.localStorage.removeItem(entries[i].key);
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Lưu đề thi (bao gồm toàn bộ mảng questions 3 phần & công thức KaTeX) vào localStorage
 * theo key `hqtest_exam_${examId}` kèm `updatedAt` và `version`.
 */
export function saveExamToLocalStorageCache(
  exam: Exam,
  options?: {
    ownerId?: string;
    authScope?: string;
    ttlMs?: number;
  }
): boolean {
  if (!hasLocalStorage() || !exam?.id) return false;
  // Không lưu vào cache nếu đề chưa công bố hoặc không có mảng câu hỏi hợp lệ
  if (!Array.isArray(exam.questions) || exam.questions.length === 0) return false;

  const examId = exam.id.trim();
  const key = getExamLocalCacheKey(examId);
  const now = Date.now();
  const updatedAt = (exam.updatedAt || exam.createdAt || new Date(now).toISOString()).trim();
  const version = computeExamVersion(exam);

  const payload: CachedExamPayload = {
    examId,
    examCode: normalizeExamCode(exam.code || ''),
    ...(normalizePublicExamCode(exam.publicCode)
      ? { publicCode: normalizePublicExamCode(exam.publicCode) }
      : {}),
    ...(options?.ownerId || exam.ownerId ? { ownerId: options?.ownerId || exam.ownerId } : {}),
    exam,
    updatedAt,
    version,
    cachedAt: now,
    expiresAt: now + Math.max(60_000, options?.ttlMs ?? EXAM_LOCAL_CACHE_TTL_MS),
    authScope: options?.authScope || 'guest',
  };

  const serialized = JSON.stringify(payload);
  try {
    window.localStorage.setItem(key, serialized);
  } catch {
    // Tự động dọn cache cũ rồi thử ghi lại 1 lần
    evictStaleExamCaches(true);
    try {
      window.localStorage.setItem(key, serialized);
    } catch {
      return false;
    }
  }

  // Cập nhật bảng ánh xạ mã đề -> examId để tra cứu trực tiếp bằng examCode hoặc publicCode
  const lookupCodes = collectNormalizedLookupCodes({
    examCode: exam.code,
    publicCode: exam.publicCode,
  });
  if (lookupCodes.length > 0) {
    const index = readCodeIndex();
    lookupCodes.forEach((c) => {
      index[c] = examId;
    });
    writeCodeIndex(index);
  }

  return true;
}

/**
 * Đọc đề thi từ localStorage theo `examId` (key `hqtest_exam_${examId}`).
 * Tự kiểm tra hạn TTL, phạm vi tài khoản (với đề có mật khẩu) và phiên bản `expectedUpdatedAt`.
 */
export function getCachedExamById(
  examId: string,
  options?: {
    authScope?: string;
    expectedUpdatedAt?: string;
  }
): CachedExamPayload | null {
  if (!hasLocalStorage() || !examId) return null;
  const key = getExamLocalCacheKey(examId);

  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedExamPayload;
    if (!parsed || !parsed.exam || !Array.isArray(parsed.exam.questions)) {
      window.localStorage.removeItem(key);
      return null;
    }

    // Kiểm tra hết hạn TTL
    if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= Date.now()) {
      window.localStorage.removeItem(key);
      return null;
    }

    // Với đề có mật khẩu: chỉ dùng lại cache nếu trùng đúng tài khoản đã mở khóa
    if (
      parsed.exam.requiresPassword &&
      options?.authScope &&
      parsed.authScope !== options.authScope
    ) {
      return null;
    }

    // Nếu biết rõ updatedAt mới hơn từ server/giáo viên -> vô hiệu hóa bản cũ
    if (
      options?.expectedUpdatedAt &&
      parsed.updatedAt &&
      parsed.updatedAt !== options.expectedUpdatedAt
    ) {
      window.localStorage.removeItem(key);
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Tra cứu nhanh đề thi đã cache trong localStorage bằng `examCode` hoặc `publicCode`.
 * Trả về `null` nếu chưa có cache hoặc đã hết hạn.
 */
export function getCachedExamByCode(
  rawCode: string,
  options?: {
    authScope?: string;
    expectedUpdatedAt?: string;
  }
): CachedExamPayload | null {
  if (!hasLocalStorage() || !rawCode) return null;
  const candidates = collectNormalizedLookupCodes({ examCode: rawCode, publicCode: rawCode });
  if (candidates.length === 0) return null;

  const index = readCodeIndex();
  for (const code of candidates) {
    const mappedExamId = index[code];
    if (mappedExamId) {
      const hit = getCachedExamById(mappedExamId, options);
      if (hit) return hit;
    }
  }

  // Fallback: trường hợp rawCode chính là examId
  return getCachedExamById(rawCode, options);
}

/**
 * Xóa cache đề thi trong localStorage khi học sinh nộp bài thành công
 * hoặc khi giáo viên cập nhật / xóa đề thi.
 */
export function clearExamLocalStorageCache(target: {
  examId?: string;
  examCode?: string;
  publicCode?: string;
}): void {
  if (!hasLocalStorage()) return;

  const index = readCodeIndex();
  const codesToRemove = collectNormalizedLookupCodes({
    examCode: target.examCode,
    publicCode: target.publicCode,
  });

  const examIdsToRemove = new Set<string>();
  if (target.examId?.trim()) {
    examIdsToRemove.add(target.examId.trim());
  }

  codesToRemove.forEach((code) => {
    if (index[code]) {
      examIdsToRemove.add(index[code]);
      delete index[code];
    }
  });

  // Quét gỡ mọi mã trỏ tới cùng examId trong bảng index
  if (examIdsToRemove.size > 0) {
    Object.keys(index).forEach((code) => {
      if (examIdsToRemove.has(index[code])) {
        delete index[code];
      }
    });
    examIdsToRemove.forEach((id) => {
      try {
        window.localStorage.removeItem(getExamLocalCacheKey(id));
      } catch {
        // ignore
      }
    });
  }

  writeCodeIndex(index);
}

/**
 * Xóa toàn bộ cache đề thi (dùng khi đăng xuất hoặc cần làm sạch dữ liệu cục bộ).
 */
export function clearAllExamLocalStorageCaches(): void {
  if (!hasLocalStorage()) return;
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (key && (key.startsWith(EXAM_LOCAL_CACHE_PREFIX) || key === EXAM_CODE_INDEX_KEY)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // ignore
  }
}
