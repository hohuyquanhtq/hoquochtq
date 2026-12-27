import { AiLearningPathRecord, CognitiveLevel, HubTestResult, Question } from '../types';
import { auth } from './firebase';
import { getCachedValue, setCachedValue } from '../utils/firestoreCache';
import { logQuotaCheck } from '../utils/quotaLogger';

const VALID_LEVELS = new Set<CognitiveLevel>([
  'nhan_biet',
  'thong_hieu',
  'van_dung',
  'van_dung_cao',
]);

const AI_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const AI_ERROR_COOLDOWN_MS = 60 * 1000; // 60s cooldown on 429/5xx to prevent retry storms
let aiCooldownUntil = 0;

function compactTextForAi(raw: string | undefined, maxLen: number): string {
  if (!raw) return '';
  return raw
    .replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/gi, ' [ảnh] ')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[ảnh]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function quickHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function getOptionalAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    const token = auth?.currentUser ? await auth.currentUser.getIdToken() : '';
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch {
    // ignore token read error
  }
  return headers;
}

/**
 * AI-assisted chemistry question explanation generator (calls server-side /api/gemini/explain)
 */
export async function generateAiChemistryExplanation(question: Question): Promise<string> {
  const compactContent = compactTextForAi(question.content, 1600);
  const compactOptions = Array.isArray(question.options)
    ? question.options.slice(0, 6).map((o) => ({ id: o.id, text: compactTextForAi(o.text, 300) }))
    : undefined;
  const compactStatements = Array.isArray(question.statements)
    ? question.statements.slice(0, 6).map((s) => ({ id: s.id, statement: compactTextForAi(s.statement, 300) }))
    : undefined;

  const cacheKey = `ai_explain:${quickHash(
    JSON.stringify([compactContent, question.type, compactOptions, question.correctOptionId, compactStatements])
  )}`;
  const cached = getCachedValue<string>(cacheKey);
  if (cached) {
    logQuotaCheck('AI_CACHE_HIT', '/api/gemini/explain');
    return cached;
  }

  if (Date.now() < aiCooldownUntil) {
    return 'Hệ thống AI đang tạm nghỉ do giới hạn tần suất (429/5xx). Vui lòng thử lại sau ít phút.';
  }

  try {
    const headers = await getOptionalAuthHeaders();
    logQuotaCheck('AI_REQUEST', '/api/gemini/explain', { chars: compactContent.length });
    const response = await fetch('/api/gemini/explain', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        content: compactContent,
        type: question.type,
        options: compactOptions,
        correctOptionId: question.correctOptionId,
        statements: compactStatements,
      }),
    });

    if (response.status === 429 || response.status >= 500) {
      aiCooldownUntil = Date.now() + AI_ERROR_COOLDOWN_MS;
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return (
        data?.error ||
        'Lưu ý: Cần thiết lập GEMINI_API_KEY để sử dụng trợ lý giải thích AI tự động.'
      );
    }

    const explanation =
      typeof data?.explanation === 'string' && data.explanation.trim()
        ? data.explanation
        : 'Không thể tạo lời giải tự động.';
    if (typeof data?.explanation === 'string' && data.explanation.trim()) {
      setCachedValue(cacheKey, explanation, AI_CACHE_TTL_MS);
    }
    return explanation;
  } catch (error) {
    console.error('Gemini explanation error:', error);
    return 'Đã xảy ra lỗi khi kết nối tới mô hình AI. Vui lòng thử lại sau.';
  }
}

/**
 * Optional fast AI fallback to classify cognitive levels ONLY for questions that
 * did not have explicit [NB], [TH], [VD], [VDC] tags in the uploaded Word file.
 * Strictly timeout-guarded (5s), cached by content hash, and returns {} silently if AI is off/busy.
 */
export async function classifyMissingCognitiveLevelsWithAi(
  items: Array<{ id: string; content: string; type?: string }>
): Promise<Record<string, CognitiveLevel>> {
  if (!items || items.length === 0) return {};
  if (Date.now() < aiCooldownUntil) return {};

  const compactItems = items
    .slice(0, 40)
    .map((it) => ({
      id: it.id,
      type: it.type,
      content: compactTextForAi(it.content, 350),
    }))
    .filter((it) => it.content.length > 0);

  if (compactItems.length === 0) return {};

  const cacheKey = `ai_levels:${quickHash(JSON.stringify(compactItems))}`;
  const cached = getCachedValue<Record<string, CognitiveLevel>>(cacheKey);
  if (cached) {
    logQuotaCheck('AI_CACHE_HIT', '/api/gemini/classify-levels', { items: compactItems.length });
    return cached;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const headers = await getOptionalAuthHeaders();
    logQuotaCheck('AI_REQUEST', '/api/gemini/classify-levels', { items: compactItems.length });
    const response = await fetch('/api/gemini/classify-levels', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: compactItems }),
      signal: controller.signal,
    });

    if (response.status === 429 || response.status >= 500) {
      aiCooldownUntil = Date.now() + AI_ERROR_COOLDOWN_MS;
      return {};
    }
    if (!response.ok) return {};
    const data = await response.json().catch(() => ({}));
    if (!data?.available || !data?.levels || typeof data.levels !== 'object') {
      return {};
    }

    const result: Record<string, CognitiveLevel> = {};
    for (const [id, lvl] of Object.entries(data.levels)) {
      if (typeof lvl === 'string' && VALID_LEVELS.has(lvl as CognitiveLevel)) {
        result[id] = lvl as CognitiveLevel;
      }
    }
    if (Object.keys(result).length > 0) {
      setCachedValue(cacheKey, result, AI_CACHE_TTL_MS);
    }
    return result;
  } catch {
    return {};
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface GenerateLearningPathRequest {
  studentEmail: string;
  studentCode?: string;
  studentName?: string;
  classId?: string;
  classCode?: string;
  className?: string;
  grade?: string;
  testResults?: HubTestResult[];
  playgroundCount?: number;
  playgroundScore?: number;
  xp?: number;
  wrongTopics?: string[];
}

export interface GenerateLearningPathResult {
  ok: boolean;
  learningPath?: AiLearningPathRecord;
  error?: string;
}

/**
 * Calls server-side POST /api/ai/learning-path with Firebase ID Token.
 * Always receives 200 OK (including foundational Chemistry path when student has 0 tests/activities).
 */
export async function generateStudentAiLearningPath(
  params: GenerateLearningPathRequest
): Promise<GenerateLearningPathResult> {
  const normalizedEmail = (params.studentEmail || '').trim().toLowerCase();
  if (!normalizedEmail) {
    return {
      ok: false,
      error: 'Học sinh chưa có email hợp lệ để đồng bộ dữ liệu và tạo lộ trình AI.',
    };
  }

  try {
    const idToken = auth?.currentUser ? await auth.currentUser.getIdToken() : '';
    if (!idToken) {
      return {
        ok: false,
        error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại trước khi tạo lộ trình AI.',
      };
    }

    logQuotaCheck('AI_REQUEST', '/api/ai/learning-path', {
      studentEmail: normalizedEmail,
      tests: (params.testResults || []).length,
    });
    const response = await fetch('/api/ai/learning-path', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        studentEmail: normalizedEmail,
        studentCode: params.studentCode,
        studentName: params.studentName,
        classId: params.classId,
        classCode: params.classCode,
        className: params.className,
        grade: params.grade,
        testResults: (params.testResults || []).slice(0, 60),
        playgroundCount: params.playgroundCount ?? 0,
        playgroundScore: params.playgroundScore ?? 0,
        xp: params.xp ?? 0,
        wrongTopics: (params.wrongTopics || []).slice(0, 20),
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.learningPath) {
      return {
        ok: false,
        error:
          typeof data?.error === 'string' && data.error.trim()
            ? data.error
            : `Không thể tạo lộ trình AI cá nhân (HTTP ${response.status}).`,
      };
    }

    return {
      ok: true,
      learningPath: data.learningPath as AiLearningPathRecord,
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Lỗi kết nối API lộ trình AI: ${err.message}`
          : 'Không thể kết nối máy chủ tạo lộ trình AI.',
    };
  }
}
