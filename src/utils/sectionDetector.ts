import { QuestionType, SectionDetectionMethod } from '../types';
import { isPassageGroupHeaderLine } from './questionGroupHelper';

export interface SectionDetectionCandidate {
  type: QuestionType | 'ambiguous';
  method: SectionDetectionMethod;
  confidence: number;
  needsConfirmation: boolean;
  warning?: string;
  rawTitle: string;
}

/**
 * Normalizes Vietnamese text to lowercase ASCII without diacritics,
 * explicitly mapping đ/Đ -> d and Unicode Roman numerals -> ASCII I/II/III.
 */
export function removeDiacritics(str: string): string {
  return str
    .replace(/[đĐ]/g, 'd')
    .replace(/Ⅲ/g, 'iii')
    .replace(/Ⅱ/g, 'ii')
    .replace(/Ⅰ/g, 'i')
    .replace(/ⅲ/g, 'iii')
    .replace(/ⅱ/g, 'ii')
    .replace(/ⅰ/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Cleans markdown / HTML / table cell wrappers from a single line
 * so section header detection works regardless of Word formatting or tables.
 */
export function cleanSectionHeaderLine(rawLine: string): string {
  return rawLine
    .replace(/<[^>]+>/g, ' ') // strip HTML tags like <u>, <b>, <strong>
    .replace(/\|/g, ' ')      // unwrap markdown table pipes
    .replace(/\*{1,3}|_{1,3}|`+/g, '') // strip bold/italic/underline markdown markers
    .replace(/^[#>\s•▪◦\-–—:]+/, '')
    .replace(/[\s\-–—]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Strips trailing parenthetical metadata like "(3,0 điểm)", "(12 câu)", "(45 phút)"
 */
function stripTrailingMetadata(norm: string): string {
  return norm
    .replace(/(?:\s*[\(\[][^\)\]]*(?:diem|cau|y|phut|thoi gian|tu cau|toi cau|muc|gdpt)[^\)\]]*[\)\]])+\s*$/gi, '')
    .replace(/(?:\s*[\(\[][\d\s,.\-\/]+[\)\]])+\s*$/g, '')
    .trim();
}

/**
 * Detects explicit question-type keywords in normalized header text
 */
function matchExplicitTypeKeyword(normText: string): QuestionType | null {
  // Part III: Short answer keywords (check before Part I so "trac nghiem tra loi ngan" doesn't match "trac nghiem")
  if (
    /\b(?:trac\s+nghiem\s+tra\s+loi\s+ngan|cau\s+(?:hoi\s+)?tra\s+loi\s+ngan|tra\s+loi\s+ngan|dien\s+khuyet|tra\s+loi\s+tu\s+do|dang\s+thuc\s+tra\s+loi\s+ngan)\b/i.test(normText)
  ) {
    return 'part3_short_answer';
  }

  // Part II: True/False keywords
  if (
    /\b(?:trac\s+nghiem\s+dung\s*[-–—\/\s]*sai|cau\s+(?:hoi\s+)?(?:trac\s+nghiem\s+)?dung\s*[-–—\/\s]*sai|dung\s*[-–—\/\s]+sai|dung\/sai)\b/i.test(normText)
  ) {
    return 'part2_true_false';
  }

  // Part I: Multiple choice keywords
  if (
    /\b(?:trac\s+nghiem\s+(?:4|bon|nhieu)\s+(?:lua\s+chon|phuong\s+an)|cau\s+(?:hoi\s+)?(?:trac\s+nghiem\s+)?nhieu\s+(?:lua\s+chon|phuong\s+an)|nhieu\s+phuong\s+an(?:\s+lua\s+chon)?|4\s+lua\s+chon|mot\s+lua\s+chon|trac\s+nghiem\s+khach\s+quan|khoanh\s+tron)\b/i.test(normText)
  ) {
    return 'part1_single_choice';
  }

  return null;
}

/**
 * Checks whether a normalized remainder looks like a natural prose sentence rather than a section header
 */
function looksLikeProseAfterHeader(normRest: string): boolean {
  if (!normRest) return false;
  // Prose chemistry indicators
  if (
    /\b(?:cua\s+thi\s+nghiem|cua\s+mau|thu\s+duoc|tac\s+dung|phan\s+ung|hoa\s+tan|tao\s+thanh|ket\s+tua|dun\s+nong|cho\s+vao|la\s+chat|la\s+dung\s+dich|la\s+khi|co\s+cong\s+thuc|trong\s+so\s+do|biet\s+rang|nguyen\s+chat|nong\s+do|khoi\s+luong)\b/i.test(normRest)
  ) {
    return true;
  }
  // Too many words without any exam-section vocabulary
  const words = normRest.split(/\s+/).filter(Boolean);
  const hasExamVocab = /\b(?:phan|trac\s+nghiem|cau|lua\s+chon|phuong\s+an|dung|sai|tra\s+loi|ngan|dien\s+khuyet|tu\s+luan|khach\s+quan|diem|thi\s+sinh)\b/i.test(normRest);
  if (!hasExamVocab && words.length > 5) {
    return true;
  }
  return false;
}

/**
 * Detects whether a line is a general exam section header or instruction boilerplate
 * that must NEVER be treated as a question start or question body.
 * Covers:
 * - "PHẦN I", "PHẦN II", "PHẦN III" (and Arabic/Unicode variants)
 * - "Thí sinh trả lời từ câu ... đến câu ..." / "từ câu ... tới câu ..."
 * - "Mỗi câu hỏi thí sinh chỉ chọn một phương án"
 * - "Trong mỗi ý a), b), c), d) ở từng câu / ở mỗi câu..."
 * - Pure wrapped question-range fragments like "câu 1 đến câu 6.", "Câu 1 - 6"
 */
export function isExamHeaderOrInstructionLine(rawLine: string): boolean {
  // Không nuốt nhầm dòng mở đầu ngữ liệu câu hỏi chùm (VD: "Dựa vào thông tin dưới đây để trả lời các câu từ 51 đến 54:")
  if (isPassageGroupHeaderLine(rawLine)) return false;

  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned) return false;
  const norm = removeDiacritics(cleaned);
  if (!norm) return false;

  // 1. Range-only or wrapped range continuation lines: "câu 1 đến câu 6.", "từ câu 1 đến câu 15", "Câu 1 - 6"
  if (
    /^(?:tu\s+)?(?:cau|bai)\s*\d+\s*(?:den|toi|[-–—~]|->)\s*(?:cau\s*)?\d+\b[\s.,;:()]*$/i.test(norm) ||
    /^(?:den|toi)\s+cau\s*\d+\b[\s.,;:()]*$/i.test(norm)
  ) {
    return true;
  }

  // 2. Explicit exam instruction sentences (matched anywhere in short/medium instruction lines, even with prefixes)
  if (cleaned.length <= 600) {
    const hasAnswerRangeInstruction =
      /\b(?:thi\s+sinh\s+tra\s+loi\s+tu\s+cau\s*\d+\s*(?:den|toi)\s*(?:cau\s*)?\d+|tra\s+loi\s+tu\s+cau\s*\d+\s*(?:den|toi)\s*(?:cau\s*)?\d+|tu\s+cau\s*\d+\s*(?:den|toi)\s*cau\s*\d+\s*[.,;:]?\s*(?:moi\s+cau|trong\s+moi\s+y|thi\s+sinh|$))/i.test(
        norm
      );
    const hasSingleChoiceInstruction =
      /\bmoi\s+cau(?:\s+hoi)?(?:\s+thi\s+sinh)?\s+chi\s+chon\s+(?:mot|1)\s+(?:phuong\s+an|dap\s+an|lua\s+chon)\b/i.test(
        norm
      );
    const hasTrueFalseInstruction =
      /\btrong\s+moi\s+y\s*\(?a\)?\s*[,;]\s*\(?b\)?\s*[,;]\s*\(?c\)?\s*[,;]\s*\(?d\)?(?:\s+o\s+(?:tung|moi)\s+cau)?/i.test(
        norm
      ) ||
      /\b(?:o\s+(?:tung|moi)\s+cau\s*,?\s*thi\s+sinh\s+chon\s+dung\s+hoac\s+sai|thi\s+sinh\s+chon\s+dung\s+hoac\s+sai)\b/i.test(
        norm
      );
    const hasPartHeaderPrefix =
      /^(?:(?:\d+|[a-z])\s*[.)]\s*)?(?:phan|muc)\s*(?:iii|ii|i|3|2|1)\b/i.test(norm);

    // Protect real questions that happen to mention a phrase in a long chemistry prompt ONLY if they start with "Câu X." and are not a header/instruction line
    const startsLikeNumberedQuestion = /^(?:cau|bai)\s*\d+\s*[.:)]/i.test(norm);

    if (!startsLikeNumberedQuestion) {
      if (hasAnswerRangeInstruction || hasSingleChoiceInstruction || hasTrueFalseInstruction) {
        return true;
      }
      if (
        hasPartHeaderPrefix &&
        (matchExplicitTypeKeyword(norm) !== null ||
          /\b(?:trac\s+nghiem|thi\s+sinh|tra\s+loi|chon|diem)\b/i.test(norm) ||
          norm.split(/\s+/).length <= 8)
      ) {
        return true;
      }
    } else if (
      // Even if a wrapped line starts with "Câu 1. ..." or "câu 1 đến câu 6...", reject if it's purely a range/instruction line
      /^(?:cau|bai)\s*\d+\s*[.:)]?\s*(?:den|toi)\s*(?:cau\s*)?\d+/i.test(norm) ||
      /^(?:cau|bai)\s*\d+\s*[.:)]?\s*(?:moi\s+cau\s+hoi\s+thi\s+sinh|trong\s+moi\s+y\s+a)/i.test(norm)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Detects question-internal lead-in sentences for Part II (True/False), such as:
 * - "Xét tính đúng sai của các khẳng định sau:"
 * - "Xét tính đúng, sai của các mệnh đề sau:"
 * - "Các phát biểu sau đây đúng hay sai?"
 * These lines belong inside the current question stem and must NEVER be treated
 * as a top-level exam section header or subtitle.
 */
export function isQuestionLeadInPrompt(normText: string): boolean {
  if (!normText) return false;
  if (
    /^(?:xet\s+tinh|hay\s+xet|hay\s+cho\s+biet|xac\s+dinh\s+tinh|cho\s+biet\s+tinh|kiem\s+tra\s+tinh|danh\s+gia\s+tinh|cac\s+(?:khang\s+dinh|menh\s+de|phat\s+bieu|nhan\s+dinh|y\s+kien)|nhung\s+(?:khang\s+dinh|menh\s+de|phat\s+bieu)|moi\s+(?:khang\s+dinh|menh\s+de|phat\s+bieu)|trong\s+cac\s+(?:khang\s+dinh|menh\s+de|phat\s+bieu)|cho\s+cac\s+(?:khang\s+dinh|menh\s+de|phat\s+bieu))\b/i.test(
      normText
    )
  ) {
    return true;
  }
  if (
    /\b(?:tinh\s+dung\s*[,\/\-–—\s]*sai|dung\s+hay\s+sai|la\s+dung\s+hay\s+sai)\b/i.test(normText) &&
    !/^(?:phan|muc)\s*(?:iii|ii|i|3|2|1)\b/i.test(normText)
  ) {
    return true;
  }
  return false;
}

/**
 * Checks if a line is just an exam instruction sub-line directly under a section header,
 * e.g. "TRẮC NGHIỆM ĐÚNG SAI" or "Thí sinh trả lời từ câu 1 đến câu 4..." or "(2,0 điểm)".
 */
export function isSectionSubtitleLine(rawLine: string): boolean {
  if (isPassageGroupHeaderLine(rawLine)) return false;
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 600) return false;

  if (isExamHeaderOrInstructionLine(rawLine)) return true;

  const norm = removeDiacritics(cleaned);
  if (/^(?:cau|bai)\s*\d+/i.test(norm)) return false;
  if (isQuestionLeadInPrompt(norm)) return false;

  if (matchExplicitTypeKeyword(norm) !== null) return true;
  if (
    /^(?:thi\s+sinh\s+tra\s+loi|tra\s+loi\s+tu\s+cau|chon\s+(?:mot|1)\s+phuong\s+an|trong\s+moi\s+y|moi\s+cau(?:\s+hoi)?(?:\s+thi\s+sinh)?\s+chi\s+chon|ghi\s+(?:ro\s+)?ket\s+qua|dien\s+(?:ro\s+)?ket\s+qua|lam\s+tron\s+ket\s+qua|moi\s+cau\s+tra\s+loi\s+dung)\b/i.test(
      norm
    )
  ) {
    return true;
  }
  if (/^\(?[\d,.]+\s*diem\)?$/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Detects general exam header / document metadata lines (subject, curriculum, duration,
 * school/department, exam code, student info, structure summary) that must NEVER be treated
 * as question starts or absorbed into question bodies.
 */
export function isExamMetadataLine(rawLine: string): boolean {
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 260) return false;
  if (/^[\-–—=_|.*•\s]+$/.test(cleaned)) return true;

  const norm = removeDiacritics(cleaned);
  if (!norm) return false;

  // Never misclassify an actual numbered question starting with "Câu N"
  if (/^cau\s*\d+\b/i.test(norm)) return false;

  // Explicit metadata field labels: "Môn: Hóa học 12 — Chương trình GDPT 2018", "Thời gian làm bài: 45 phút", ...
  if (
    /^(?:mon(?:\s+thi|\s+hoc)?|bo\s+mon|chuong\s+trinh|sach\s+giao\s+khoa|bo\s+sach|thoi\s+gian(?:\s+lam\s+bai)?|nam\s+hoc|hoc\s+ki|hoc\s+ky|ky\s+thi|ki\s+thi|ngay\s+thi|ngay\s+kiem\s+tra|ma\s+de(?:\s+thi)?|so\s+bao\s+danh|sbd|ho\s+(?:va\s+)?ten(?:\s+thi\s+sinh|\s+hoc\s+sinh)?|lop|truong|so\s+gd|phong\s+gd|to\s+chuyen\s+mon|to\s+hoa|giao\s+vien|nguoi\s+ra\s+de|cau\s+truc(?:\s+de)?|thang\s+diem|tong\s+(?:so\s+cau|diem))\s*[:\-–—]/i.test(
      norm
    )
  ) {
    return true;
  }

  // Standalone curriculum / institutional / exam-banner lines (without colon)
  if (
    /^(?:so\s+giao\s+duc|phong\s+giao\s+duc|bo\s+giao\s+duc|truong\s+(?:thpt|thcs|th\s+&\s+thcs)|ubnd\s+|to\s+hoa\s+hoc|nam\s+hoc\s+\d{4}|chuong\s+trinh\s+gdpt\s*2018|gdpt\s*2018|ket\s+noi\s+tri\s+thuc|chan\s+troi\s+sang\s+tao|canh\s+dieu|de\s+(?:thi|kiem\s+tra|khao\s+sat|on\s+tap|cuong|luyen\s+tap|minh\s+hoa|tham\s+khao)\b|phieu\s+(?:hoc\s+tap|bai\s+tap|on\s+tap)\b|chuyen\s+de\s*\d*\b|chuong\s*(?:\d+|[ivx]+)\b|bai\s+(?:kiem\s+tra|tap\s+on\s+tap|on\s+tap|thi)\b)/i.test(
      norm
    )
  ) {
    return true;
  }

  // Line mentioning curriculum GDPT 2018 or "Hóa học 10/11/12" as short header banner (not a prose question)
  if (
    cleaned.length <= 140 &&
    !/[?]/.test(cleaned) &&
    (/\bchuong\s+trinh\s+gdpt\s*2018\b/i.test(norm) ||
      /^(?:mon\s+)?hoa\s+hoc\s*(?:10|11|12)\b/i.test(norm) ||
      /^thoi\s+gian\s+lam\s+bai\b/i.test(norm) ||
      /^de\s+gom\s+co\s+\d+\s+trang\b/i.test(norm) ||
      /^khong\s+ke\s+thoi\s+gian\s+(?:phat|giao)\s+de\b/i.test(norm))
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether a line is mostly uppercase letters (ignoring digits, symbols, and whitespace),
 * a strong indicator of a lesson/exam banner title such as "BÀI 17. ÔN TẬP CHƯƠNG 5: PIN ĐIỆN VÀ ĐIỆN PHÂN".
 */
function isMostlyUppercaseHeading(text: string): boolean {
  const letters = text.match(/\p{L}/gu);
  if (!letters || letters.length < 6) return false;
  const upperCount = letters.filter((ch) => ch === ch.toUpperCase() && ch !== ch.toLowerCase()).length;
  return upperCount / letters.length >= 0.82;
}

/**
 * Detects lesson / chapter / document title lines starting with "BÀI <N>" or "Bài <N>"
 * (e.g. "BÀI 17. ÔN TẬP CHƯƠNG 5: PIN ĐIỆN VÀ ĐIỆN PHÂN") so they are extracted as the
 * exam title instead of being misparsed as a question (e.g. Câu 1 Phần III).
 */
export function isLessonOrExamTitleLine(
  rawLine: string,
  context?: { isBeforeFirstSection?: boolean; nextLine?: string }
): boolean {
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 220) return false;

  const norm = removeDiacritics(cleaned);
  // Strictly targets "Bài <N>" / "BÀI <N>" (never blocks genuine "Câu <N>")
  const baiMatch = norm.match(/^bai\s*(\d+)\s*(?:[.:–—\-]\s*|\s+)(.+)$/i);
  if (!baiMatch) return false;

  const restNorm = (baiMatch[2] || '').trim();
  if (!restNorm) return false;

  // Real problem prompts usually contain a question mark or explicit question verb phrasing
  const hasQuestionMark = /[?]/.test(cleaned);
  const looksLikeProblemPrompt =
    hasQuestionMark ||
    /\b(?:tinh\s+(?:gia\s+tri|khoi\s+luong|the\s+tich|nong\s+do|suc\s+dien\s+dong|ph|hieu\s+suat|so\s+mol)|hay\s+(?:tinh|xac\s+dinh|viet|cho\s+biet)|cho\s+\d|hoa\s+tan\s+\d|dot\s+chay\s+\d|dun\s+nong\s+\d|dien\s+phan\s+\d|biet\s+rang)\b/i.test(
      restNorm
    );

  if (looksLikeProblemPrompt && !context?.isBeforeFirstSection) {
    return false;
  }

  // 1. Explicit lesson / curriculum heading keywords: "ÔN TẬP CHƯƠNG 5", "CHUYÊN ĐỀ", "KIỂM TRA", "GDPT 2018", ...
  if (
    /\b(?:on\s+tap|chuong\s*(?:\d+|[ivx]+)|chuyen\s+de|tong\s+ket|tong\s+hop|kiem\s+tra|luyen\s+tap|de\s+cuong|chu\s+de|khai\s+quat|hoc\s+ki|hoc\s+ky|giua\s+ki|cuoi\s+ki|gdpt|sgk|sach\s+giao\s+khoa)\b/i.test(
      restNorm
    )
  ) {
    return true;
  }

  // 2. ALL-CAPS Vietnamese title line without question punctuation (e.g. "BÀI 17. PIN ĐIỆN VÀ ĐIỆN PHÂN")
  if (!hasQuestionMark && cleaned.length <= 150 && isMostlyUppercaseHeading(cleaned)) {
    return true;
  }

  // 3. Appears in the top header zone (before any PHẦN I/II/III) and is followed by metadata, a PHẦN header, or Câu 1
  if (context?.isBeforeFirstSection && !looksLikeProblemPrompt) {
    const nextLine = context.nextLine || '';
    if (nextLine) {
      const nextClean = cleanSectionHeaderLine(nextLine);
      const nextNorm = removeDiacritics(nextClean);
      if (
        isExamMetadataLine(nextLine) ||
        detectSectionHeaderDetailed(nextLine) !== null ||
        isExamHeaderOrInstructionLine(nextLine) ||
        /^cau\s*1\b/i.test(nextNorm)
      ) {
        return true;
      }
    }
  }

  return false;
}

export interface ExamHeaderExtractionResult {
  title: string;
  subject?: string;
  curriculum?: string;
  duration?: string;
  headerLines: string[];
  bodyStartIndex: number;
  hasExplicitSectionHeaders: boolean;
  firstSectionIndex: number;
}

/**
 * Separates the exam header/metadata preamble (lesson title, subject, curriculum, duration,
 * school/exam info) from the actual question body before question parsing begins.
 */
export function extractExamHeaderMetadata(lines: string[]): ExamHeaderExtractionResult {
  let firstSectionIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const sec = detectSectionHeaderDetailed(lines[i]);
    if (sec && sec.type !== 'ambiguous') {
      firstSectionIndex = i;
      break;
    }
  }

  const headerLines: string[] = [];
  let bodyStartIndex = 0;
  const maxHeaderScan = firstSectionIndex !== -1 ? firstSectionIndex : Math.min(lines.length, 16);

  for (let i = 0; i < maxHeaderScan; i++) {
    const line = lines[i];
    const nextLine = lines[i + 1];
    const cleaned = cleanSectionHeaderLine(line);
    const norm = removeDiacritics(cleaned);

    // Dừng quét phần header ngay khi gặp dòng mở ngữ liệu câu hỏi chùm hoặc Câu 1
    if (isPassageGroupHeaderLine(line)) {
      break;
    }

    // Stop immediately if a genuine numbered "Câu <N>" question appears before any PHẦN header
    // (covers exams that omit the "PHẦN I" banner and start straight with "Câu 1.")
    const startsWithCauQuestion =
      /^cau\s*\d+\b/i.test(norm) &&
      !isExamHeaderOrInstructionLine(line) &&
      !/^cau\s*\d+\s*[.:)]?\s*(?:den|toi|[-–—~]|->)\s*(?:cau\s*)?\d+/i.test(norm);

    if (startsWithCauQuestion) {
      break;
    }

    const isHeaderLine =
      isLessonOrExamTitleLine(line, { isBeforeFirstSection: true, nextLine }) ||
      isExamMetadataLine(line) ||
      isExamHeaderOrInstructionLine(line) ||
      isSectionSubtitleLine(line);

    if (isHeaderLine) {
      headerLines.push(cleaned);
      bodyStartIndex = i + 1;
      continue;
    }

    // If an explicit PHẦN I/II/III header exists further down, any short non-question preamble
    // lines (e.g. subtitle, author name, chapter name) before it belong to the header block.
    if (firstSectionIndex !== -1 && !/^bai\s*\d+\b/i.test(norm)) {
      headerLines.push(cleaned);
      bodyStartIndex = i + 1;
      continue;
    }

    break;
  }

  // Extract metadata fields from collected header lines
  let title = '';
  let subject: string | undefined;
  let curriculum: string | undefined;
  let duration: string | undefined;

  for (const hl of headerLines) {
    const norm = removeDiacritics(hl);

    if (!subject) {
      const mSub = hl.match(/^(?:Môn(?:\s+thi|\s+học)?|Bộ\s+môn)\s*[:\-–—]\s*(.+)$/i);
      if (mSub) {
        const parts = mSub[1].split(/[—–\-|•]+/).map((p) => p.trim()).filter(Boolean);
        subject = parts[0] || mSub[1].trim();
        if (!curriculum && parts.length > 1 && /gdpt|chương\s+trình|sách|kết\s+nối|chân\s+trời|cánh\s+diều/i.test(parts.slice(1).join(' '))) {
          curriculum = parts.slice(1).join(' — ');
        }
      }
    }

    if (!curriculum && /chương\s+trình\s+gdpt|gdpt\s*2018/i.test(hl)) {
      const mCur = hl.match(/(Chương\s+trình[^|•\n]*|GDPT\s*2018[^|•\n]*)/i);
      if (mCur) curriculum = mCur[1].trim();
    }

    if (!duration && /thoi\s+gian/i.test(norm)) {
      const mDur = hl.match(/(\d+\s*phút)/i);
      if (mDur) duration = mDur[1];
    }

    // Prioritize explicit lesson/exam title over "Môn: Hóa học ..."
    if (!title) {
      if (
        /^(?:bai\s*\d+|de\s+(?:thi|kiem\s+tra|khao\s+sat|on\s+tap|minh\s+hoa|luyen\s+tap)|chuyen\s+de|phieu\s+(?:bai\s+tap|hoc\s+tap|on\s+tap)|bai\s+(?:kiem\s+tra|on\s+tap))/i.test(
          norm
        )
      ) {
        title = hl.replace(/^[#*_\s\-–—:|]+|[#*_\s\-–—:|]+$/g, '');
      }
    }
  }

  if (!title) {
    for (const hl of headerLines) {
      const norm = removeDiacritics(hl);
      if (
        !/^(?:mon|thoi\s+gian|so\s+gd|phong\s+gd|truong|nam\s+hoc|ho\s+(?:va\s+)?ten|lop|ma\s+de|sbd|chuong\s+trinh)/i.test(
          norm
        ) &&
        hl.length >= 6
      ) {
        title = hl.replace(/^[#*_\s\-–—:|]+|[#*_\s\-–—:|]+$/g, '');
        break;
      }
    }
  }

  if (!title) {
    for (let i = 0; i < Math.min(8, lines.length); i++) {
      const line = lines[i];
      if (/ĐỀ (THI|KIỂM TRA|KHẢO SÁT|ÔN TẬP)/i.test(line) || /HÓA HỌC/i.test(line)) {
        title = line.replace(/^[#*_\s\-–—:|]+|[#*_\s\-–—:|]+$/g, '');
        break;
      }
    }
  }

  return {
    title: title || 'Đề kiểm tra Hóa học',
    subject,
    curriculum,
    duration,
    headerLines,
    bodyStartIndex,
    hasExplicitSectionHeaders: firstSectionIndex !== -1,
    firstSectionIndex,
  };
}

/**
 * Detailed section header detector supporting:
 * - Bare Roman titles: PHẦN I, Phần II, PHẦN III, Phần 1/2/3
 * - Punctuated/unpunctuated titles: PHẦN I:, Phần I., phần ii đúng sai
 * - Full GDPT 2018 headers with inline instructions:
 *   "PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn. Thí sinh trả lời từ câu 1 đến câu 15..."
 *   "PHẦN III. Câu trắc nghiệm yêu cầu trả lời ngắn. Thí sinh trả lời từ câu 1 đến câu 6."
 * - Shorthand Roman headers: I. TRẮC NGHIỆM, II. ĐÚNG SAI, III. TRẢ LỜI NGẮN
 * - Semantic headers without Roman numerals: Trắc nghiệm đúng sai, Câu hỏi trả lời ngắn
 * - Ambiguous headers requiring teacher confirmation: PHẦN IV, PHẦN A, TỰ LUẬN
 * - Anti-false-positive protection against prose like "Ở phần I...", "Phần I của thí nghiệm...", "I là chất..."
 */
export function detectSectionHeaderDetailed(rawLine: string): SectionDetectionCandidate | null {
  const cleaned = cleanSectionHeaderLine(rawLine);
  if (!cleaned || cleaned.length > 600) return null;

  // Never treat pure separator / dashes / answer key lines / questions as section headers
  if (/^[\-–—=_|.\s]+$/.test(cleaned)) return null;

  const normFull = removeDiacritics(cleaned);
  const norm = stripTrailingMetadata(normFull);
  if (!norm) return null;

  // Reject lines starting with Question / Answer markers or prose prepositions
  if (/^(?:cau\s*\d+|bai\s*\d+|o\s+phan|tai\s+phan|trong\s+phan|tu\s+phan|cua\s+phan|dap\s+an\s+phan)\b/i.test(norm)) {
    return null;
  }

  // 1. Check "PHẦN / MỤC <Roman/Arabic>" pattern (ordered III -> II -> I), allowing optional leading list index like "3. PHẦN III."
  const phanMatch = norm.match(
    /^(?:(?:\d+|[a-z])\s*[.)]\s*)?(?:phan|muc)\s*(?:(iii|3)|(ii|2)|(i|1))\b([\s.:–—\-\/]*)(.*)$/i
  );
  if (phanMatch) {
    const isPart3 = !!phanMatch[1];
    const isPart2 = !!phanMatch[2];
    const sep = phanMatch[4] || '';
    const rawRest = (phanMatch[5] || '').trim();
    // Strip optional inline parenthetical metadata right after "PHẦN I", e.g. "(4,0 điểm):"
    const rest = rawRest.replace(/^\([^)]*\)\s*[.:–—\-\/]*\s*/, '').trim();

    const defaultByRoman: QuestionType = isPart3
      ? 'part3_short_answer'
      : isPart2
      ? 'part2_true_false'
      : 'part1_single_choice';

    // Bare header e.g. "PHẦN I", "PHẦN II.", "PHẦN III:", "Phần 1 (4,0 điểm)"
    if (!rest) {
      return {
        type: defaultByRoman,
        method: 'roman_header',
        confidence: 0.96,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }

    // Reject prose without explicit exam-section keywords, e.g. "Phần I của thí nghiệm thu được..."
    const explicitType = matchExplicitTypeKeyword(rest);
    const hasGenericExamHeader =
      /^(?:trac\s+nghiem|cau\s+trac\s+nghiem|cac\s+cau\s+hoi|cau\s+hoi|lua\s+chon|phan\s+(?:thi|kiem\s+tra)|bai\s+tap|ly\s+thuyet|thi\s+sinh\s+tra\s+loi|tra\s+loi\s+tu\s+cau|moi\s+cau(?:\s+hoi)?|trong\s+moi\s+y)\b/i.test(
        rest
      );
    const hasExamInstructionPhrase =
      /\b(?:thi\s+sinh\s+tra\s+loi|tra\s+loi\s+tu\s+cau|chi\s+chon\s+(?:mot|1)\s+phuong\s+an|chon\s+dung\s+hoac\s+sai|ghi\s+(?:ro\s+)?ket\s+qua|lam\s+tron\s+ket\s+qua|o\s+(?:tung|moi)\s+cau)\b/i.test(
        rest
      );
    const hasDelimiter = /[.:–—\-\/]/.test(sep) || /^\([^)]*\)\s*[.:–—\-\/]/.test(rawRest);

    // Only reject as prose when there is NO explicit exam-section keyword and NO standard exam instruction phrase
    if (!explicitType && !hasExamInstructionPhrase && looksLikeProseAfterHeader(rest)) {
      return null;
    }

    // Without punctuation separator (e.g. "phần i của..."), ONLY accept if remainder has exam-header/instruction keywords
    if (!hasDelimiter && !explicitType && !hasGenericExamHeader && !hasExamInstructionPhrase) {
      return null;
    }

    // Explicit type keyword takes priority (handles reordered exams like "PHẦN I: TRẢ LỜI NGẮN")
    if (explicitType) {
      const mismatchedOrder = explicitType !== defaultByRoman;
      return {
        type: explicitType,
        method: 'roman_header',
        confidence: mismatchedOrder ? 0.9 : 1.0,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }

    // Has exam header / instruction phrasing or delimiter + short title (e.g. "PHẦN II: CÁC CÂU HỎI", "PHẦN I. Thí sinh trả lời từ câu 1 đến câu 15...")
    if (
      hasGenericExamHeader ||
      hasExamInstructionPhrase ||
      (hasDelimiter && rest.split(/\s+/).length <= 7 && !/[.,;]$/.test(rest))
    ) {
      return {
        type: defaultByRoman,
        method: 'roman_header',
        confidence: 0.92,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }

    return null;
  }

  // 2. Check standalone Roman numeral header without "PHẦN": e.g. "I. TRẮC NGHIỆM", "II. ĐÚNG SAI", "III. TRẢ LỜI NGẮN"
  // Require strict Roman numeral boundary + delimiter AND exam-section keyword so chemistry prose like "I là chất rắn" or "II. Khi đun nóng..." is never matched.
  const romanOnlyMatch = norm.match(/^(?:(iii)|(ii)|(i))\s*[.:–—\-]\s*(.+)$/i);
  if (romanOnlyMatch) {
    const isPart3 = !!romanOnlyMatch[1];
    const isPart2 = !!romanOnlyMatch[2];
    const rest = (romanOnlyMatch[4] || '').trim();

    if (looksLikeProseAfterHeader(rest)) {
      return null;
    }

    const defaultByRoman: QuestionType = isPart3
      ? 'part3_short_answer'
      : isPart2
      ? 'part2_true_false'
      : 'part1_single_choice';

    const explicitType = matchExplicitTypeKeyword(rest);
    if (explicitType) {
      return {
        type: explicitType,
        method: 'roman_header',
        confidence: 0.98,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }

    if (/^(?:phan\s+)?(?:trac\s+nghiem|cau\s+trac\s+nghiem|dung\s*[-–\/]?\s*sai|tra\s+loi\s+ngan)\b/i.test(rest)) {
      return {
        type: defaultByRoman,
        method: 'roman_header',
        confidence: 0.94,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }

    return null;
  }

  // 3. Semantic headers without Roman numerals: e.g. "TRẮC NGHIỆM ĐÚNG SAI", "CÂU HỎI TRẢ LỜI NGẮN", "TRẮC NGHIỆM NHIỀU LỰA CHỌN"
  // Strictly reject question-internal lead-in prompts like "Xét tính đúng sai của các khẳng định sau:"
  // and require a genuine section-header prefix so mid-question sentences never flush activeBlock.
  const semanticType = matchExplicitTypeKeyword(norm);
  if (semanticType && !isQuestionLeadInPrompt(norm)) {
    const words = norm.split(/\s+/).filter(Boolean);
    const hasSemanticHeaderStart =
      /^(?:phan|muc|dang(?:\s+thuc)?|trac\s+nghiem|cau\s+hoi|cac\s+cau\s+hoi|cau\s+trac\s+nghiem|bai\s+tap|dung\s*[-–—\/]\s*sai|tra\s+loi\s+ngan|dien\s+khuyet)\b/i.test(
        norm
      );
    if (hasSemanticHeaderStart && words.length <= 12 && !looksLikeProseAfterHeader(norm)) {
      return {
        type: semanticType,
        method: 'semantic_header',
        confidence: 0.9,
        needsConfirmation: false,
        rawTitle: cleaned,
      };
    }
  }

  // 4. Generic standalone "TRẮC NGHIỆM" (without Part number or 4-choice / TF / short-answer qualifier)
  if (/^(?:phan\s+)?trac\s+nghiem(?:\s+khach\s+quan)?$/i.test(norm)) {
    return {
      type: 'part1_single_choice',
      method: 'semantic_header',
      confidence: 0.85,
      needsConfirmation: true,
      warning: 'Tiêu đề chỉ ghi "Trắc nghiệm" không nêu rõ Phần I/II/III — tạm nhận diện là Phần I (4 lựa chọn), vui lòng xác nhận.',
      rawTitle: cleaned,
    };
  }

  // 5. Unknown/ambiguous section titles (e.g. "PHẦN IV: ...", "PHẦN A.", "PHẦN TỰ LUẬN", "MỤC B")
  const ambiguousPhanMatch = norm.match(/^(?:phan|muc)\s+(?:iv|v|[a-z]|tu\s+luan|van\s+dung)\b([\s.:–—\-]*)(.*)$/i);
  if (ambiguousPhanMatch) {
    const rest = (ambiguousPhanMatch[2] || '').trim();
    if (!looksLikeProseAfterHeader(rest) && norm.split(/\s+/).length <= 12) {
      return {
        type: 'ambiguous',
        method: 'ambiguous',
        confidence: 0.4,
        needsConfirmation: true,
        warning: `Tiêu đề phần "${cleaned}" không thuộc chuẩn PHẦN I/II/III — hệ thống sẽ tự suy luận theo cấu trúc câu hỏi bên trong, vui lòng xác nhận.`,
        rawTitle: cleaned,
      };
    }
  }

  return null;
}

/**
 * Compatibility wrapper returning the resolved QuestionType (or null if not a section header / ambiguous).
 */
export function detectSectionHeader(rawLine: string): QuestionType | null {
  const res = detectSectionHeaderDetailed(rawLine);
  if (!res || res.type === 'ambiguous') return null;
  return res.type;
}
