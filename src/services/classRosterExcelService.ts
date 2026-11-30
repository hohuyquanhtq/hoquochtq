import * as XLSX from 'xlsx';
import { normalizeExamCode } from '../utils/urlHelper';

export interface ParsedRosterRow {
  stt: number;
  studentCode: string;
  fullName: string;
  email: string; // Always normalized trim().toLowerCase()
  rowNumber: number;
}

export interface RosterExcelParseResult {
  validRows: ParsedRosterRow[];
  errors: { rowNumber: number; message: string }[];
  duplicateEmails: string[];
  totalDataRows: number;
}

export function normalizeRosterEmail(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase();
}

export function isValidRosterEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeHeaderKey(rawKey: string): string {
  return rawKey
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function pickCellValue(row: Record<string, unknown>, candidateKeys: string[]): string {
  const normalizedEntries = Object.entries(row).map(([k, v]) => ({
    key: normalizeHeaderKey(k),
    value: v,
  }));

  for (const candidate of candidateKeys) {
    const exact = normalizedEntries.find((e) => e.key === candidate);
    if (exact && exact.value !== undefined && exact.value !== null && String(exact.value).trim() !== '') {
      return String(exact.value).trim();
    }
  }
  for (const candidate of candidateKeys) {
    const partial = normalizedEntries.find((e) => e.key.includes(candidate));
    if (partial && partial.value !== undefined && partial.value !== null && String(partial.value).trim() !== '') {
      return String(partial.value).trim();
    }
  }
  return '';
}

export function parseClassRosterRows(
  rawRows: Record<string, unknown>[],
  fallbackClassCode?: string
): RosterExcelParseResult {
  const cleanClassCode = normalizeExamCode(fallbackClassCode || '') || 'CLASS';
  const errors: { rowNumber: number; message: string }[] = [];
  const seenEmails = new Map<string, ParsedRosterRow>();
  const duplicateEmailsSet = new Set<string>();
  const usedStts = new Set<number>();

  let totalDataRows = 0;

  rawRows.forEach((rawRow, idx) => {
    const rowNumber = idx + 2; // Row 1 is Excel header
    const rawStt = pickCellValue(rawRow, ['stt', 'sothutu', 'thutu', 'no', 'order']);
    const rawCode = pickCellValue(rawRow, [
      'mahocsinh',
      'mahs',
      'studentcode',
      'code',
      'idhocsinh',
    ]);
    const rawName = pickCellValue(rawRow, [
      'hovaten',
      'hoten',
      'tenhocsinh',
      'fullname',
      'studentname',
      'name',
    ]);
    const rawEmail = pickCellValue(rawRow, [
      'email',
      'diachiemail',
      'studentemail',
      'gmail',
      'mail',
    ]);

    // Skip completely empty trailing rows
    if (!rawStt && !rawCode && !rawName && !rawEmail) {
      return;
    }

    totalDataRows += 1;

    // Normalize email immediately as unique cross-platform identity key
    const email = normalizeRosterEmail(rawEmail);
    if (!email) {
      errors.push({
        rowNumber,
        message: `Dòng ${rowNumber} (${rawName || rawCode || 'Chưa rõ tên'}): Thiếu cột Email bắt buộc.`,
      });
      return;
    }
    if (!isValidRosterEmail(email)) {
      errors.push({
        rowNumber,
        message: `Dòng ${rowNumber} (${rawName || email}): Email "${email}" không đúng định dạng.`,
      });
      return;
    }

    const fullName = rawName.replace(/\s+/g, ' ').trim();
    if (fullName.length < 2) {
      errors.push({
        rowNumber,
        message: `Dòng ${rowNumber} (${email}): Thiếu hoặc sai Họ và tên học sinh.`,
      });
      return;
    }

    let stt = Number.parseInt(rawStt, 10);
    if (!Number.isFinite(stt) || stt <= 0) {
      const codeTail = rawCode.match(/(\d+)$/);
      stt = codeTail ? Number.parseInt(codeTail[1], 10) : totalDataRows;
    }
    if (!Number.isFinite(stt) || stt <= 0) {
      stt = totalDataRows;
    }
    while (usedStts.has(stt)) {
      stt += 1;
    }
    usedStts.add(stt);

    const normalizedStudentCode = rawCode
      ? rawCode.trim().toUpperCase().replace(/\s+/g, '_')
      : `${cleanClassCode}_${String(stt).padStart(2, '0')}`;

    if (seenEmails.has(email)) {
      duplicateEmailsSet.add(email);
    }

    seenEmails.set(email, {
      stt,
      studentCode: normalizedStudentCode,
      fullName,
      email,
      rowNumber,
    });
  });

  const validRows = Array.from(seenEmails.values()).sort((a, b) => a.stt - b.stt);

  return {
    validRows,
    errors,
    duplicateEmails: Array.from(duplicateEmailsSet),
    totalDataRows,
  };
}

export async function parseClassRosterExcelFile(
  file: File,
  fallbackClassCode?: string
): Promise<RosterExcelParseResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    return {
      validRows: [],
      errors: [{ rowNumber: 1, message: 'File Excel không có trang tính (sheet) nào.' }],
      duplicateEmails: [],
      totalDataRows: 0,
    };
  }
  const sheet = workbook.Sheets[firstSheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: '',
    raw: false,
  });

  return parseClassRosterRows(rawRows, fallbackClassCode);
}

export function downloadClassRosterExcelTemplate(
  classCode = 'TCV10H',
  className = '10 Hóa'
): void {
  const cleanCode = normalizeExamCode(classCode) || 'TCV10H';
  const sampleRows = [
    {
      STT: 1,
      'Mã học sinh': `${cleanCode}_01`,
      'Họ và tên': 'Nguyễn Minh Khôi',
      Email: 'khoi.nguyen@example.com',
    },
    {
      STT: 2,
      'Mã học sinh': `${cleanCode}_02`,
      'Họ và tên': 'Trần Ngọc Bảo Châu',
      Email: 'chau.tran@example.com',
    },
    {
      STT: 3,
      'Mã học sinh': `${cleanCode}_03`,
      'Họ và tên': 'Lê Hoàng Gia Huy',
      Email: 'huy.le@example.com',
    },
  ];

  const worksheet = XLSX.utils.json_to_sheet(sampleRows);
  worksheet['!cols'] = [
    { wch: 8 },
    { wch: 18 },
    { wch: 28 },
    { wch: 32 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'DanhSachLop');
  const safeFileBase = (className || cleanCode).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  XLSX.writeFile(workbook, `Mau_Danh_Sach_Lop_${cleanCode}_${safeFileBase}.xlsx`);
}
