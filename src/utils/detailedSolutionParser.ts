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

export interface ParsedDetailedSolutionsResult {
  foundHeader: boolean;
  startLineIndex: number;
  entries: DetailedSolutionEntry[];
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
 * Detects the start header of the Detailed Solutions section:
 * - "HƯỚNG DẪN GIẢI CHI TIẾT:"
 * - "LỜI GIẢI CHI TIẾT:"
 * - "GIẢI CHI TIẾT:"
 * - "HƯỚNG DẪN CHẤM VÀ GIẢI CHI TIẾT"
 * - Standalone "HƯỚNG DẪN GIẢI:"
 */
export function isDetailedSolutionsHeader(rawLine: string): boolean {
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 140) return false;
  const norm = removeDiacritics(cleaned);
  if (!norm) return false;

  // Never match numbered items or prose sentences
  if (/^(?:cau|bai|\d+)\b/i.test(norm)) return false;

  if (
    /^(?:huong\s+dan\s+giai\s+chi\s+tiet|loi\s+giai\s+chi\s+tiet|huong\s+dan\s+cham\s+va\s+giai\s+chi\s+tiet|huong\s+dan\s+cham\s+chi\s+tiet)\b/i.test(
      norm
    )
  ) {
    return true;
  }

  if (/^(?:giai\s+chi\s+tiet|huong\s+dan\s+giai)\s*(?:[:\-–—].{0,40})?$/i.test(norm)) {
    return true;
  }

  return false;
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
 * Strips leading bold/HTML wrappers around an item prefix like "**1.**" or "<b>11.</b>"
 * while preserving the rest of the line intact.
 */
function unwrapLeadingItemPrefix(line: string): string {
  return line
    .replace(/^\s*<(?:strong|b)(?:\s[^>]*)?>\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)])\s*<\/(?:strong|b)>\s*/i, '$1 ')
    .replace(/^\s*\*{1,3}\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)])\s*\*{1,3}\s*/i, '$1 ')
    .replace(/^\s*\*{1,3}\s*((?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)]\s*\[[^\]]+\])\s*\*{1,3}\s*/i, '$1 ')
    .replace(/^\s*\*{1,3}(?=(?:(?:Câu|CÂU|Bài|BÀI)\s*)?\d{1,3}\s*[:.)])/i, '')
    .trim();
}

/**
 * Parses the block following "HƯỚNG DẪN GIẢI CHI TIẾT:" into structured solution entries.
 * Supports:
 * 1. Continuous numbered lists with tags: "1. [HH12-NB-01] ..." .. "20. [HH12-SA-NB-06] ..."
 * 2. Continuous numbered lists without tags: "1. ..." .. "20. ..."
 * 3. Word auto-numbered lists where leading numbers were stripped: "[HH12-NB-01] ..."
 * 4. Sectioned "PHẦN I / II / III" + "Câu 1: ..." / "Bài 1: ..." blocks
 * 5. Safely ignores trailing/inline "Ghi chú:" / "Lưu ý:" blocks without polluting explanations
 */
export function parseDetailedSolutionsBlock(rawText: string): ParsedDetailedSolutionsResult {
  const rawLines = rawText
    .replace(/\u2028|\u2029/g, '\n')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^[\-:|\s_—–=]+$/.test(l));

  let startLineIndex = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (isDetailedSolutionsHeader(rawLines[i]) && i >= 1) {
      startLineIndex = i;
      break;
    }
  }

  if (startLineIndex === -1) {
    return {
      foundHeader: false,
      startLineIndex: -1,
      entries: [],
    };
  }

  const solutionLines = rawLines.slice(startLineIndex + 1);
  const entries: DetailedSolutionEntry[] = [];

  let currentExplicitSection: QuestionType | null = null;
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

    // 2. Check explicit "Câu N:" / "Bài N:" header
    const cauMatch = line.match(/^(?:Câu|CÂU|Bài|BÀI)\s*(\d{1,3})\s*(?:[:.)\-–—]\s*|\s+(?=\[))(.*)$/);
    if (cauMatch && !/^(?:đến|tới)\s+câu\b/i.test((cauMatch[2] || '').trim())) {
      finalizeActive();
      inNoteBlock = false;
      numberingMode = 'explicit_cau';
      const qNum = parseInt(cauMatch[1], 10);
      const tagInfo = parseSolutionTag(cauMatch[2] || '');
      activeEntry = {
        number: qNum,
        explicitSection: currentExplicitSection,
        tagSection: tagInfo.tagSection,
        tagCode: tagInfo.tagCode,
        tagLocalNumber: tagInfo.tagLocalNumber,
        lines: tagInfo.cleanedText ? [tagInfo.cleanedText] : [],
      };
      lastAcceptedNumber = qNum;
      continue;
    }

    // 3. Check bare numbered entry: "1. [HH12-NB-01] ..." or "11. [HH12-TF-NB-01] ..." or "1. Chọn A..."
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
            (currentExplicitSection !== null && qNum === 1) ||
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
          explicitSection: currentExplicitSection,
          tagSection: tagInfo.tagSection,
          tagCode: tagInfo.tagCode,
          tagLocalNumber: tagInfo.tagLocalNumber,
          lines: tagInfo.cleanedText ? [tagInfo.cleanedText] : [],
        };
        lastAcceptedNumber = qNum;
        continue;
      }
    }

    // 4. Check bare structured tag line (when Word auto-numbering dropped "1."): "[HH12-NB-01] ..."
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
        explicitSection: currentExplicitSection,
        tagSection: bareTagInfo.tagSection,
        tagCode: bareTagInfo.tagCode,
        tagLocalNumber: bareTagInfo.tagLocalNumber,
        lines: [bareTagInfo.cleanedText],
      };
      lastAcceptedNumber = nextNum;
      continue;
    }

    // 5. Check PHẦN I / II / III section transition inside the solutions block
    const detectedSec = detectSectionHeader(line);
    if (detectedSec) {
      finalizeActive();
      inNoteBlock = false;
      currentExplicitSection = detectedSec;
      lastAcceptedNumber = null;
      continue;
    }

    // 6. Skip general exam boilerplate/metadata lines
    if (
      isExamHeaderOrInstructionLine(line) ||
      isExamMetadataLine(line) ||
      isLessonOrExamTitleLine(line)
    ) {
      continue;
    }

    // 7. Continuation line for the currently open solution (skipped if inside a "Ghi chú:" block)
    if (!inNoteBlock && activeEntry) {
      activeEntry.lines.push(originalLine);
    }
  }

  finalizeActive();

  return {
    foundHeader: true,
    startLineIndex,
    entries,
  };
}

/**
 * Maps parsed detailed solution entries accurately onto the parsed Question[] list
 * across Part I, Part II, and Part III, returning a map of question.id -> explanation.
 *
 * Handles:
 * - Continuous global numbering 1..20 with or without [HH12-...] / [HH12-TF-...] / [HH12-SA-...] tags
 * - Exact tag matching when the question's rawSourceText also carries [HH12-...]
 * - Sectioned numbering (PHẦN I: 1..10, PHẦN II: 1..4, PHẦN III: 1..6)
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

  // Ordered sequence matching standard exam order: Part I -> Part II -> Part III
  const orderedQuestions: Question[] = [
    ...part1Bucket,
    ...byType.part2_true_false,
    ...byType.part3_short_answer,
  ];

  // Detect continuous global numbering (e.g. 1..20 without PHẦN I/II/III headers inside solutions)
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

    // Priority 2: Explicit PHẦN I / II / III header inside the solutions block
    if (entry.explicitSection) {
      const bucket = byType[entry.explicitSection];
      const target = bucket[entry.number - 1];
      if (assignTo(target, entry.explanation)) {
        continue;
      }
    }

    // Priority 3: Continuous global numbering 1..N (e.g. 1..10 -> P1, 11..14 -> P2, 15..20 -> P3)
    // Confirmed against tagSection when a tag is present so misaligned tags never jump sections.
    if (isContinuousGlobal && entry.number >= 1 && entry.number <= orderedQuestions.length) {
      const globalCandidate = orderedQuestions[entry.number - 1];
      if (
        globalCandidate &&
        (!entry.tagSection || globalCandidate.type === entry.tagSection) &&
        assignTo(globalCandidate, entry.explanation)
      ) {
        continue;
      }
    }

    // Priority 4: Tag-inferred section + local number from tag (e.g. [HH12-TF-NB-01] -> Part II Q1, [HH12-SA-NB-06] -> Part III Q6)
    if (entry.tagSection && entry.tagLocalNumber !== null && entry.tagLocalNumber >= 1) {
      const bucket = byType[entry.tagSection];
      const target = bucket[entry.tagLocalNumber - 1];
      if (target && !result.has(target.id) && assignTo(target, entry.explanation)) {
        continue;
      }
    }

    // Priority 5: Tag-inferred section sequential fallback (handles duplicate/custom tag numbers)
    if (entry.tagSection) {
      const bucket = byType[entry.tagSection];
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
      // Legacy exams often only provide solutions for Part III ("Câu 1..6") without repeating "PHẦN III"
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

      // Otherwise map by 1-based global order
      if (entry.number >= 1 && entry.number <= orderedQuestions.length) {
        assignTo(orderedQuestions[entry.number - 1], entry.explanation);
      }
    }
  }

  return result;
}
