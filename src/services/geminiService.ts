import { AiLearningPathRecord, CognitiveLevel, HubTestResult, Question } from '../types';
import { auth } from './firebase';

const VALID_LEVELS = new Set<CognitiveLevel>([
  'nhan_biet',
  'thong_hieu',
  'van_dung',
  'van_dung_cao',
]);

/**
 * AI-assisted chemistry question explanation generator (calls server-side /api/gemini/explain)
 */
export async function generateAiChemistryExplanation(question: Question): Promise<string> {
  try {
    const response = await fetch('/api/gemini/explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: question.content,
        type: question.type,
        options: question.options,
        correctOptionId: question.correctOptionId,
        statements: question.statements,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return (
        data?.error ||
        'Lưu ý: Cần thiết lập GEMINI_API_KEY để sử dụng trợ lý giải thích AI tự động.'
      );
    }

    return typeof data?.explanation === 'string' && data.explanation.trim()
      ? data.explanation
      : 'Không thể tạo lời giải tự động.';
  } catch (error) {
    console.error('Gemini explanation error:', error);
    return 'Đã xảy ra lỗi khi kết nối tới mô hình AI. Vui lòng thử lại sau.';
  }
}

/**
 * Optional fast AI fallback to classify cognitive levels ONLY for questions that
 * did not have explicit [NB], [TH], [VD], [VDC] tags in the uploaded Word file.
 * Strictly timeout-guarded (5s) and returns {} silently if AI is off, busy, or unreachable.
 */
export async function classifyMissingCognitiveLevelsWithAi(
  items: Array<{ id: string; content: string; type?: string }>
): Promise<Record<string, CognitiveLevel>> {
  if (!items || items.length === 0) return {};

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch('/api/gemini/classify-levels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
      signal: controller.signal,
    });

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
