/**
 * HQTest - Question Group Helper (Câu hỏi chùm / Ngữ liệu dùng chung)
 * Hỗ trợ đề Đánh giá năng lực (ĐGNL ĐHQG TP.HCM 120 câu) và các bài đọc hiểu/biểu đồ:
 * - Nhận diện tiêu đề khối ngữ liệu tự động & thẻ thủ công [NHOM]...[/NHOM]
 * - Tối ưu lưu trữ 1 document Firestore duy nhất (chống lặp groupContent 4-6 lần)
 * - Ước tính kích thước document trước khi lưu (cảnh báo ngưỡng 1 MiB của Firestore)
 * - Trộn đề an toàn: giữ nguyên cụm câu hỏi cùng groupId gắn chặt với ngữ liệu
 */

import type { Exam, Question } from '../types';

export const FIRESTORE_DOC_LIMIT_BYTES = 1_048_576; // 1 MiB chuẩn giới hạn Firestore
export const FIRESTORE_DOC_SAFE_BYTES = 750_000;   // Ngưỡng an toàn (~732 KiB)
export const FIRESTORE_DOC_WARN_BYTES = 950_000;   // Ngưỡng cảnh báo cao (~927 KiB)

export interface PassageHeaderMatch {
  title: string;
  rangeStart?: number;
  rangeEnd?: number;
  /** Phần nội dung ngữ liệu nằm ngay trên cùng dòng sau dấu ":" (nếu có) */
  inlineBody?: string;
  /** true nếu được đánh dấu bằng thẻ thủ công [NHOM] */
  isManualTag: boolean;
}

export interface QuestionGroupCluster {
  groupId: string;
  groupOrder: number; // 1-based thứ tự bài đọc/ngữ liệu trong đề
  groupTitle: string;
  groupContent: string;
  questionIndices: number[]; // 0-based index trong exam.questions
  questionNumbers: number[]; // 1-based số câu hiển thị (1..120)
  startIndex: number;
  endIndex: number;
  startNumber: number;
  endNumber: number;
}

export interface FirestoreDocumentSizeReport {
  estimatedBytes: number;
  estimatedKB: number;
  limitKB: number;
  percentOfLimit: number;
  status: 'safe' | 'warning' | 'over_limit';
  base64ImageCount: number;
  base64TotalKB: number;
  groupCount: number;
  groupedQuestionCount: number;
}

function stripAccentsLower(str: string): string {
  return str
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function cleanLineFormatting(rawLine: string): string {
  return rawLine
    .replace(/<[^>]+>/g, ' ')
    .replace(/\*{1,3}|_{1,3}|`+/g, '')
    .replace(/^[#>\s•▪◦]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Trích xuất phạm vi số câu (rangeStart..rangeEnd) từ dòng chỉ dẫn ngữ liệu chung.
 * Ví dụ:
 * - "Dựa vào thông tin dưới đây để trả lời các câu từ 51 đến 54:" -> { rangeStart: 51, rangeEnd: 54 }
 * - "Sử dụng dữ liệu sau cho các câu 61 - 63:" -> { rangeStart: 61, rangeEnd: 63 }
 * - "Questions 31-35:" -> { rangeStart: 31, rangeEnd: 35 }
 * - "Trả lời các câu hỏi 101, 102, 103:" -> { rangeStart: 101, rangeEnd: 103 }
 */
export function extractQuestionRangeFromHeader(rawLine: string): {
  rangeStart?: number;
  rangeEnd?: number;
} {
  const cleaned = cleanLineFormatting(rawLine);
  const norm = stripAccentsLower(cleaned);

  // Mẫu 1: "từ (câu) 51 đến/tới (câu) 54" hoặc "câu 51 - 54" / "questions 31–35"
  const rangeRegex =
    /(?:(?:tu\s+)?(?:cac\s+)?(?:cau(?:\s+hoi)?|questions?|qs?)\s*(?:so\s*)?(?:tu\s+)?(\d{1,3})\s*(?:den|toi|to|[-–—~]|->)\s*(?:cau(?:\s+hoi)?\s*)?(\d{1,3})|\b(\d{1,3})\s*(?:den|toi|[-–—~])\s*(\d{1,3})\b)/i;
  const m = norm.match(rangeRegex);
  if (m) {
    const start = parseInt(m[1] || m[3] || '', 10);
    const end = parseInt(m[2] || m[4] || '', 10);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start && end - start <= 30) {
      return { rangeStart: start, rangeEnd: end };
    }
  }

  // Mẫu 2: Liệt kê các câu liên tiếp: "các câu 51, 52, 53 và 54"
  const listMatch = norm.match(
    /(?:cac\s+)?(?:cau(?:\s+hoi)?|questions?)\s*(\d{1,3}(?:\s*,\s*\d{1,3})+(?:\s*(?:va|and)\s*\d{1,3})?)/i
  );
  if (listMatch) {
    const nums = (listMatch[1].match(/\d{1,3}/g) || [])
      .map((n) => parseInt(n, 10))
      .filter((n) => !Number.isNaN(n));
    if (nums.length >= 2) {
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      if (max - min <= 30) {
        return { rangeStart: min, rangeEnd: max };
      }
    }
  }

  return {};
}

/**
 * Kiểm tra thẻ mở nhóm thủ công: [NHOM], [NHOM 51-54], [NHOM: Dựa vào bảng số liệu sau]
 */
export function matchManualGroupOpenTag(rawLine: string): PassageHeaderMatch | null {
  const trimmed = rawLine.trim();
  const cleanTagCheck = trimmed.replace(/^\*{1,3}|<\/?(?:b|strong|i|em|u)>/gi, '').trim();
  // Nhận diện [NHOM] hoặc [NHÓM] (hỗ trợ tiêu đề/phạm vi bên trong hoặc ngay sau dấu ngoặc)
  const openRegex = /^\[\s*NH[OÓÔ]M(?:\s*[:\-–—]?\s*([^\]]*))?\s*\](.*)$/i;
  const m = cleanTagCheck.match(openRegex);
  if (!m) return null;

  const inside = (m[1] || '').trim();
  const after = (m[2] || '').replace(/\*+$/g, '').trim();
  const range = extractQuestionRangeFromHeader(`${inside} ${after}`);

  // Nếu có đóng thẻ ngay trên cùng 1 dòng: [NHOM] nội dung [/NHOM]
  const inlineBody = after.replace(/\[\s*\/\s*NH[OÓÔ]M\s*\]\s*$/i, '').trim();
  const title =
    inside && !/^\d+\s*[-–—]\s*\d+$/.test(inside)
      ? inside
      : range.rangeStart && range.rangeEnd
      ? `Ngữ liệu dùng chung cho các câu từ ${range.rangeStart} đến ${range.rangeEnd}:`
      : 'Ngữ liệu dùng chung cho chùm câu hỏi:';

  return {
    title,
    rangeStart: range.rangeStart,
    rangeEnd: range.rangeEnd,
    inlineBody: inlineBody || undefined,
    isManualTag: true,
  };
}

/**
 * Kiểm tra thẻ đóng khối ngữ liệu thủ công: [/NHOM] hoặc [/NHÓM]
 */
export function isManualGroupCloseTag(rawLine: string): boolean {
  const clean = cleanLineFormatting(rawLine);
  return /^\[\s*\/\s*NH[OÓÔ]M\s*\]$/i.test(clean);
}

/**
 * Kiểm tra thẻ kết thúc phạm vi gắn nhóm câu hỏi thủ công (tùy chọn): [HET_NHOM] hoặc [/CHUM]
 */
export function isManualGroupScopeEndTag(rawLine: string): boolean {
  const clean = cleanLineFormatting(rawLine);
  return /^\[\s*(?:H[EẾÊ]T[\s_]*NH[OÓÔ]M|\/\s*CH[UÙÚ]M|END[\s_]*GROUP)\s*\]$/i.test(clean);
}

/**
 * Regex nhận diện tự động dòng tiêu đề / chỉ dẫn mở đầu cho khối ngữ liệu dùng chung (câu hỏi chùm).
 * Phủ đầy đủ mẫu đề Đánh giá năng lực (ĐGNL) ĐHQG TP.HCM, ĐHQG Hà Nội và đề đọc hiểu:
 * - "Dựa vào thông tin dưới đây để trả lời các câu từ 51 đến 54:"
 * - "Dựa vào biểu đồ / bảng số liệu / sơ đồ / đoạn trích sau để trả lời..."
 * - "Đọc đoạn trích / đoạn văn / văn bản / bài đọc sau và trả lời các câu hỏi từ X đến Y:"
 * - "Sử dụng dữ liệu / thông tin / hình vẽ sau cho các câu từ X đến Y:"
 * - "Read the following passage and mark the letter... (Questions 31-35)"
 * - "Questions 31 - 35: Read the passage below..."
 */
export function detectPassageGroupHeader(rawLine: string): PassageHeaderMatch | null {
  if (!rawLine || typeof rawLine !== 'string') return null;

  // 1. Ưu tiên thẻ đánh dấu thủ công [NHOM]
  const manual = matchManualGroupOpenTag(rawLine);
  if (manual) return manual;

  const cleaned = cleanLineFormatting(rawLine);
  if (!cleaned || cleaned.length < 12 || cleaned.length > 420) return null;

  const norm = stripAccentsLower(cleaned);

  // Loại trừ tuyệt đối tiêu đề Phần lớn (PHẦN I/II/III) hoặc câu hỏi đơn có dấu "?"
  if (/^(?:phan|muc)\s*(?:iii|ii|i|iv|v|\d+)\b/i.test(norm)) return null;
  if (/^(?:cau|bai)\s*\d+\s*[.:)]/i.test(norm)) return null;

  // Mẫu A (Tiếng Việt - ĐGNL chuẩn ĐHQG TP.HCM):
  // "Dựa vào thông tin/dữ liệu/đoạn trích/bảng/biểu đồ/hình/ngữ liệu ... để trả lời (các) câu..."
  const duaVaoRegex =
    /^(?:thi\s+sinh\s+)?dua\s+vao\s+(?:thong\s+tin|du\s+lieu|ngu\s+lieu|doan\s+(?:trich|van|thong\s+tin)|van\s+ban|bai\s+doc|bang(?:\s+so\s+lieu|\s+thong\s+ke)?|bieu\s+do|do\s+thi|so\s+do|hinh(?:\s+ve|\s+anh)?|thi\s+nghiem|mau\s+thong\s+tin)\b.*\b(?:tra\s+loi|lam|cho)\s+(?:cac\s+)?(?:cau(?:\s+hoi)?|tu\s+cau)/i;

  // Mẫu B (Đọc hiểu Tiếng Việt):
  // "Đọc đoạn trích/đoạn văn/văn bản/bài đọc/thông tin sau và trả lời các câu hỏi..."
  const docDoanRegex =
    /^(?:hay\s+)?doc\s+(?:ki\s+|ky\s+)?(?:doan\s+(?:trich|van|tho|thong\s+tin)|van\s+ban|bai\s+(?:doc|tho|van)|ngu\s+lieu|thong\s+tin)\s+(?:sau|duoi\s+day)\b.*(?:\b(?:tra\s+loi|thuc\s+hien|chon|tu\s+cau|cac\s+cau)\b|[:.]$)/i;

  // Mẫu C (Sử dụng dữ liệu / thông tin chung):
  // "Sử dụng dữ liệu / thông tin / bảng số liệu / biểu đồ sau cho các câu từ X đến Y"
  const suDungRegex =
    /^(?:hay\s+)?su\s+dung\s+(?:cac\s+)?(?:du\s+lieu|thong\s+tin|ngu\s+lieu|bang(?:\s+so\s+lieu)?|bieu\s+do|do\s+thi|so\s+do|hinh(?:\s+ve)?|doan\s+(?:trich|van))\s+(?:sau|duoi\s+day)\b.*\b(?:cho|de\s+tra\s+loi|tra\s+loi)\s+(?:cac\s+)?(?:cau(?:\s+hoi)?|tu\s+cau)/i;

  // Mẫu D (Ngữ liệu / Thông tin chung cho các câu X - Y):
  // "Thông tin / Dữ liệu / Ngữ liệu dùng chung cho các câu từ 51 đến 54"
  const dungChungRegex =
    /^(?:thong\s+tin|du\s+lieu|ngu\s+lieu|bai\s+doc|doan\s+van|bang\s+so\s+lieu|bieu\s+do)\s+(?:dung\s+chung|chung|sau(?:\s+day)?)\s+(?:cho|de\s+tra\s+loi)\s+(?:cac\s+)?(?:cau(?:\s+hoi)?|tu\s+cau)/i;

  // Mẫu E (Tiếng Anh trong đề ĐGNL 120 câu):
  // "Read the following passage and mark the letter A, B, C, or D... (Questions 31-35)"
  // hoặc "Questions 31 - 35: Read the following passage..."
  const englishPassageRegex =
    /^(?:(?:questions?\s*\d{1,3}\s*(?:[-–—]|to)\s*\d{1,3}\s*[:.\-–—]?\s*)?read\s+the\s+(?:following\s+)?(?:passage|text|article|excerpt|table|chart|graph)\b|questions?\s*\d{1,3}\s*(?:[-–—]|to)\s*\d{1,3}\s*[:.\-–—]\s*(?:choose|mark|answer|read|use)\b)/i;

  // Mẫu F (Chỉ dẫn ngắn mở chùm câu có phạm vi rõ ràng):
  // "Các câu từ 51 đến 54 dựa vào thông tin sau:" hoặc "Trả lời các câu từ 51 đến 54 dựa vào..."
  const shortRangeIntroRegex =
    /^(?:tra\s+loi\s+)?(?:cac\s+)?cau(?:\s+hoi)?\s*(?:tu\s+)?\d{1,3}\s*(?:den|toi|[-–—])\s*(?:cau\s*)?\d{1,3}\s*[:.\-–—]?\s*(?:dua\s+vao|su\s+dung|doc\s+(?:doan|van|bai)|thong\s+tin|du\s+lieu|ngu\s+lieu)/i;

  const isMatched =
    duaVaoRegex.test(norm) ||
    docDoanRegex.test(norm) ||
    suDungRegex.test(norm) ||
    dungChungRegex.test(norm) ||
    englishPassageRegex.test(norm) ||
    shortRangeIntroRegex.test(norm);

  if (!isMatched) return null;

  const range = extractQuestionRangeFromHeader(cleaned);
  return {
    title: cleaned,
    rangeStart: range.rangeStart,
    rangeEnd: range.rangeEnd,
    isManualTag: false,
  };
}

/**
 * Helper nhanh kiểm tra một dòng có phải tiêu đề mở khối ngữ liệu câu hỏi chùm hay không.
 * Dùng trong sectionDetector.ts để KHÔNG bị nuốt nhầm thành dòng hướng dẫn chung của đề thi.
 */
export function isPassageGroupHeaderLine(rawLine: string): boolean {
  return (
    detectPassageGroupHeader(rawLine) !== null ||
    isManualGroupCloseTag(rawLine) ||
    isManualGroupScopeEndTag(rawLine)
  );
}

/**
 * Kiểm tra nhanh đề thi có chứa câu hỏi chùm (groupId) hay không.
 */
export function hasGroupedQuestions(questions?: readonly Question[] | null): boolean {
  if (!Array.isArray(questions) || questions.length === 0) return false;
  return questions.some((q) => typeof q?.groupId === 'string' && q.groupId.trim().length > 0);
}

/**
 * Nén mảng câu hỏi trước khi ghi vào 1 document Firestore duy nhất (`exams` / `publicExams`):
 * - Giữ nguyên `groupId` và `groupTitle` ở mọi câu trong nhóm.
 * - Chỉ giữ `groupContent` (đoạn văn dài, bảng `<table>`, ảnh) ở câu ĐẦU TIÊN của mỗi `groupId`
 *   để giảm ~70-80% dung lượng document (tránh chạm giới hạn 1 MiB của Firestore với đề 120 câu ĐGNL).
 * - Các đề thi cũ không có `groupId` được giữ nguyên 100%.
 */
export function compactQuestionGroupsForFirestore(questions: readonly Question[]): Question[] {
  const seenContentGroupIds = new Set<string>();
  return questions.map((q) => {
    const gid = typeof q.groupId === 'string' ? q.groupId.trim() : '';
    if (!gid) return q;

    const hasContent = typeof q.groupContent === 'string' && q.groupContent.trim().length > 0;
    if (seenContentGroupIds.has(gid)) {
      if (!hasContent) return q;
      // Bỏ bản sao lặp của groupContent ở câu thứ 2 trở đi trong cùng groupId
      const { groupContent: _omitDuplicate, ...rest } = q;
      return rest as Question;
    }

    if (hasContent) {
      seenContentGroupIds.add(gid);
    }
    return q;
  });
}

/**
 * Khôi phục đầy đủ `groupContent` và `groupTitle` cho mọi câu hỏi con có cùng `groupId`
 * sau khi đọc 1 document đề thi từ Firestore hoặc cache.
 * Hoàn toàn tương thích ngược với cả đề đã nén và đề lưu đầy đủ trên từng câu.
 */
export function hydrateQuestionGroups(questions?: readonly Question[] | null): Question[] {
  if (!Array.isArray(questions) || questions.length === 0) return [];

  const passageByGroupId = new Map<string, { title?: string; content?: string }>();

  for (const q of questions) {
    const gid = typeof q?.groupId === 'string' ? q.groupId.trim() : '';
    if (!gid) continue;
    const prev = passageByGroupId.get(gid) || {};
    if (!prev.title && typeof q.groupTitle === 'string' && q.groupTitle.trim()) {
      prev.title = q.groupTitle.trim();
    }
    if (!prev.content && typeof q.groupContent === 'string' && q.groupContent.trim()) {
      prev.content = q.groupContent;
    }
    passageByGroupId.set(gid, prev);
  }

  if (passageByGroupId.size === 0) {
    return questions as Question[];
  }

  return questions.map((q) => {
    const gid = typeof q?.groupId === 'string' ? q.groupId.trim() : '';
    if (!gid) return q;
    const shared = passageByGroupId.get(gid);
    if (!shared) return q;

    const needsTitle = !q.groupTitle && !!shared.title;
    const needsContent = !q.groupContent && !!shared.content;
    if (!needsTitle && !needsContent) return q;

    return {
      ...q,
      ...(needsTitle ? { groupTitle: shared.title } : {}),
      ...(needsContent ? { groupContent: shared.content } : {}),
    };
  });
}

/**
 * Trích xuất danh sách các cụm câu hỏi chùm liên tiếp (dùng cho Split View và Question Palette).
 */
export function extractQuestionGroupClusters(
  questions: readonly Question[]
): {
  clusters: QuestionGroupCluster[];
  clusterByQuestionIndex: Map<number, QuestionGroupCluster>;
  clusterByGroupId: Map<string, QuestionGroupCluster>;
} {
  const hydrated = hydrateQuestionGroups(questions);
  const clusters: QuestionGroupCluster[] = [];
  const clusterByQuestionIndex = new Map<number, QuestionGroupCluster>();
  const clusterByGroupId = new Map<string, QuestionGroupCluster>();

  for (let i = 0; i < hydrated.length; i++) {
    const q = hydrated[i];
    const gid = typeof q?.groupId === 'string' ? q.groupId.trim() : '';
    if (!gid) continue;

    let cluster = clusterByGroupId.get(gid);
    if (!cluster) {
      cluster = {
        groupId: gid,
        groupOrder: clusters.length + 1,
        groupTitle:
          (typeof q.groupTitle === 'string' && q.groupTitle.trim()) ||
          `Ngữ liệu bài đọc ${clusters.length + 1}`,
        groupContent: typeof q.groupContent === 'string' ? q.groupContent : '',
        questionIndices: [],
        questionNumbers: [],
        startIndex: i,
        endIndex: i,
        startNumber: i + 1,
        endNumber: i + 1,
      };
      clusters.push(cluster);
      clusterByGroupId.set(gid, cluster);
    }

    if (!cluster.groupContent && typeof q.groupContent === 'string' && q.groupContent.trim()) {
      cluster.groupContent = q.groupContent;
    }

    cluster.questionIndices.push(i);
    cluster.questionNumbers.push(i + 1);
    cluster.startIndex = cluster.questionIndices[0];
    cluster.endIndex = cluster.questionIndices[cluster.questionIndices.length - 1];
    cluster.startNumber = cluster.questionNumbers[0];
    cluster.endNumber = cluster.questionNumbers[cluster.questionNumbers.length - 1];
    clusterByQuestionIndex.set(i, cluster);
  }

  return { clusters, clusterByQuestionIndex, clusterByGroupId };
}

/**
 * Ước tính kích thước JSON UTF-8 (bytes) của document đề thi trước khi ghi vào Firestore.
 * Tự động áp dụng nén `compactQuestionGroupsForFirestore` và bỏ `rawSourceText` giống hệt lúc lưu thật.
 */
export function estimateExamFirestoreSize(
  examOrQuestions: Partial<Exam> | readonly Question[]
): FirestoreDocumentSizeReport {
  const questions = Array.isArray(examOrQuestions)
    ? examOrQuestions
    : Array.isArray((examOrQuestions as Partial<Exam>)?.questions)
    ? (examOrQuestions as Partial<Exam>).questions!
    : [];

  const compacted = compactQuestionGroupsForFirestore(questions).map((q) => {
    const { rawSourceText: _dropRaw, ...rest } = q;
    return rest;
  });

  // Ước tính JSON payload + ~4 KiB overhead cho các trường metadata của Exam document
  const serialized = JSON.stringify(compacted);
  let byteLength = serialized.length;
  try {
    if (typeof TextEncoder !== 'undefined') {
      byteLength = new TextEncoder().encode(serialized).length;
    }
  } catch {
    byteLength = serialized.length * 1.15;
  }
  const estimatedBytes = Math.round(byteLength + 4096);
  const estimatedKB = Math.round((estimatedBytes / 1024) * 10) / 10;
  const limitKB = Math.round(FIRESTORE_DOC_LIMIT_BYTES / 1024);
  const percentOfLimit = Math.min(999, Math.round((estimatedBytes / FIRESTORE_DOC_LIMIT_BYTES) * 100));

  // Đếm tổng số ảnh base64 nhúng và dung lượng của chúng
  const base64Matches = serialized.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\\]+/g) || [];
  const base64TotalChars = base64Matches.reduce((sum, s) => sum + s.length, 0);
  const base64TotalKB = Math.round((base64TotalChars / 1024) * 10) / 10;

  const uniqueGroupIds = new Set<string>();
  let groupedQuestionCount = 0;
  for (const q of questions) {
    if (q?.groupId && q.groupId.trim()) {
      uniqueGroupIds.add(q.groupId.trim());
      groupedQuestionCount += 1;
    }
  }

  const status: FirestoreDocumentSizeReport['status'] =
    estimatedBytes > FIRESTORE_DOC_WARN_BYTES
      ? 'over_limit'
      : estimatedBytes > FIRESTORE_DOC_SAFE_BYTES
      ? 'warning'
      : 'safe';

  return {
    estimatedBytes,
    estimatedKB,
    limitKB,
    percentOfLimit,
    status,
    base64ImageCount: base64Matches.length,
    base64TotalKB,
    groupCount: uniqueGroupIds.size,
    groupedQuestionCount,
  };
}

/**
 * Trộn danh sách câu hỏi nhưng TUYỆT ĐỐI giữ nguyên khối câu hỏi chùm (cùng `groupId`):
 * - Các câu hỏi liên tiếp có cùng `groupId` được gom thành 1 cụm nguyên khối và giữ nguyên thứ tự nội bộ.
 * - Các câu hỏi đơn và các cụm nguyên khối có thể được tráo vị trí với nhau mà không tách rời câu hỏi khỏi ngữ liệu.
 */
export function shuffleItemsPreservingGroups<T>(
  items: readonly T[],
  getGroupId: (item: T) => string | undefined,
  rng: () => number = Math.random
): T[] {
  if (items.length <= 1) return [...items];

  // 1. Gom các phần tử liên tiếp có cùng groupId thành block nguyên khối
  const blocks: T[][] = [];
  let i = 0;
  while (i < items.length) {
    const gid = (getGroupId(items[i]) || '').trim();
    if (!gid) {
      blocks.push([items[i]]);
      i += 1;
      continue;
    }
    const cluster: T[] = [items[i]];
    let j = i + 1;
    while (j < items.length && (getGroupId(items[j]) || '').trim() === gid) {
      cluster.push(items[j]);
      j += 1;
    }
    blocks.push(cluster);
    i = j;
  }

  // 2. Fisher-Yates shuffle trên cấp độ block (không bao giờ tách rời các câu trong cùng 1 nhóm)
  const shuffledBlocks = [...blocks];
  for (let k = shuffledBlocks.length - 1; k > 0; k--) {
    const swapIdx = Math.floor(rng() * (k + 1));
    [shuffledBlocks[k], shuffledBlocks[swapIdx]] = [shuffledBlocks[swapIdx], shuffledBlocks[k]];
  }

  return shuffledBlocks.flat();
}
