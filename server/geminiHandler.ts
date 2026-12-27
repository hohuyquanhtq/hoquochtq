import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { verifyFirebaseIdToken } from './firebaseServerAuth.ts';

type CognitiveLevel = 'nhan_biet' | 'thong_hieu' | 'van_dung' | 'van_dung_cao';

const VALID_LEVELS = new Set<CognitiveLevel>([
  'nhan_biet',
  'thong_hieu',
  'van_dung',
  'van_dung_cao',
]);

let cachedClient: GoogleGenAI | null = null;

function getServerGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

interface HttpRequestLike {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface HttpResponseLike {
  status: number;
  body: Record<string, unknown>;
}

function extractBearerToken(headers?: Record<string, string | string[] | undefined>): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      const raw = Array.isArray(v) ? v[0] : v;
      const match = typeof raw === 'string' ? raw.match(/^Bearer\s+(.+)$/i) : null;
      return match ? match[1].trim() : null;
    }
  }
  return null;
}

function stripNoisyContent(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/gi, ' [ảnh] ')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[ảnh]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * POST /api/gemini/classify-levels
 * Optional fast server-side fallback classifier for questions that do not have
 * explicit [NB]/[TH]/[VD]/[VDC] tags in the uploaded Word file.
 */
export async function handleClassifyCognitiveLevels(
  req: HttpRequestLike
): Promise<HttpResponseLike> {
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    return { status: 405, body: { error: 'Method Not Allowed' } };
  }

  const token = extractBearerToken(req.headers);
  const caller = token ? await verifyFirebaseIdToken(token).catch(() => null) : null;
  if (!caller) {
    return { status: 401, body: { error: 'Yêu cầu đăng nhập để sử dụng tính năng AI.' } };
  }

  const ai = getServerGeminiClient();
  if (!ai) {
    return {
      status: 200,
      body: {
        available: false,
        levels: {},
      },
    };
  }

  const body = (req.body || {}) as {
    items?: Array<{ id?: unknown; content?: unknown; type?: unknown }>;
  };

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return {
      status: 200,
      body: {
        available: true,
        levels: {},
      },
    };
  }

  // Cap batch size so classification stays fast and bounded
  const safeItems = body.items
    .slice(0, 40)
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id.slice(0, 120) : '',
      type: typeof item.type === 'string' ? item.type.slice(0, 40) : '',
      content: stripNoisyContent(item.content, 400),
    }))
    .filter((item) => item.id && item.content);

  if (safeItems.length === 0) {
    return {
      status: 200,
      body: {
        available: true,
        levels: {},
      },
    };
  }

  try {
    const prompt = `Phân loại mức độ nhận thức theo chương trình GDPT 2018 (môn Hóa học / Khoa học tự nhiên) cho từng câu hỏi dưới đây.
Chọn đúng 1 trong 4 giá trị:
- "nhan_biet": ghi nhớ khái niệm, công thức, tính chất cơ bản trực tiếp.
- "thong_hieu": giải thích hiện tượng, so sánh, xác định sản phẩm/tính chất ở mức hiểu.
- "van_dung": tính toán, kết hợp nhiều phản ứng hoặc tình huống thực tiễn.
- "van_dung_cao": bài toán tổng hợp nhiều bước, biện luận phức tạp hoặc phân tích chuyên sâu.

Danh sách câu hỏi:
${safeItems.map((it, idx) => `${idx + 1}. [id=${it.id}] (${it.type}): ${it.content}`).join('\n')}`;

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              level: { type: Type.STRING },
            },
          },
        },
      },
    });

    const rawText = (response.text || '[]').trim();
    const parsed = JSON.parse(rawText);
    const levels: Record<string, CognitiveLevel> = {};

    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry.id === 'string' &&
          typeof entry.level === 'string' &&
          VALID_LEVELS.has(entry.level as CognitiveLevel)
        ) {
          levels[entry.id] = entry.level as CognitiveLevel;
        }
      }
    }

    return {
      status: 200,
      body: {
        available: true,
        levels,
      },
    };
  } catch (err) {
    console.error('[HQTest Gemini] classify-levels fallback:', err instanceof Error ? err.message : err);
    return {
      status: 200,
      body: {
        available: false,
        levels: {},
      },
    };
  }
}

/**
 * POST /api/gemini/explain
 * Server-side chemistry explanation generator (migrated off browser SDK).
 */
export async function handleExplainChemistryQuestion(
  req: HttpRequestLike
): Promise<HttpResponseLike> {
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    return { status: 405, body: { error: 'Method Not Allowed' } };
  }

  const token = extractBearerToken(req.headers);
  const caller = token ? await verifyFirebaseIdToken(token).catch(() => null) : null;
  if (!caller) {
    return { status: 401, body: { error: 'Yêu cầu đăng nhập để tạo lời giải AI.' } };
  }

  const ai = getServerGeminiClient();
  if (!ai) {
    return {
      status: 503,
      body: {
        error: 'Chưa cấu hình GEMINI_API_KEY trên máy chủ để tạo lời giải AI tự động.',
      },
    };
  }

  const body = (req.body || {}) as {
    content?: string;
    type?: string;
    options?: Array<{ id?: string; text?: string }>;
    correctOptionId?: string;
    statements?: Array<{ id?: string; statement?: string }>;
  };

  if (!body.content || typeof body.content !== 'string') {
    return { status: 400, body: { error: 'Thiếu nội dung câu hỏi.' } };
  }

  try {
    const cleanContent = stripNoisyContent(body.content, 1600);
    const optionsLine = Array.isArray(body.options) && body.options.length > 0
      ? `Các phương án: ${body.options.slice(0, 6).map((o) => `${o.id}. ${stripNoisyContent(o.text, 300)}`).join('; ')}`
      : '';
    const statementsLine = Array.isArray(body.statements) && body.statements.length > 0
      ? `Mệnh đề: ${body.statements.slice(0, 6).map((s) => `${s.id}) ${stripNoisyContent(s.statement, 300)}`).join('; ')}`
      : '';

    const prompt = `Bạn là chuyên gia giảng dạy môn Hóa học THPT và Chuyên Hóa Việt Nam. Hãy viết lời giải chi tiết, rõ ràng, khoa học cho câu hỏi sau:
Nội dung: ${cleanContent}
Dạng câu: ${body.type || ''}
${optionsLine}
${body.correctOptionId ? `Đáp án đúng: ${body.correctOptionId}` : ''}
${statementsLine}

Yêu cầu:
- Trình bày phương trình hóa học đầy đủ, đúng điều kiện nhiệt độ/xúc tác.
- Giải thích bản chất hiện tượng hóa học hoặc tính toán từng bước.
- Ngắn gọn, súc tích, chuẩn chương trình giáo dục phổ thông mới.`;

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });

    return {
      status: 200,
      body: {
        explanation: response.text || 'Không thể tạo lời giải tự động.',
      },
    };
  } catch (err) {
    console.error('[HQTest Gemini] explain error:', err instanceof Error ? err.message : err);
    return {
      status: 502,
      body: {
        error: 'Đã xảy ra lỗi khi kết nối tới mô hình AI. Vui lòng thử lại sau.',
      },
    };
  }
}
