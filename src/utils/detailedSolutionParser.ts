import type { Question, QuestionType } from '../types';
import {
  cleanSectionHeaderLine,
  detectSectionHeader,
  isExamHeaderOrInstructionLine,
  isExamMetadataLine,
  isLessonOrExamTitleLine,
  removeDiacritics,
} from './sectionDetector';

export interface ParsedSolutionTag {
  tagCode: string | null;
  tagSection: QuestionType | null;
  tagLocalNumber: number | null;
  cleanedText: string;
}

export interface DetailedSolutionEntry {
  number: number;
  globalOrder: number;
  explicitSection: QuestionType | null;
  tagSection: QuestionType | null;
  tagCode: string | null;
  tagLocalNumber: number | null;
  explanation: string;
}

export type DetailedSolutionFormat =
  | 'template1_grouped'
  | 'template2_sectioned'
  | 'mixed'
  | 'none';

export interface DetailedSolutionsBoundary {
  startLineIndex: number;
  skipHeaderLine: boolean;
  detectionMode: 'explicit_header' | 'implicit_sectioned' | 'solutions_only' | 'none';
}

export interface ParsedDetailedSolutionsResult {
  foundHeader: boolean;
  startLineIndex: number;
  detectionMode: DetailedSolutionsBoundary['detectionMode'];
  format: DetailedSolutionFormat;
  entries: DetailedSolutionEntry[];
}

export interface ParseDetailedSolutionsOptions {
  /**
   * - 'auto' (mặc định): Tự tìm ranh giới lời giải trong toàn bộ đề thi (sau tiêu đề lời giải hoặc sau khối Đáp án/Hết).
   * - 'solutions_only': Parse trực tiếp văn bản lời giải độc lập (bắt đầu ngay từ PHẦN I... hoặc 1. [HH12-...]).
   */
  mode?: 'auto' | 'solutions_only';
}

/**
 * Strips light markdown/HTML formatting wrappers around a line solely for structural detection
 * (never used to mutate chemistry HTML/LaTeX inside the final explanation text).
 */
function stripLineDecorators(rawLine: string): string {
  return rawLine
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\||\|$/g, '')
    .replace(/\*{1,3}|_{1,3}|`+/g, '')
    .replace(/[\t\r]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Detects an explicit Detailed Solutions section header:
 * - "HƯỚNG DẪN GIẢI CHI TIẾT:"
 * - "LỜI GIẢI CHI TIẾT:"
 * - "GIẢI CHI TIẾT:"
 * - "ĐÁP ÁN CHI TIẾT:"
 * - "HƯỚNG DẪN CHẤM VÀ GIẢI CHI TIẾT"
 * - Standalone "HƯỚNG DẪN GIẢI:" / "LỜI GIẢI:"
 *
 * Intentionally does NOT match combined "ĐÁP ÁN VÀ HƯỚNG DẪN GIẢI" headers that often precede
 * the answer key tables; those are handled safely via implicit Mẫu 2 boundary detection below.
 */
export function isDetailedSolutionsHeader(rawLine: string): boolean {
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 140) return false;
  const norm = removeDiacritics(cleaned);
  if (!norm) return false;

  // Never match numbered items or prose sentences
  if (/^(?:cau|bai|\d+)\b/i.test(norm)) return false;

  // Strip optional leading "PHẦN" / "MỤC" prefix before solution headings
  const body = norm.replace(/^(?:phan|muc)\s+/, '');

  if (
    /^(?:huong\s+dan\s+giai\s+chi\s+tiet|loi\s+giai\s+chi\s+tiet|dap\s+an\s+chi\s+tiet|huong\s+dan\s+cham\s+va\s+giai\s+chi\s+tiet|huong\s+dan\s+cham\s+chi\s+tiet)\b/i.test(
      body
    )
  ) {
    return true;
  }

  if (/^(?:giai\s+chi\s+tiet|huong\s+dan\s+giai|loi\s+giai)\s*(?:[:\-–—].{0,40})?$/i.test(body)) {
    return true;
  }

  return false;
}

/**
 * Detects a section header inside Detailed Solutions (Mẫu 2), supporting uppercase/lowercase
 * ("PHẦN I...", "Phần II...", "Phần III...", "PHẦN II. Hướng dẫn giải.", "II. Đúng/Sai").
 */
export function detectSolutionSectionHeader(rawLine: string): QuestionType | null {
  const standard = detectSectionHeader(rawLine);
  if (standard) return standard;

  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 320) return null;
  const norm = removeDiacritics(cleaned);
  if (!norm) return null;

  const m = norm.match(
    /^(?:(?:\d+|[a-z])\s*[.)]\s*)?(?:phan|muc)\s*(?:(iii|3)|(ii|2)|(i|1))\b[\s.:–—\-\/]*(.*)$/i
  );
  if (!m) return null;

  const rest = (m[4] || '').replace(/^\([^)]*\)\s*[.:–—\-\/]*\s*/, '').trim();
  const isPart3 = !!m[1];
  const isPart2 = !!m[2];
  const defaultByRoman: QuestionType = isPart3
    ? 'part3_short_answer'
    : isPart2
    ? 'part2_true_false'
    : 'part1_single_choice';

  if (!rest) return defaultByRoman;

  if (
    /^(?:huong\s+dan\s+giai|loi\s+giai|giai\s+chi\s+tiet|dap\s+an|trac\s+nghiem|cau\s+trac\s+nghiem|dung\s*[-–\/]?\s*sai|tra\s+loi\s+ngan)\b/i.test(
      rest
    )
  ) {
    if (/\btra\s+loi\s+ngan\b/i.test(rest)) return 'part3_short_answer';
    if (/\bdung\s*[-–\/]?\s*sai\b/i.test(rest)) return 'part2_true_false';
    return defaultByRoman;
  }

  return null;
}

/**
 * Detects trailing/inline footnote lines such as "Ghi chú:", "Lưu ý:", "Chú ý:"
 * so they never corrupt answer table extraction or get glued to the last question's explanation.
 */
export function isNoteLine(rawLine: string): boolean {
  const stripped = stripLineDecorators(rawLine);
  if (!stripped) return false;
  const norm = removeDiacritics(stripped.replace(/^[\-*•◦▪>\s]+/, ''));
  if (!norm) return false;

  return /^(?:ghi\s*chu|luu\s*y|chu\s*y|chu\s*thich)(?:\s*[:\-–—]|$)/i.test(norm);
}

/**
 * Parses a structured leading question bank / matrix tag such as:
 *   [HH12-NB-01], [HH12-VDC-10], [HH12-TF-NB-01], [HH12-TF-VDC-04], [HH12-SA-NB-01], [HH12-SA-NB-06]
 *
 * Strictly requires at least one hyphen and uppercase alphanumeric segments so chemical notations
 * like [H+], [OH-], [Fe3+], [Cu(NH3)4]2+ are NEVER matched or stripped.
 */
export function parseSolutionTag(rawText: string): ParsedSolutionTag {
  if (!rawText) {
    return {
      tagCode: null,
      tagSection: null,
      tagLocalNumber: null,
      cleanedText: '',
    };
  }

  const tagMatch = rawText.match(
    /^\s*(?:<(?:strong|b|em|i|u|span)(?:\s[^>]*)?>|\*{1,3}|_{1,2})*\s*\[([A-Za-z]{1,8}\d{0,2}(?:-[A-Za-z0-9]{1,10}){1,5})\]\s*(?:<\/(?:strong|b|em|i|u|span)>|\*{1,3}|_{1,2})*\s*(?:[:\-–—]|\.(?!\.))?\s*/
  );

  if (!tagMatch) {
    return {
      tagCode: null,
      tagSection: null,
      tagLocalNumber: null,
      cleanedText: rawText.trim(),
    };
  }

  const tagCode = tagMatch[1].toUpperCase();
  const segments = tagCode.split('-').filter(Boolean);

  let tagSection: QuestionType | null = null;
  if (segments.some((s) => s === 'TF' || s === 'DS' || s === 'TRUEFALSE')) {
    tagSection = 'part2_true_false';
  } else if (segments.some((s) => s === 'SA' || s === 'TLN' || s === 'SHORT')) {
    tagSection = 'part3_short_answer';
  } else if (
    segments.some((s) =>
      ['MC', 'MCQ', 'TN', 'NB', 'TH', 'VD', 'VDC', 'M1', 'M2', 'M3', 'M4'].includes(s)
    )
  ) {
    tagSection = 'part1_single_choice';
  }

  const lastSeg = segments[segments.length - 1] || '';
  const numMatch = lastSeg.match(/^0*(\d{1,3})$/);
  const tagLocalNumber = numMatch ? parseInt(numMatch[1], 10) : null;

  const cleanedText = rawText
    .slice(tagMatch[0].length)
    .replace(/^(?:\*{1,2}|_{1,2})\s*/, '')
    .trim();

  return {
    tagCode,
    tagSection,
    tagLocalNumber,
    cleanedText,
  };
}

/**
 * Strips leading bold/HTML wrappers around an item prefix like "**1.**", "**Câu 1.**", "<b>Câu 2:</b>"
 * while preserving the rest of the line intact.
 */
function unwrapLeadingItemPrefix(line: string): string {
  return line
    .replace(
      /^\s*<(?:strong|b)(?:\s[^>]*)?>\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*(?:[:.)\-–—]?))\s*<\/(?:strong|b)>\s*/i,
      '$1 '
    )
    .replace(
      /^\s*\*{1,3}\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*(?:[:.)\-–—]?))\s*\*{1,3}\s*/i,
      '$1 '
    )
    .replace(
      /^\s*\*{1,3}\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)\-–—]\s*\[[^\]]+\])\s*\*{1,3}\s*/i,
      '$1 '
    )
    .replace(/^\s*\*{1,3}(?=(?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)\-–—])/i, '')
    .trim();
}

/**
 * Checks whether a line looks like a compact answer-key-only entry (not a detailed prose explanation).
 * Examples returning true: "A", "B", "4", "58,4", "a-Đ, b-S, c-Đ, d-S", "Đ S Đ Đ".
 */
function looksLikeCompactAnswerKeyOnly(rest: string): boolean {
  const clean = stripLineDecorators(rest);
  if (!clean) return true;
  // Single MCQ option: "A", "B.", "C)"
  if (/^[A-D]\s*[.)]?$/i.test(clean)) return true;
  // Pure numeric short answer (with optional short unit)
  if (/^[-+]?\d+(?:[.,]\d+)?(?:\s*[a-zA-Z/%°]{1,6})?$/.test(clean)) return true;
  // Compact True/False row: "Đ S Đ S" or "a-Đ, b-S, c-Đ, d-S"
  if (/^(?:(?:Đúng|Sai|True|False|[ĐSTF])[\s,;|]+){2,}(?:Đúng|Sai|True|False|[ĐSTF])$/i.test(clean)) {
    return true;
  }
  if (/^(?:\(?[a-d]\)?[\s.:\-–—]+(?:Đúng|Sai|True|False|[ĐSTF])[\s,;|]*){2,}$/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Inspects lines immediately following a post-exam "PHẦN I/II/III" header to determine whether
 * they form an implicit Mẫu 2 Detailed Solutions block (prose "Câu 1. [lời giải]")
 * rather than an answer table or an exam question body with A/B/C/D options.
 */
function looksLikeImplicitSectionedSolutions(rawLines: string[], sectionLineIdx: number): boolean {
  let proseSolutions = 0;
  let totalProseChars = 0;
  let mcqOptionLines = 0;
  let checkedLines = 0;

  for (let j = sectionLineIdx + 1; j < rawLines.length && checkedLines < 28; j++) {
    const raw = rawLines[j];
    const line = unwrapLeadingItemPrefix(raw);
    if (!line) continue;

    // Stop at the next section header once we've scanned enough lines
    if (detectSolutionSectionHeader(line)) {
      if (proseSolutions > 0 || mcqOptionLines > 0) break;
      continue;
    }

    if (isExamHeaderOrInstructionLine(line) || isNoteLine(line)) continue;
    checkedLines++;

    // Horizontal table header ("Câu 1 2 3 4 5 ...") -> definitely an answer table, NOT Mẫu 2 solutions
    if (/^Câu(?:\s*:)?\s+\d+(?:\s+\d+){2,}\s*$/i.test(stripLineDecorators(line))) {
      return false;
    }

    // MCQ option lines ("A. ...", "B. ...") -> looks like an exam question body, NOT detailed solutions
    if (/^[A-D]\s*[.)]\s+\S/.test(stripLineDecorators(line))) {
      mcqOptionLines++;
      if (mcqOptionLines >= 2) return false;
      continue;
    }

    const cauMatch = line.match(/^(?:câu|bài)\s*(\d{1,3})\s*(?:[:.)\-–—]\s*|\s+(?=\[)|\s*$)(.*)$/i);
    if (cauMatch && !/^(?:đến|tới)\s+câu\b/i.test((cauMatch[2] || '').trim())) {
      let body = (cauMatch[2] || '').trim();
      // If "Câu 1." is standalone on its own line, peek at the next line for explanation prose
      if (!body && j + 1 < rawLines.length) {
        const peek = stripLineDecorators(rawLines[j + 1]);
        if (peek && !/^[A-D]\s*[.)]\s+/.test(peek) && !/^[a-d]\)\s*(?:Đúng|Sai|[ĐSTF])\s*$/i.test(peek)) {
          body = peek;
        }
      }
      const cleanBody = stripLineDecorators(body);
      if (cleanBody && !looksLikeCompactAnswerKeyOnly(cleanBody)) {
        const wordCount = cleanBody.split(/\s+/).filter(Boolean).length;
        if (cleanBody.length >= 14 || wordCount >= 3) {
          proseSolutions++;
          totalProseChars += cleanBody.length;
        }
      }
    }
  }

  return proseSolutions >= 2 || (proseSolutions >= 1 && totalProseChars >= 24);
}

/**
 * Locates the exact start index of the Detailed Solutions block inside normalized lines,
 * supporting both:
 * - Explicit headers ("HƯỚNG DẪN GIẢI CHI TIẾT:", "LỜI GIẢI CHI TIẾT:", ...)
 * - Implicit Mẫu 2 sectioned solutions appearing after "---Hết---" / "ĐÁP ÁN" tables
 * - Standalone "solutions_only" mode starting directly with "PHẦN I..." or "1. [HH12-...]"
 */
export function findDetailedSolutionsStartIndex(
  rawLines: string[],
  mode: 'auto' | 'solutions_only' = 'auto'
): DetailedSolutionsBoundary {
  if (rawLines.length === 0) {
    return { startLineIndex: -1, skipHeaderLine: false, detectionMode: 'none' };
  }

  if (mode === 'solutions_only') {
    if (isDetailedSolutionsHeader(rawLines[0])) {
      return { startLineIndex: 0, skipHeaderLine: true, detectionMode: 'explicit_header' };
    }
    return { startLineIndex: 0, skipHeaderLine: false, detectionMode: 'solutions_only' };
  }

  // 1. Explicit header ("HƯỚNG DẪN GIẢI CHI TIẾT:", "LỜI GIẢI CHI TIẾT:", ...)
  for (let i = 0; i < rawLines.length; i++) {
    if (isDetailedSolutionsHeader(rawLines[i])) {
      return { startLineIndex: i, skipHeaderLine: true, detectionMode: 'explicit_header' };
    }
  }

  // 2. Implicit Mẫu 2 block strictly AFTER the exam body ("---Hết---" or "ĐÁP ÁN...")
  let postExamAnchor = -1;
  for (let i = 3; i < rawLines.length; i++) {
    const cleaned = stripLineDecorators(rawLines[i]);
    if (
      /^[\-–—*_\s]*HẾT[\-–—*_\s]*$/i.test(cleaned) ||
      /^(?:BẢNG\s+)?ĐÁP\s*ÁN(?:\s*(?:VÀ|&)\s*(?:HƯỚNG\s*DẪN\s*GIẢI|LỜI\s*GIẢI|THANG\s*ĐIỂM).*)?(?:\s*[:\-–—])?\s*$/i.test(
        cleaned
      ) ||
      /^HƯỚNG\s*DẪN\s*CHẤM\b/i.test(cleaned)
    ) {
      postExamAnchor = i;
      break;
    }
  }

  if (postExamAnchor !== -1) {
    for (let i = postExamAnchor + 1; i < rawLines.length; i++) {
      if (detectSolutionSectionHeader(rawLines[i])) {
        if (looksLikeImplicitSectionedSolutions(rawLines, i)) {
          return {
            startLineIndex: i,
            skipHeaderLine: false,
            detectionMode: 'implicit_sectioned',
          };
        }
      }
    }
  }

  return { startLineIndex: -1, skipHeaderLine: false, detectionMode: 'none' };
}

/**
 * Parses the Detailed Solutions block into structured solution entries, supporting both:
 * - Mẫu 1 (grouped): "1. [HH12-NB-01] ..." .. "20. [HH12-SA-NB-06] ..." (also untagged 1..20 or bare Word auto-list tags)
 * - Mẫu 2 (sectioned): "PHẦN I..." -> "Câu 1. ...", "Phần II..." -> "Câu 1. ...", "Phần III..." -> "Câu 1. ..."
 * - Safely ignores trailing/inline "Ghi chú:" / "Lưu ý:" blocks without polluting explanations.
 */
export function parseDetailedSolutionsBlock(
  rawText: string,
  options?: ParseDetailedSolutionsOptions
): ParsedDetailedSolutionsResult {
  const rawLines = rawText
    .replace(/\u2028|\u2029/g, '\n')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^[\-:|\s_—–=]+$/.test(l));

  const boundary = findDetailedSolutionsStartIndex(rawLines, options?.mode || 'auto');

  if (boundary.startLineIndex === -1) {
    return {
      foundHeader: false,
      startLineIndex: -1,
      detectionMode: 'none',
      format: 'none',
      entries: [],
    };
  }

  const solutionLines = rawLines.slice(
    boundary.skipHeaderLine ? boundary.startLineIndex + 1 : boundary.startLineIndex
  );
  const entries: DetailedSolutionEntry[] = [];

  let currentSection: QuestionType | null = null;
  let inNoteBlock = false;
  let numberingMode: 'unknown' | 'explicit_cau' | 'bare_number' | 'bare_tag' = 'unknown';

  let activeEntry: {
    number: number;
    explicitSection: QuestionType | null;
    tagSection: QuestionType | null;
    tagCode: string | null;
    tagLocalNumber: number | null;
    lines: string[];
  } | null = null;

  let lastAcceptedNumber: number | null = null;

  const finalizeActive = () => {
    if (!activeEntry) return;
    const explanation = activeEntry.lines.join('\n').trim();
    if (explanation) {
      entries.push({
        number: activeEntry.number,
        globalOrder: entries.length + 1,
        explicitSection: activeEntry.explicitSection,
        tagSection: activeEntry.tagSection,
        tagCode: activeEntry.tagCode,
        tagLocalNumber: activeEntry.tagLocalNumber,
        explanation,
      });
    }
    activeEntry = null;
  };

  for (let i = 0; i < solutionLines.length; i++) {
    const originalLine = solutionLines[i];
    const line = unwrapLeadingItemPrefix(originalLine);
    if (!line) continue;

    // 1. "Ghi chú:" / "Lưu ý:" terminates current explanation and enters note-ignore mode
    if (isNoteLine(line)) {
      finalizeActive();
      inNoteBlock = true;
      continue;
    }

    // 2. Check PHẦN I / Phần II / Phần III section transition FIRST (Mẫu 2)
    //    Checked before Câu/number matching so "1. PHẦN I..." or "Phần II..." updates currentSection cleanly.
    const detectedSec = detectSolutionSectionHeader(line);
    if (detectedSec) {
      finalizeActive();
      inNoteBlock = false;
      currentSection = detectedSec;
      lastAcceptedNumber = null;
      continue;
    }

    // 3. Skip section instruction lines ("Thí sinh trả lời từ câu 1 đến câu 10...", wrapped "câu 1 đến câu 10.")
    if (isExamHeaderOrInstructionLine(line)) {
      continue;
    }

    // 4. Check explicit "Câu N." / "Câu N:" / "Câu N)" / "Câu N -" / "Bài N." (case-insensitive, Mẫu 2 & legacy)
    const cauMatch = line.match(
      /^(?:câu|bài)\s*(\d{1,3})\s*(?:[:.)\-–—]\s*|\s+(?=\[)|\s*$)(.*)$/i
    );
    if (cauMatch && !/^(?:đến|tới)\s+câu\b/i.test((cauMatch[2] || '').trim())) {
      finalizeActive();
      inNoteBlock = false;
      numberingMode = 'explicit_cau';
      const qNum = parseInt(cauMatch[1], 10);
      const tagInfo = parseSolutionTag(cauMatch[2] || '');
      activeEntry = {
        number: qNum,
        explicitSection: currentSection,
        tagSection: tagInfo.tagSection,
        tagCode: tagInfo.tagCode,
        tagLocalNumber: tagInfo.tagLocalNumber,
        lines: tagInfo.cleanedText ? [tagInfo.cleanedText] : [],
      };
      lastAcceptedNumber = qNum;
      continue;
    }

    // 5. Check bare numbered entry (Mẫu 1): "1. [HH12-NB-01] ..." .. "20. [HH12-SA-NB-06] ..." or "1. Chọn A..."
    const bareNumMatch = line.match(/^(\d{1,3})\s*[.):]\s+(.+)$/);
    if (bareNumMatch) {
      const qNum = parseInt(bareNumMatch[1], 10);
      const rest = bareNumMatch[2].trim();
      const tagInfo = parseSolutionTag(rest);

      const hasStructuredTag = tagInfo.tagCode !== null;
      const isExpectedSequential =
        lastAcceptedNumber === null
          ? qNum === 1
          : qNum === lastAcceptedNumber + 1 ||
            (currentSection !== null && qNum === 1) ||
            (qNum > lastAcceptedNumber && qNum <= lastAcceptedNumber + 3);

      const allowBareNumber =
        hasStructuredTag ||
        (numberingMode !== 'explicit_cau' && !inNoteBlock && isExpectedSequential);

      if (allowBareNumber) {
        finalizeActive();
        inNoteBlock = false;
        numberingMode = 'bare_number';
        activeEntry = {
          number: qNum,
          explicitSection: currentSection,
          tagSection: tagInfo.tagSection,
          tagCode: tagInfo.tagCode,
          tagLocalNumber: tagInfo.tagLocalNumber,
          lines: tagInfo.cleanedText ? [tagInfo.cleanedText] : [],
        };
        lastAcceptedNumber = qNum;
        continue;
      }
    }

    // 6. Check bare structured tag line (when Word auto-numbering dropped "1."): "[HH12-NB-01] ..."
    const bareTagInfo = parseSolutionTag(line);
    if (bareTagInfo.tagCode !== null && bareTagInfo.cleanedText) {
      finalizeActive();
      inNoteBlock = false;
      if (numberingMode === 'unknown') {
        numberingMode = 'bare_tag';
      }
      const nextNum: number = (lastAcceptedNumber ?? 0) + 1;
      activeEntry = {
        number: nextNum,
        explicitSection: currentSection,
        tagSection: bareTagInfo.tagSection,
        tagCode: bareTagInfo.tagCode,
        tagLocalNumber: bareTagInfo.tagLocalNumber,
        lines: [bareTagInfo.cleanedText],
      };
      lastAcceptedNumber = nextNum;
      continue;
    }

    // 7. Skip general exam boilerplate/metadata lines
    if (isExamMetadataLine(line) || isLessonOrExamTitleLine(line)) {
      continue;
    }

    // 8. Continuation line for the currently open solution (skipped if inside a "Ghi chú:" block)
    if (!inNoteBlock && activeEntry) {
      activeEntry.lines.push(originalLine);
    }
  }

  finalizeActive();

  const hasSectionedEntries = entries.some((e) => e.explicitSection !== null);
  const hasGroupedEntries = entries.some((e) => e.explicitSection === null);
  const format: DetailedSolutionFormat =
    entries.length === 0
      ? 'none'
      : hasSectionedEntries && !hasGroupedEntries
      ? 'template2_sectioned'
      : !hasSectionedEntries && hasGroupedEntries
      ? 'template1_grouped'
      : 'mixed';

  return {
    foundHeader: true,
    startLineIndex: boundary.startLineIndex,
    detectionMode: boundary.detectionMode,
    format,
    entries,
  };
}

/**
 * Maps parsed detailed solution entries accurately onto the parsed Question[] list
 * across Part I, Part II, and Part III, returning a map of question.id -> explanation.
 *
 * Handles both formats seamlessly:
 * - Mẫu 1: Continuous global numbering 1..20 with or without [HH12-...] / [HH12-TF-...] / [HH12-SA-...] tags
 * - Mẫu 2: Sectioned numbering (PHẦN I: Câu 1..10, Phần II: Câu 1..4, Phần III: Câu 1..6)
 * - Exact tag matching when the question's rawSourceText also carries [HH12-...]
 * - Legacy Part III-only solution blocks (e.g., Câu 1..7 without repeating PHẦN III)
 */
export function mapDetailedSolutionsToQuestions(
  questions: Question[],
  entries: DetailedSolutionEntry[]
): Map<string, string> {
  const result = new Map<string, string>();
  if (questions.length === 0 || entries.length === 0) return result;

  const byType: Record<QuestionType, Question[]> = {
    part1_single_choice: [],
    part1_multiple_choice: [],
    part2_true_false: [],
    part3_short_answer: [],
  };

  for (const q of questions) {
    byType[q.type].push(q);
  }

  const part1Bucket = [...byType.part1_single_choice, ...byType.part1_multiple_choice];
  const p1Count = part1Bucket.length;
  const p2Count = byType.part2_true_false.length;
  const p3Count = byType.part3_short_answer.length;

  const getSectionBucket = (section: QuestionType): Question[] =>
    section === 'part1_single_choice' || section === 'part1_multiple_choice'
      ? part1Bucket
      : byType[section];

  // Ordered sequence matching standard exam order: Part I -> Part II -> Part III
  const orderedQuestions: Question[] = [
    ...part1Bucket,
    ...byType.part2_true_false,
    ...byType.part3_short_answer,
  ];

  // Detect continuous global numbering (Mẫu 1: 1..20 without PHẦN I/II/III headers inside solutions)
  const hasExplicitSections = entries.some((e) => e.explicitSection !== null);
  const numbers = entries.map((e) => e.number);
  const isStrictlyIncreasing = numbers.every((n, idx) => idx === 0 || n > numbers[idx - 1]);
  const maxEntryNum = numbers.length > 0 ? Math.max(...numbers) : 0;
  const hasMultiplePartsInExam = [p1Count > 0, p2Count > 0, p3Count > 0].filter(Boolean).length >= 2;

  const isContinuousGlobal =
    !hasExplicitSections &&
    isStrictlyIncreasing &&
    hasMultiplePartsInExam &&
    (maxEntryNum > p1Count || entries.length === orderedQuestions.length);

  // Track next sequential cursor per section for tagSection-only fallback
  const sectionCursor: Record<QuestionType, number> = {
    part1_single_choice: 0,
    part1_multiple_choice: 0,
    part2_true_false: 0,
    part3_short_answer: 0,
  };

  const assignTo = (q: Question | undefined, explanation: string): boolean => {
    if (!q || !explanation.trim()) return false;
    result.set(q.id, explanation.trim());
    return true;
  };

  for (const entry of entries) {
    // Priority 1: Exact tag code match in question rawSourceText
    if (entry.tagCode) {
      const needle = `[${entry.tagCode}]`.toUpperCase();
      const exactTagQ = orderedQuestions.find(
        (q) => !result.has(q.id) && (q.rawSourceText || '').toUpperCase().includes(needle)
      );
      if (exactTagQ && assignTo(exactTagQ, entry.explanation)) {
        continue;
      }
    }

    // Priority 2 (Mẫu 2): Explicit PHẦN I / Phần II / Phần III header -> map (currentSection, number)
    if (entry.explicitSection) {
      const bucket = getSectionBucket(entry.explicitSection);
      const target = bucket[entry.number - 1];
      if (assignTo(target, entry.explanation)) {
        continue;
      }
    }

    // Priority 3 (Mẫu 1): Continuous global numbering 1..N (e.g. 1..10 -> P1, 11..14 -> P2, 15..20 -> P3)
    // Confirmed against tagSection when a tag is present so misaligned tags never jump sections.
    if (isContinuousGlobal && entry.number >= 1 && entry.number <= orderedQuestions.length) {
      const globalCandidate = orderedQuestions[entry.number - 1];
      const matchesSectionType =
        !entry.tagSection ||
        globalCandidate.type === entry.tagSection ||
        (entry.tagSection === 'part1_single_choice' &&
          globalCandidate.type === 'part1_multiple_choice');
      if (globalCandidate && matchesSectionType && assignTo(globalCandidate, entry.explanation)) {
        continue;
      }
    }

    // Priority 4 (Mẫu 1 tagged): Tag-inferred section + local number from tag ([HH12-TF-NB-01] -> P2 Q1, [HH12-SA-NB-06] -> P3 Q6)
    if (entry.tagSection && entry.tagLocalNumber !== null && entry.tagLocalNumber >= 1) {
      const bucket = getSectionBucket(entry.tagSection);
      const target = bucket[entry.tagLocalNumber - 1];
      if (target && !result.has(target.id) && assignTo(target, entry.explanation)) {
        continue;
      }
    }

    // Priority 5: Tag-inferred section sequential fallback
    if (entry.tagSection) {
      const bucket = getSectionBucket(entry.tagSection);
      while (
        sectionCursor[entry.tagSection] < bucket.length &&
        result.has(bucket[sectionCursor[entry.tagSection]].id)
      ) {
        sectionCursor[entry.tagSection]++;
      }
      const nextUnassigned = bucket[sectionCursor[entry.tagSection]];
      if (nextUnassigned && assignTo(nextUnassigned, entry.explanation)) {
        sectionCursor[entry.tagSection]++;
        continue;
      }
    }

    // Priority 6: Unsectioned legacy solutions block without tags
    if (!hasExplicitSections) {
      if (
        p3Count > 0 &&
        p1Count > entries.length &&
        entry.number >= 1 &&
        entry.number <= p3Count &&
        !result.has(byType.part3_short_answer[entry.number - 1].id)
      ) {
        if (assignTo(byType.part3_short_answer[entry.number - 1], entry.explanation)) {
          continue;
        }
      }

      if (entry.number >= 1 && entry.number <= orderedQuestions.length) {
        assignTo(orderedQuestions[entry.number - 1], entry.explanation);
      }
    }
  }

  return result;
}
