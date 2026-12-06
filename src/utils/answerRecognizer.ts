import { Question, QuestionType, AnswerRecognitionItem, RecognitionStatus, RecognitionSource, AnswerTableCandidate } from '../types';
import { extractTablesFromText, isolateAnswerBlock } from './answerExtractionEngine/documentTableReader';
import {
  extractAnswersAlgorithmically,
  Part1TableDiagnostics,
  Part3TableDiagnostics,
} from './answerExtractionEngine/algorithmicExtractor';
import type { RawDocumentTable } from './answerExtractionEngine/types';
import {
  detectSectionHeader,
  isExamHeaderOrInstructionLine,
} from './sectionDetector';
import {
  DetailedSolutionEntry,
  findDetailedSolutionsStartIndex,
  isNoteLine,
  parseDetailedSolutionsBlock,
} from './detailedSolutionParser';

export interface SectionAnswersMatrix {
  part1: Map<
    number,
    {
      answer: string;
      source: RecognitionSource;
      notes?: string;
      validationStatus?: RecognitionStatus;
      validationIssues?: string[];
    }
  >;
  part2: Map<number, { statements: Record<string, boolean>; source: RecognitionSource; notes?: string }>;
  part3: Map<
    number,
    {
      answer: string;
      acceptedAnswers: string[];
      source: RecognitionSource;
      notes?: string;
      validationStatus?: RecognitionStatus;
      validationIssues?: string[];
    }
  >;
  explanations: Map<string, string>; // "part1_single_choice_1" or "part3_short_answer_2" -> explanation text
  detailedSolutions: DetailedSolutionEntry[];
  candidates: AnswerTableCandidate[];
  hasAmbiguousCandidates: boolean;
  extractedTables: { id: string; sourceType: string; surroundingHeader?: string; rows: string[][] }[];
  part1Diagnostics?: Part1TableDiagnostics;
  part3Diagnostics?: Part3TableDiagnostics;
}

/**
 * Normalizes text lines by removing markdown table pipes, bold markers, extra spaces, and trailing symbols
 */
function cleanTableLine(line: string): string {
  return line
    .replace(/^\||\|$/g, '') // remove leading/trailing table pipes
    .replace(/\|/g, ' ')     // replace internal table pipes with space
    .replace(/\*\*|__/g, '')  // strip markdown bold markers
    .replace(/[\t\r]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Recognizes and parses answer keys across all document formats:
 * 1. Standard tables (horizontal & vertical)
 * 2. Transposed True/False matrix (rows: a, b, c, d; columns: questions 1, 2, 3, 4)
 * 3. Row-wise True/False table (rows: questions; columns: a, b, c, d)
 * 4. Short answer tables (integers, decimals with comma/dot, negatives)
 * 5. Detailed solution conclusion extractions ("= 58,4", "≈ 7,1", "Đáp số: 9,5")
 * 6. Inline question cues (*, [Đúng], Đáp án:)
 */
export function extractComprehensiveAnswerKeys(
  rawText: string,
  selectedCandidateId?: string,
  preExtractedTables?: { id: string; sourceType: string; surroundingHeader?: string; rows: string[][] }[]
): SectionAnswersMatrix {
  const matrix: SectionAnswersMatrix = {
    part1: new Map(),
    part2: new Map(),
    part3: new Map(),
    explanations: new Map(),
    detailedSolutions: [],
    candidates: [],
    hasAmbiguousCandidates: false,
    extractedTables: [],
  };

  // PASS 0: Fast High-Fidelity 2D Table & Matrix Extraction via Answer Extraction Engine
  try {
    const normalizedPreTables: RawDocumentTable[] = (preExtractedTables || []).map(t => ({
      id: t.id,
      sourceType:
        t.sourceType === 'docx_html' ||
        t.sourceType === 'markdown' ||
        t.sourceType === 'pdf_coords' ||
        t.sourceType === 'text_grid'
          ? t.sourceType
          : 'docx_html',
      surroundingHeader: t.surroundingHeader,
      rows: t.rows,
    }));

    const hasNativeDocxTables = normalizedPreTables.some(t => t.sourceType === 'docx_html');
    const textTables = extractTablesFromText(rawText).filter(
      t => !(hasNativeDocxTables && t.sourceType === 'markdown')
    );
    const tables: RawDocumentTable[] = [...normalizedPreTables, ...textTables];

    matrix.extractedTables = tables.map(t => ({
      id: t.id,
      sourceType: t.sourceType,
      surroundingHeader: t.surroundingHeader,
      rows: t.rows,
    }));

    const { answerSectionText, isExplicitAnswerBlock } = isolateAnswerBlock(rawText);
    const algoScanText = isExplicitAnswerBlock ? answerSectionText : rawText;
    const {
      part1Items,
      part2Items,
      part3Items,
      detailedSolutions,
      candidates,
      hasAmbiguousCandidates,
      part1Diagnostics,
      part3Diagnostics,
    } = extractAnswersAlgorithmically(tables, algoScanText, selectedCandidateId);

    matrix.candidates = candidates;
    matrix.hasAmbiguousCandidates = hasAmbiguousCandidates;
    matrix.part1Diagnostics = part1Diagnostics;
    matrix.part3Diagnostics = part3Diagnostics;

    for (const item of part1Items) {
      matrix.part1.set(item.questionNumber, {
        answer: item.correctAnswer,
        source: item.source || 'answer_table',
        notes: item.notes || item.sourceSnippet,
        validationStatus: item.validationStatus,
        validationIssues: item.validationIssues,
      });
    }

    for (const item of part2Items) {
      if (!matrix.part2.has(item.questionNumber)) {
        matrix.part2.set(item.questionNumber, {
          statements: {},
          source: item.source || 'answer_table',
          notes: item.notes,
        });
      }
      if (item.subQuestion) {
        matrix.part2.get(item.questionNumber)!.statements[item.subQuestion] = (item.correctAnswer === 'Đ');
      }
    }

    for (const item of part3Items) {
      matrix.part3.set(item.questionNumber, {
        answer: item.correctAnswer,
        acceptedAnswers: item.acceptedAnswers || [item.correctAnswer, item.correctAnswer.replace(',', '.'), item.correctAnswer.replace('.', ',')],
        source: item.source || 'answer_table',
        notes: item.notes || item.sourceSnippet,
        validationStatus: item.validationStatus,
        validationIssues: item.validationIssues,
      });
    }

    for (const [key, sol] of detailedSolutions.entries()) {
      matrix.explanations.set(key, sol);
    }
  } catch (err) {
    console.warn('AnswerExtractionEngine pass encountered warning, falling back to line parser:', err);
  }

  const rawLines = rawText
    .split(/\r?\n/)
    .map(l => cleanTableLine(l))
    .filter(l => Boolean(l) && !/^[\-:|\s]+$/.test(l));

  // Locate Answer Key section and Detailed Solutions boundary (both explicit header and implicit post-exam Mẫu 2)
  let answerKeyStartIndex = -1;
  const solBoundary = findDetailedSolutionsStartIndex(rawLines, 'auto');
  const detailedSolutionsStartIndex = solBoundary.startLineIndex;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    // Standalone header: "ĐÁP ÁN", "ĐÁP ÁN:", "BẢNG ĐÁP ÁN", "HƯỚNG DẪN CHẤM", "ĐÁP ÁN VÀ HƯỚNG DẪN GIẢI"
    const isStandaloneAnswerHeader =
      /^(?:[\-–—*_\s]*)(?:BẢNG\s+)?ĐÁP\s*ÁN(?:\s*(?:VÀ|&)\s*(?:HƯỚNG\s*DẪN\s*GIẢI|LỜI\s*GIẢI|THANG\s*ĐIỂM).*)?(?:\s*[:\-–—])?\s*$/i.test(line) ||
      /^(?:BẢNG\s+ĐÁP\s*ÁN|HƯỚNG\s*DẪN\s*CHẤM)\b/i.test(line);

    if (isStandaloneAnswerHeader && answerKeyStartIndex === -1 && i > 3) {
      answerKeyStartIndex = i;
      break;
    }
  }

  // If no standalone "ĐÁP ÁN" header was found, check if a repeated section header or table header appears in the second half of the document
  if (answerKeyStartIndex === -1) {
    const searchLimit = detailedSolutionsStartIndex !== -1 ? detailedSolutionsStartIndex : rawLines.length;
    for (let i = 10; i < searchLimit; i++) {
      const line = rawLines[i];
      if (detectSectionHeader(line) && i > rawLines.length * 0.3) {
        answerKeyStartIndex = i;
        break;
      }
      if (/^Câu(?:\s*:)?\s+[\d\s]+$/i.test(line) && i + 1 < searchLimit && /^(?:Đáp\s*án(?:\s*:)?|[a-d]\))/i.test(rawLines[i + 1])) {
        answerKeyStartIndex = (i > 0 && /PHẦN|MỤC/i.test(rawLines[i - 1])) ? i - 1 : i;
        break;
      }
    }
  }

  // PASS 1: Extract from Answer Key Section (if present), strictly stopping before "HƯỚNG DẪN GIẢI CHI TIẾT"
  if (answerKeyStartIndex !== -1) {
    const endIdx =
      detailedSolutionsStartIndex !== -1 && detailedSolutionsStartIndex > answerKeyStartIndex
        ? detailedSolutionsStartIndex
        : rawLines.length;
    const answerSectionLines = rawLines.slice(answerKeyStartIndex, endIdx);
    parseAnswerKeySectionLines(answerSectionLines, matrix);
  } else {
    const endIdx = detailedSolutionsStartIndex !== -1 ? detailedSolutionsStartIndex : rawLines.length;
    parseAnswerKeySectionLines(rawLines.slice(0, endIdx), matrix);
  }

  // PASS 2: Extract from Detailed Solutions Section ("HƯỚNG DẪN GIẢI CHI TIẾT")
  const parsedSolutions = parseDetailedSolutionsBlock(rawText);
  if (parsedSolutions.foundHeader && parsedSolutions.entries.length > 0) {
    matrix.detailedSolutions = parsedSolutions.entries;
    populateMatrixFromDetailedSolutions(parsedSolutions.entries, matrix);
  }

  return matrix;
}

/**
 * Parses lines in the Answer Key block
 */
function parseAnswerKeySectionLines(lines: string[], matrix: SectionAnswersMatrix) {
  let currentSection: 'part1' | 'part2' | 'part3' | null = null;
  let inNoteBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Detect section transitions flexibly (III / II / I or semantic titles)
    const detectedSec = detectSectionHeader(line);
    if (detectedSec === 'part3_short_answer') {
      currentSection = 'part3';
      inNoteBlock = false;
      continue;
    }
    if (detectedSec === 'part2_true_false') {
      currentSection = 'part2';
      inNoteBlock = false;
      continue;
    }
    if (detectedSec === 'part1_single_choice') {
      currentSection = 'part1';
      inNoteBlock = false;
      continue;
    }

    // Skip "Ghi chú:" / "Lưu ý:" lines and their immediate bullet lines so notes never corrupt answer tables
    if (isNoteLine(line)) {
      inNoteBlock = true;
      continue;
    }
    if (inNoteBlock) {
      const looksLikeTableHeader = /^Câu(?:\s*:)?\s+[\d\s]+$/i.test(line);
      if (looksLikeTableHeader) {
        inNoteBlock = false;
      } else if (/^[\-*•◦▪+]/.test(line) || /\b(?:điểm|làm\s+tròn|mỗi\s+câu|mỗi\s+ý|thang\s+điểm)\b/i.test(line)) {
        continue;
      } else {
        inNoteBlock = false;
      }
    }

    // Skip separator lines like |---|---| and general exam instruction lines
    if (/^[\-:|\s]+$/.test(line) || isExamHeaderOrInstructionLine(line)) continue;

    // --- PART I PARSING ---
    if (currentSection === 'part1' || !currentSection) {
      // 1. Table format Part I:
      // Row 1: "Câu 1 2 3 4 5 6 7 8"
      // Row 2: "Đáp án B A C C C B C B"
      const p1HeaderMatch = line.match(/^Câu(?:\s*:)?\s+([\d\s]+)$/i);
      if (p1HeaderMatch && i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        const numbers = p1HeaderMatch[1].trim().split(/\s+/).map(n => parseInt(n, 10)).filter(n => !isNaN(n));
        const lettersMatch = nextLine.match(/^(?:Đáp\s*án(?:\s*:)?\s+)?([A-D\s]+)$/i);

        if (lettersMatch) {
          const letters = lettersMatch[1].trim().split(/\s+/).map(l => l.toUpperCase()).filter(l => /^[A-D]$/.test(l));
          if (numbers.length > 0 && letters.length === numbers.length) {
            numbers.forEach((num, idx) => {
              if (!matrix.part1.has(num)) {
                matrix.part1.set(num, { answer: letters[idx], source: 'answer_table' });
              }
            });
            i++; // skip next line
            continue;
          }
        }
      }

      // 2. Inline Part I: "1.B", "1: B", "1 - B", "Câu 1: B" (strictly uppercase A-D so Part II "1 a Đ" never leaks into Part I)
      const inlineMatches = [...line.matchAll(/(?:(?:Câu|CÂU)\s+)?(\d+)[\s.:\-–—)]+([A-D])(?=$|[\s,;.)\]\|])/g)];
      if (inlineMatches.length > 0 && !/^(?:Câu\s+)?\d+\s+[a-d]\s+(?:Đúng|Sai|True|False|[ĐSTF])\b/i.test(line)) {
        inlineMatches.forEach(m => {
          const qNum = parseInt(m[1], 10);
          const opt = m[2].toUpperCase();
          if (!matrix.part1.has(qNum)) {
            matrix.part1.set(qNum, { answer: opt, source: 'answer_table' });
          }
        });
      }
    }

    // --- PART II PARSING ---
    if (currentSection === 'part2' || !currentSection) {
      // 1. TRANSPOSED MATRIX TABLE (supports Đ/S, T/F, Đúng/Sai, True/False):
      // Header: "Câu 1 2 3 4" (columns are question numbers)
      // Followed by: "a) S Đ Đ Đ", "b) Đ Đ Đ Đ", "c) Đ S Đ Đ", "d) S Đ S S"
      const transHeaderMatch = line.match(/^Câu(?:\s*:)?\s+([\d\s]+)$/i);
      if (transHeaderMatch && i + 4 < lines.length) {
        const colNumbers = transHeaderMatch[1].trim().split(/\s+/).map(n => parseInt(n, 10)).filter(n => !isNaN(n));

        const rowA = lines[i + 1];
        const rowB = lines[i + 2];
        const rowC = lines[i + 3];
        const rowD = lines[i + 4];

        const tfTokenRe = /^(?:Đúng|Sai|True|False|[ĐSTF])$/i;
        const tfIsTrue = (t?: string) => !!t && /^(?:Đ|ĐÚNG|TRUE|T)$/i.test(t.trim());

        const matchA = rowA?.match(/^a[\).:\s]+(.+)$/i);
        const matchB = rowB?.match(/^b[\).:\s]+(.+)$/i);
        const matchC = rowC?.match(/^c[\).:\s]+(.+)$/i);
        const matchD = rowD?.match(/^d[\).:\s]+(.+)$/i);

        if (colNumbers.length > 0 && matchA && matchB && matchC && matchD) {
          const tokensA = matchA[1].trim().split(/\s+/).filter(t => tfTokenRe.test(t));
          const tokensB = matchB[1].trim().split(/\s+/).filter(t => tfTokenRe.test(t));
          const tokensC = matchC[1].trim().split(/\s+/).filter(t => tfTokenRe.test(t));
          const tokensD = matchD[1].trim().split(/\s+/).filter(t => tfTokenRe.test(t));

          if (tokensA.length === colNumbers.length && tokensB.length === colNumbers.length) {
            colNumbers.forEach((colNum, colIdx) => {
              if (!matrix.part2.has(colNum)) {
                matrix.part2.set(colNum, {
                  statements: {
                    a: tfIsTrue(tokensA[colIdx]),
                    b: tfIsTrue(tokensB[colIdx]),
                    c: tfIsTrue(tokensC[colIdx]),
                    d: tfIsTrue(tokensD[colIdx]),
                  },
                  source: 'answer_table',
                  notes: 'Bảng ma trận chuyển vị (cột là số câu)',
                });
              }
            });
            i += 4;
            continue;
          }
        }
      }

      // 2. STANDARD ROW-WISE TABLE (supports Đ/S, T/F, Đúng/Sai, True/False):
      // "1 S Đ Đ S" or "1: T F F T" or "Câu 1: Đúng Sai Đúng Sai"
      const rowWiseMatch = line.match(/^(?:Câu\s+)?(\d+)[\s.:\-–—]+((?:(?:Đúng|Sai|True|False|[ĐSTF])\s*){4,})$/i);
      if (rowWiseMatch) {
        const qNum = parseInt(rowWiseMatch[1], 10);
        const tokens = rowWiseMatch[2].trim().split(/\s+/).filter(t => /^(?:Đúng|Sai|True|False|[ĐSTF])$/i.test(t));
        const tfIsTrue = (t: string) => /^(?:Đ|ĐÚNG|TRUE|T)$/i.test(t.trim());
        if (tokens.length >= 4 && !matrix.part2.has(qNum)) {
          matrix.part2.set(qNum, {
            statements: {
              a: tfIsTrue(tokens[0]),
              b: tfIsTrue(tokens[1]),
              c: tfIsTrue(tokens[2]),
              d: tfIsTrue(tokens[3]),
            },
            source: 'answer_table',
            notes: 'Bảng theo dòng',
          });
          continue;
        }
      }

      // 3. MULTILINE & MERGED-CELL True/False:
      // Supports both:
      //   "Câu 1:" + "a) Đúng" / "b) Sai" / "c) Đúng" / "d) Sai"
      //   AND flattened merged-cell rows: "1 a Đ" + "b S" + "c S" + "d Đ"
      const mergedFirstRowMatch = line.match(/^(?:Câu\s+)?(\d+)[\s.:\-–—]+\(?([a-d])[\)\].:\-–—\s]+(Đúng|Sai|True|False|Đ|S|T|F)(?=$|[\s,;.)\]\|])/i);
      if (mergedFirstRowMatch) {
        const qNum = parseInt(mergedFirstRowMatch[1], 10);
        const tfMap: Record<string, boolean> = {
          [mergedFirstRowMatch[2].toLowerCase()]: /^(?:Đ|ĐÚNG|TRUE|T)$/i.test(mergedFirstRowMatch[3].trim()),
        };
        let step = 0;
        for (let nextR = i + 1; nextR < Math.min(lines.length, i + 6); nextR++) {
          const nextL = lines[nextR];
          const subMatch = nextL.match(/^(?:\(?([a-d])[\)\].:\-–—\s]+|\b([a-d])\s+)(Đúng|Sai|True|False|Đ|S|T|F)(?=$|[\s,;.)\]\|])/i);
          if (subMatch) {
            const sub = (subMatch[1] || subMatch[2]).toLowerCase();
            tfMap[sub] = /^(?:Đ|ĐÚNG|TRUE|T)$/i.test(subMatch[3].trim());
            step++;
          } else {
            break;
          }
        }
        if (Object.keys(tfMap).length >= 2 && !matrix.part2.has(qNum)) {
          matrix.part2.set(qNum, {
            statements: tfMap,
            source: 'answer_table',
            notes: 'Bảng gộp ô (merged cell)',
          });
          i += step;
          continue;
        }
      }

      const multiQMatch = line.match(/^(?:Câu\s+)?(\d+)[\s.:\-–—]*$/i);
      if (multiQMatch && i + 1 < lines.length) {
        const qNum = parseInt(multiQMatch[1], 10);
        const tfMap: Record<string, boolean> = {};
        let step = 0;

        for (let nextR = i + 1; nextR < Math.min(lines.length, i + 6); nextR++) {
          const nextL = lines[nextR];
          const subMatch = nextL.match(/^(?:\(?([a-d])[\)\].:\-–—\s]+|\b([a-d])\s+)(Đúng|Sai|True|False|Đ|S|T|F)(?=$|[\s,;.)\]\|])/i);
          if (subMatch) {
            const sub = (subMatch[1] || subMatch[2]).toLowerCase();
            const val = /^(?:Đ|ĐÚNG|TRUE|T|D)$/i.test(subMatch[3].trim());
            tfMap[sub] = val;
            step++;
          } else {
            break;
          }
        }

        if (Object.keys(tfMap).length >= 2 && !matrix.part2.has(qNum)) {
          matrix.part2.set(qNum, {
            statements: tfMap,
            source: 'answer_table',
            notes: 'Danh sách nhiều dòng',
          });
          i += step;
          continue;
        }
      }

      // 4. INLINE True/False (supports Đ/S, T/F, Đúng/Sai, True/False):
      // "Câu 1: a-S, b-Đ, c-Đ, d-S" or "Câu 1: a) T; b) F; c) T; d) F"
      const inlineQNumMatch = line.match(/^(?:Câu\s+)?(\d+)[\s.:\-–—]+/i);
      if (inlineQNumMatch) {
        const qNum = parseInt(inlineQNumMatch[1], 10);
        const pairs = [...line.matchAll(/(?:\(?([a-d])[\)\].:\-–—\s]+|\b([a-d])\s+)(Đúng|Sai|True|False|Đ|S|T|F)(?=$|[\s,;.)\]\|])/gi)];
        if (pairs.length >= 2 && !matrix.part2.has(qNum)) {
          const tfMap: Record<string, boolean> = {};
          pairs.forEach(p => {
            const sub = (p[1] || p[2]).toLowerCase();
            const val = /^(?:Đ|ĐÚNG|TRUE|T|D)$/i.test(p[3].trim());
            tfMap[sub] = val;
          });
          matrix.part2.set(qNum, {
            statements: tfMap,
            source: 'answer_table',
            notes: 'Dạng danh sách a,b,c,d cùng dòng',
          });
        }
      }
    }

    // --- PART III PARSING ---
    if (currentSection === 'part3' || !currentSection) {
      // 1. Table format Part III:
      // Row 1: "Câu 1 2 3 4 5 6"
      // Row 2: "Đáp án 4 104 58,4 7,1 9,5 4132"
      const p3HeaderMatch = line.match(/^Câu(?:\s*:)?\s+([\d\s]+)$/i);
      if (p3HeaderMatch && i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        const numbers = p3HeaderMatch[1].trim().split(/\s+/).map(n => parseInt(n, 10)).filter(n => !isNaN(n));
        
        if (nextLine.startsWith('Đáp án') || /^[\d,.\-+\s]+$/.test(nextLine)) {
          const rawAns = nextLine.replace(/^Đáp\s*án(?:\s*:)?\s*/i, '').trim();
          const ansTokens = rawAns.split(/\s+/).filter(Boolean);

          if (numbers.length > 0 && ansTokens.length === numbers.length) {
            numbers.forEach((num, idx) => {
              const val = ansTokens[idx].trim();
              if (!matrix.part3.has(num)) {
                matrix.part3.set(num, {
                  answer: val,
                  acceptedAnswers: [val, val.replace(',', '.'), val.replace('.', ',')],
                  source: 'answer_table',
                });
              }
            });
            i++; // skip next line
            continue;
          }
        }
      }

      // 2. Inline Part III in Answer Section:
      // "Câu 1: 4" or "1: 104" or "Câu 3: 58,4" or "Câu 4 = 7,1" or "Câu 2: -46"
      const p3InlineMatches = [
        ...line.matchAll(
          /(?:^|\s|[,;|])(?:Câu\s*)?(\d+)[ \t]*(?:[:.=–—]|-(?!\d))[ \t]*([-+]?\d+(?:[,.]\d+)?(?:\/\d+)?(?:[ \t]+(?!(?:Câu|PHẦN)\b)[a-zA-Z/%°]+|[%°])?)/gi
        ),
      ];
      if (p3InlineMatches.length > 0) {
        for (const m of p3InlineMatches) {
          const qNum = parseInt(m[1], 10);
          const val = m[2].trim();
          if (!matrix.part3.has(qNum)) {
            matrix.part3.set(qNum, {
              answer: val,
              acceptedAnswers: [val, val.replace(',', '.'), val.replace('.', ',')],
              source: 'answer_table',
            });
          }
        }
      }
    }
  }
}

/**
 * Populates matrix.explanations (and Part III fallback answers if missing from tables above)
 * from the structured DetailedSolutionEntry[] extracted from "HƯỚNG DẪN GIẢI CHI TIẾT".
 */
function populateMatrixFromDetailedSolutions(
  entries: DetailedSolutionEntry[],
  matrix: SectionAnswersMatrix
) {
  const part3SeqCounter = { count: 0 };
  const hasAnySectionHint = entries.some(
    (e) => e.explicitSection !== null || e.tagSection !== null
  );

  for (const entry of entries) {
    const resolvedType = entry.explicitSection || entry.tagSection;

    if (resolvedType) {
      const localNum =
        entry.explicitSection !== null
          ? entry.number
          : entry.tagLocalNumber !== null && entry.tagLocalNumber >= 1
          ? entry.tagLocalNumber
          : resolvedType === 'part3_short_answer'
          ? ++part3SeqCounter.count
          : entry.number;

      const expKey = `${resolvedType}_${localNum}`;
      matrix.explanations.set(expKey, entry.explanation);

      // Only fill missing Part III answers from confirmed Part III solutions (never overwrite table answers)
      if (resolvedType === 'part3_short_answer' && !matrix.part3.has(localNum)) {
        const concludingValue = extractFinalValueFromSolution(entry.explanation);
        if (concludingValue) {
          matrix.part3.set(localNum, {
            answer: concludingValue,
            acceptedAnswers: [
              concludingValue,
              concludingValue.replace(',', '.'),
              concludingValue.replace('.', ','),
            ],
            source: 'detailed_solution',
            notes: 'Trích xuất từ kết luận lời giải',
          });
        }
      }
    } else if (!hasAnySectionHint) {
      // Legacy fallback: unsectioned short-answer-only solution block ("Câu 1..7" without PHẦN III)
      const expKey = `part3_short_answer_${entry.number}`;
      matrix.explanations.set(expKey, entry.explanation);

      if (!matrix.part3.has(entry.number) && entry.number <= Math.max(matrix.part3.size, 10)) {
        const concludingValue = extractFinalValueFromSolution(entry.explanation);
        if (concludingValue && matrix.part1.size > entries.length) {
          matrix.part3.set(entry.number, {
            answer: concludingValue,
            acceptedAnswers: [
              concludingValue,
              concludingValue.replace(',', '.'),
              concludingValue.replace('.', ','),
            ],
            source: 'detailed_solution',
            notes: 'Trích xuất từ kết luận lời giải',
          });
        }
      }
    }
  }
}

/**
 * Extracts final answer from chemistry solution text (e.g. "= 6", "≈ 0,4", "V = 0,3", "≈ 58,4")
 */
function extractFinalValueFromSolution(text: string): string | null {
  // Look for pattern at the end of the explanation or formulas:
  // e.g. "≈ 0,4 (hàng phần mười)" or "= 188,0 mg KOH/g" or "= 6"
  const patterns = [
    /[=≈~]\s*([0-9]+[.,][0-9]+|[0-9]+)\s*(?:[a-zA-Z/%°]+)?(?:\s*\(.*?\))?[\s.]*$/m,
    /Đáp\s*(?:án|số)(?:\s*:)?\s*([0-9]+[.,][0-9]+|[0-9]+)/i,
    /([0-9]+[.,][0-9]+|[0-9]+)\s*(?:\([^\)]*hàng phần mười[^\)]*\))/i,
    /[=≈~]\s*([0-9]+[.,][0-9]+|[0-9]+)\b/g,
  ];

  for (const pat of patterns) {
    if (pat.global) {
      const allMatches = [...text.matchAll(pat)];
      if (allMatches.length > 0) {
        // Return the last calculated value in the solution
        return allMatches[allMatches.length - 1][1];
      }
    } else {
      const match = text.match(pat);
      if (match && match[1]) {
        return match[1];
      }
    }
  }

  return null;
}

/**
 * Reconciles parsed questions with extracted answer keys and creates structured AnswerRecognitionItem[]
 */
export function buildAnswerRecognitionItems(
  questions: Question[],
  matrix: SectionAnswersMatrix
): { items: AnswerRecognitionItem[]; part1Found: number; part2StatementsFound: number; part3Found: number } {
  const items: AnswerRecognitionItem[] = [];
  let part1Found = 0;
  let part2StatementsFound = 0;
  let part3Found = 0;

  // Track counts per section
  let p1Index = 1;
  let p2Index = 1;
  let p3Index = 1;

  const getPromptNumber = (q: Question): number => {
    const codeM = q.code.match(/_C(\d+)$/i);
    if (codeM) return parseInt(codeM[1], 10);
    const contentM = q.content.match(/^Câu\s+(\d+)/i);
    return contentM ? parseInt(contentM[1], 10) : -1;
  };

  questions.forEach(q => {
    const promptNum = getPromptNumber(q);

    if (q.type === 'part1_single_choice') {
      const qNum = p1Index++;
      const detected = matrix.part1.get(qNum) || (promptNum > 0 ? matrix.part1.get(promptNum) : undefined);
      const chosenKey = q.correctOptionId || detected?.answer || '';
      const invalidCellEntry = matrix.part1Diagnostics?.invalidCells?.find(
        c => c.questionNumber === qNum || (promptNum > 0 && c.questionNumber === promptNum)
      );
      const tableIssues = [...(detected?.validationIssues || [])];
      if (!chosenKey && invalidCellEntry) {
        tableIssues.push(
          `Ô đáp án trong bảng ghi "${invalidCellEntry.rawValue}" không hợp lệ (chỉ nhận A, B, C, D)`
        );
      }
      const hasTableIssues = tableIssues.length > 0 || detected?.validationStatus === 'needs_review';
      const status: RecognitionStatus = !chosenKey
        ? 'not_found'
        : hasTableIssues
        ? 'needs_review'
        : 'verified';
      const source: RecognitionSource = q.correctOptionId && !detected ? 'question_content' : (detected?.source || 'manual');

      if (chosenKey) part1Found++;

      items.push({
        id: `I.${qNum}`,
        questionId: q.id,
        section: 'part1',
        questionNumber: qNum,
        answerType: 'choice',
        correctAnswer: chosenKey,
        recognitionStatus: status,
        recognitionSource: source,
        teacherVerified: chosenKey && !hasTableIssues ? (q.teacherVerified ?? true) : false,
        notes: detected?.notes,
        ...(tableIssues.length > 0 ? { validationIssues: tableIssues } : {}),
      });

      // Update question object cleanly while preserving structural error checks
      q.correctOptionId = chosenKey;
      q.recognitionSource = source;
      if (q.options && chosenKey) {
        q.options.forEach(o => {
          o.isCorrect = o.id === chosenKey;
        });
      }
      const hasStem = q.content.trim().length > 0;
      const hasEnoughOpts = (q.options?.length || 0) >= 2;
      if (!hasStem || !hasEnoughOpts) {
        q.parseStatus = 'error';
        q.parseWarning = !hasStem
          ? 'Lỗi cấu trúc: Nội dung câu hỏi bị trống'
          : 'Lỗi cấu trúc: Thiếu các phương án lựa chọn A, B, C, D';
      } else if (hasTableIssues) {
        q.parseStatus = 'needs_review';
        q.parseWarning = tableIssues[0] || detected?.notes || 'Cần kiểm tra lại đáp án Phần I trong bảng';
      } else {
        q.parseStatus = chosenKey ? 'verified' : 'needs_review';
        q.parseWarning = chosenKey ? undefined : 'Chưa có đáp án chính thức';
      }
    } 
    else if (q.type === 'part2_true_false') {
      const qNum = p2Index++;
      const detectedTF = matrix.part2.get(qNum) || (promptNum > 0 ? matrix.part2.get(promptNum) : undefined);
      const stmts = q.statements || [
        { id: 'a', statement: '', correctAnswer: false },
        { id: 'b', statement: '', correctAnswer: false },
        { id: 'c', statement: '', correctAnswer: false },
        { id: 'd', statement: '', correctAnswer: false },
      ];

      let allStmtsHaveAnswer = true;

      ['a', 'b', 'c', 'd'].forEach(subLetter => {
        const stmtObj = stmts.find(s => s.id === subLetter);
        let ansVal: boolean | undefined = undefined;
        let isVerified = false;

        if (detectedTF?.statements && detectedTF.statements[subLetter] !== undefined) {
          ansVal = detectedTF.statements[subLetter];
          isVerified = true;
          if (stmtObj) stmtObj.correctAnswer = ansVal;
        } else if (stmtObj?.explanation === 'Đúng' || stmtObj?.explanation === 'Sai') {
          ansVal = stmtObj.correctAnswer;
          isVerified = true;
        }

        const hasVal = isVerified && ansVal !== undefined;
        if (hasVal) {
          part2StatementsFound++;
        } else {
          allStmtsHaveAnswer = false;
        }

        items.push({
          id: `II.${qNum}${subLetter}`,
          questionId: q.id,
          section: 'part2',
          questionNumber: qNum,
          subQuestion: subLetter as any,
          answerType: 'true_false',
          correctAnswer: hasVal ? (ansVal ? 'Đ' : 'S') : '',
          recognitionStatus: hasVal ? 'verified' : 'not_found',
          recognitionSource: detectedTF?.source || (stmtObj?.explanation ? 'question_content' : 'manual'),
          teacherVerified: hasVal,
          notes: stmtObj?.statement?.slice(0, 50),
        });
      });

      const hasStem = q.content.trim().length > 0;
      if (!hasStem || stmts.length < 2) {
        q.parseStatus = 'error';
        q.parseWarning = !hasStem
          ? 'Lỗi cấu trúc: Nội dung câu hỏi Đúng/Sai bị trống'
          : 'Lỗi cấu trúc: Không tách được các mệnh đề a, b, c, d';
      } else {
        q.parseStatus = allStmtsHaveAnswer ? 'verified' : 'needs_review';
        q.parseWarning = allStmtsHaveAnswer ? undefined : 'Chưa có đáp án chính thức cho tất cả các ý';
      }
      q.recognitionSource = detectedTF?.source || 'question_content';
    } 
    else if (q.type === 'part3_short_answer') {
      const qNum = p3Index++;
      const detectedShort = matrix.part3.get(qNum) || (promptNum > 0 ? matrix.part3.get(promptNum) : undefined);
      const finalVal = detectedShort?.answer || q.shortAnswerConfig?.acceptableAnswers[0] || '';
      const hasVal = !!finalVal;
      const compactLen = finalVal.replace(/\s+/g, '').length;
      const exceeds4Chars = hasVal && compactLen > 4;
      const lenWarning = exceeds4Chars
        ? `Đáp án "${finalVal}" dài ${compactLen} ký tự (vượt giới hạn 4 ký tự phiếu GDPT 2018 — vui lòng kiểm tra)`
        : undefined;

      const tableIssues = [...(detectedShort?.validationIssues || [])];
      if (lenWarning && !tableIssues.includes(lenWarning)) {
        tableIssues.push(lenWarning);
      }
      const hasIssues = tableIssues.length > 0 || detectedShort?.validationStatus === 'needs_review';

      if (hasVal) part3Found++;

      items.push({
        id: `III.${qNum}`,
        questionId: q.id,
        section: 'part3',
        questionNumber: qNum,
        answerType: 'short_answer',
        correctAnswer: finalVal,
        acceptedAnswers: detectedShort?.acceptedAnswers || (finalVal ? [finalVal, finalVal.replace(',', '.'), finalVal.replace('.', ',')] : []),
        tolerance: 0.05,
        recognitionStatus: !hasVal ? 'not_found' : hasIssues ? 'needs_review' : 'verified',
        recognitionSource: detectedShort?.source || (q.shortAnswerConfig?.acceptableAnswers.length ? 'question_content' : 'manual'),
        teacherVerified: hasVal && !hasIssues,
        notes: detectedShort?.notes,
        validationIssues: tableIssues.length > 0 ? tableIssues : undefined,
      });

      const hasStem = q.content.trim().length > 0;
      if (!hasStem) {
        q.parseStatus = 'error';
        q.parseWarning = 'Lỗi cấu trúc: Nội dung câu trả lời ngắn bị trống';
      } else if (hasVal) {
        q.shortAnswerConfig = {
          acceptableAnswers: detectedShort?.acceptedAnswers || [finalVal, finalVal.replace(',', '.'), finalVal.replace('.', ',')],
          isNumeric: !isNaN(Number(finalVal.replace(',', '.'))),
          numericValue: parseFloat(finalVal.replace(',', '.') || '0'),
          tolerance: 0.05,
        };
        q.parseStatus = hasIssues ? 'needs_review' : 'verified';
        q.parseWarning = tableIssues[0] || (hasIssues ? detectedShort?.notes : undefined);
        q.recognitionSource = detectedShort?.source || 'question_content';
      } else {
        q.shortAnswerConfig = {
          acceptableAnswers: [],
          isNumeric: true,
        };
        q.parseStatus = 'needs_review';
        q.parseWarning = 'Chưa có đáp án chính thức';
      }
    }
  });

  return { items, part1Found, part2StatementsFound, part3Found };
}
