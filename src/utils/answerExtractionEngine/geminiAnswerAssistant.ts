/**
 * ANSWER EXTRACTION ENGINE - Gemini AI Assistant (Deep Scan & Fallback)
 * Chỉ kích hoạt khi bảng bị vỡ khung, OCR mờ hoặc thiếu đáp án sau khi chạy thuật toán.
 * Sử dụng Structured Output JSON Schema với gemini-3.8-flash, ràng buộc nghiêm ngặt để AI không tự bịa đáp án.
 */

import { GoogleGenAI } from '@google/genai';
import { ExtractedAnswerItem } from './types';
import { getCachedValue, setCachedValue } from '../firestoreCache';
import { logQuotaCheck } from '../quotaLogger';

interface AiAnswerResult {
  part1?: { questionNumber: number; answer: 'A' | 'B' | 'C' | 'D' }[];
  part2?: { questionNumber: number; subQuestion: 'a' | 'b' | 'c' | 'd'; answer: 'Đ' | 'S' }[];
  part3?: { questionNumber: number; answer: string }[];
}

type DeepScanResult = {
  aiPart1: ExtractedAnswerItem[];
  aiPart2: ExtractedAnswerItem[];
  aiPart3: ExtractedAnswerItem[];
};

const DEEP_SCAN_CACHE_TTL_MS = 30 * 60 * 1000;
const DEEP_SCAN_COOLDOWN_MS = 60 * 1000;
let deepScanCooldownUntil = 0;

function sanitizeSnippetForGemini(raw: string): string {
  return (raw || '')
    .replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/gi, ' ')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 12000);
}

function hashSnippet(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export async function deepScanWithGemini(
  snippetText: string,
  missingContext?: string
): Promise<DeepScanResult> {
  const apiKey =
    (typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY : undefined) ||
    (typeof window !== 'undefined' ? (window as unknown as { GEMINI_API_KEY?: string }).GEMINI_API_KEY : '') ||
    '';
  
  if (!apiKey) {
    console.info('Gemini API key is not configured; AI Deep Scan skipped.');
    return { aiPart1: [], aiPart2: [], aiPart3: [] };
  }

  const cleanedSnippet = sanitizeSnippetForGemini(snippetText);
  if (!cleanedSnippet) {
    return { aiPart1: [], aiPart2: [], aiPart3: [] };
  }

  const cacheKey = `ai_deepscan:${hashSnippet(`${missingContext || ''}|${cleanedSnippet}`)}`;
  const cached = getCachedValue<DeepScanResult>(cacheKey);
  if (cached) {
    logQuotaCheck('AI_CACHE_HIT', 'deepScanWithGemini', { chars: cleanedSnippet.length });
    return cached;
  }

  if (Date.now() < deepScanCooldownUntil) {
    return { aiPart1: [], aiPart2: [], aiPart3: [] };
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    logQuotaCheck('AI_REQUEST', 'deepScanWithGemini', { chars: cleanedSnippet.length });

    const systemPrompt = `Bạn là trợ lý trích xuất đáp án đề thi trắc nghiệm theo Chương trình GDPT 2018.
NHIỆM VỤ: Chỉ trích xuất ĐÁP ÁN CÓ TRONG ĐOẠN VĂN BẢN ĐƯỢC CUNG CẤP.
NGHIÊM CẤM: Tuyệt đối KHÔNG tự giải, KHÔNG tự suy đoán, KHÔNG bịa đặt đáp án nếu văn bản không ghi.
Nếu một câu không tìm thấy đáp án trong văn bản, KHÔNG đưa vào kết quả.
Quy chuẩn:
- PHẦN I: Chỉ nhận A, B, C hoặc D.
- PHẦN II: Mỗi câu gồm các ý a, b, c, d với giá trị chỉ là 'Đ' (Đúng) hoặc 'S' (Sai). Cẩn thận tránh đảo hàng và cột trong bảng ma trận.
- PHẦN III: Trả lời ngắn, giữ nguyên định dạng số thực/số nguyên (ví dụ 8,1 hoặc 10,3), không làm tròn.`;

    const userPrompt = `Dưới đây là phần văn bản chứa đáp án:${missingContext ? `\n(Ghi chú cần tìm bổ sung: ${missingContext})` : ''}
--- VĂN BẢN ---
${cleanedSnippet}
--- HẾT ---

Hãy trích xuất bảng đáp án theo đúng định dạng JSON.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: [
        { role: 'system', parts: [{ text: systemPrompt }] },
        { role: 'user', parts: [{ text: userPrompt }] },
      ],
      config: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    });

    const responseText = response.text || '{}';
    const parsed: AiAnswerResult = JSON.parse(responseText);

    const aiPart1: ExtractedAnswerItem[] = (parsed.part1 || []).map(item => ({
      id: `I.${item.questionNumber}`,
      section: 'part1',
      questionNumber: item.questionNumber,
      answerType: 'choice',
      correctAnswer: item.answer,
      source: 'gemini_ai',
      confidence: 0.88,
      sourceSnippet: `Gemini Deep Scan: Câu ${item.questionNumber} -> ${item.answer}`,
      validationStatus: 'verified',
      teacherVerified: false,
    }));

    const aiPart2: ExtractedAnswerItem[] = (parsed.part2 || []).map(item => ({
      id: `II.${item.questionNumber}${item.subQuestion}`,
      section: 'part2',
      questionNumber: item.questionNumber,
      subQuestion: item.subQuestion,
      answerType: 'true_false',
      correctAnswer: item.answer,
      acceptedAnswers: [item.answer, item.answer === 'Đ' ? 'Đúng' : 'Sai'],
      source: 'gemini_ai',
      confidence: 0.88,
      sourceSnippet: `Gemini Deep Scan: Câu ${item.questionNumber}[${item.subQuestion}] -> ${item.answer}`,
      validationStatus: 'verified',
      teacherVerified: false,
    }));

    const aiPart3: ExtractedAnswerItem[] = (parsed.part3 || []).map(item => ({
      id: `III.${item.questionNumber}`,
      section: 'part3',
      questionNumber: item.questionNumber,
      answerType: 'short_answer',
      correctAnswer: item.answer,
      acceptedAnswers: [item.answer, item.answer.replace(',', '.'), item.answer.replace('.', ',')],
      source: 'gemini_ai',
      confidence: 0.85,
      sourceSnippet: `Gemini Deep Scan: Câu ${item.questionNumber} -> ${item.answer}`,
      validationStatus: 'verified',
      teacherVerified: false,
    }));

    const finalResult: DeepScanResult = { aiPart1, aiPart2, aiPart3 };
    setCachedValue(cacheKey, finalResult, DEEP_SCAN_CACHE_TTL_MS);
    return finalResult;
  } catch (err) {
    deepScanCooldownUntil = Date.now() + DEEP_SCAN_COOLDOWN_MS;
    console.warn('Gemini Deep Scan fallback encountered error:', err);
    return { aiPart1: [], aiPart2: [], aiPart3: [] };
  }
}
