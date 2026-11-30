import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { verifyFirebaseIdToken } from './firebaseServerAuth.ts';
import { getFirebaseAdminDb, isFirebaseAdminReady } from './firebaseAdmin.ts';
import type { ApiRequest, ApiResponse } from './examApiHandlers.ts';

interface LearningPathStep {
  week: string;
  title: string;
  focusTopics: string[];
  activities: string[];
  targetOutcome: string;
}

interface LearningPathMetrics {
  hqtestCount: number;
  hqtestAvgScore: number | null;
  playgroundCount: number;
  playgroundScore: number;
  totalXp: number;
}

export interface GeneratedLearningPath {
  studentEmail: string;
  studentCode?: string;
  studentName: string;
  classId?: string;
  className?: string;
  grade: string;
  mode: 'personalized' | 'foundational';
  summary: string;
  strengths: string[];
  gapsToImprove: string[];
  steps: LearningPathStep[];
  recommendedPlaygroundMissions: string[];
  metrics: LearningPathMetrics;
  generatedAt: string;
  source: 'gemini_ai' | 'curriculum_fallback';
}

interface IncomingTestSummary {
  id?: string;
  examCode?: string;
  examTitle?: string;
  score?: number;
  maxScore?: number;
  source?: string;
  wrongCount?: number;
  wrongTopics?: string[];
  submittedAt?: string;
}

let cachedGeminiClient: GoogleGenAI | null = null;

function getServerGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!cachedGeminiClient) {
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

function extractBearerToken(headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers.authorization || headers.Authorization;
  const headerStr = Array.isArray(raw) ? raw[0] : raw;
  if (!headerStr || typeof headerStr !== 'string') return null;
  const match = headerStr.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, maxLen);
}

function normalizeEmail(raw: unknown): string {
  return sanitizeText(raw, 200).toLowerCase();
}

function inferChemistryGrade(hints: Array<string | undefined>): string {
  const combined = hints.filter(Boolean).join(' ').toUpperCase();
  if (/CHUYEN|HSG/.test(combined)) return 'Chuyên Hóa';
  if (/(^|[^0-9])10([^0-9]|$)|10H|10A|10C/.test(combined)) return '10';
  if (/(^|[^0-9])11([^0-9]|$)|11H|11A|11C/.test(combined)) return '11';
  if (/(^|[^0-9])12([^0-9]|$)|12H|12A|12C/.test(combined)) return '12';
  return '10';
}

function buildCurriculumFallbackPath(params: {
  studentEmail: string;
  studentCode?: string;
  studentName: string;
  classId?: string;
  className?: string;
  grade: string;
  mode: 'personalized' | 'foundational';
  metrics: LearningPathMetrics;
  wrongTopics: string[];
  recentExamTitles: string[];
}): GeneratedLearningPath {
  const { grade, mode, metrics, wrongTopics } = params;
  const nowIso = new Date().toISOString();

  const gradeBlueprints: Record<
    string,
    {
      coreFocus: string;
      steps: LearningPathStep[];
      missions: string[];
    }
  > = {
    '10': {
      coreFocus: 'Hóa học lớp 10 (GDPT 2018): Cấu tạo nguyên tử, Bảng tuần hoàn, Liên kết hóa học, Phản ứng oxi hóa - khử và Năng lượng hóa học',
      steps: [
        {
          week: 'Tuần 1',
          title: 'Củng cố nền tảng Cấu tạo nguyên tử & Bảng tuần hoàn',
          focusTopics: ['Thành phần nguyên tử & Đồng vị', 'Cấu hình electron nguyên tử', 'Quy luật biến đổi tuần hoàn'],
          activities: [
            'Hoàn thành 1 đề trắc nghiệm nền tảng (15–20 câu mức Nhận biết – Thông hiểu) trên HQTest.',
            'Luyện 2 lượt thử thách nhanh về số hiệu nguyên tử và cấu hình electron trên Sân chơi Hóa học.',
          ],
          targetOutcome: 'Viết chính xác cấu hình electron của 20 nguyên tố đầu và xác định đúng vị trí trong bảng tuần hoàn (≥ 8.0 điểm).',
        },
        {
          week: 'Tuần 2',
          title: 'Làm chủ Liên kết hóa học & Quy tắc Octet',
          focusTopics: ['Liên kết ion & Liên kết cộng hóa trị', 'Liên kết hydrogen & Tương tác van der Waals', 'Công thức Lewis'],
          activities: [
            'Thực hành phân biệt loại liên kết dựa vào hiệu độ âm điện và giải thích nhiệt độ sôi bất thường của H₂O, NH₃.',
            'Chơi 2 lượt thử thách "Tia chớp Nguyên tử & Liên kết hóa học" trên Sân chơi Hóa học.',
          ],
          targetOutcome: 'Đạt tối thiểu 85% độ chính xác với các câu hỏi Đúng/Sai (Phần II) về liên kết hóa học.',
        },
        {
          week: 'Tuần 3',
          title: 'Cân bằng Phản ứng oxi hóa - khử & Biến thiên Enthalpy',
          focusTopics: ['Xác định số oxi hóa', 'Cân bằng theo phương pháp thăng bằng electron', 'Tính ΔrH°298 từ năng lượng liên kết và nhiệt tạo thành'],
          activities: [
            'Luyện giải 10 bài toán trả lời ngắn (Phần III) về tính biến thiên enthalpy chuẩn trên HQTest.',
            'Tự kiểm tra tốc độ cân bằng phản ứng oxi hóa - khử có môi trường acid/base.',
          ],
          targetOutcome: 'Giải thành thạo bài toán tính ΔrH°298 và cân bằng nhanh phản ứng oxi hóa - khử trong vòng 2 phút/câu.',
        },
        {
          week: 'Tuần 4',
          title: 'Tốc độ phản ứng, Nhóm Halogen & Tổng ôn đánh giá định kỳ',
          focusTopics: ['Các yếu tố ảnh hưởng tốc độ phản ứng', 'Tính chất đơn chất Halogen & Hydrogen halide', 'Đề tổng hợp 3 phần chuẩn GDPT 2018'],
          activities: [
            'Làm 1 đề thi thử hoàn chỉnh 45–50 phút trên HQTest và xem lại toàn bộ câu sai.',
            'Sưu tầm huy hiệu Hóa học qua nhiệm vụ tổng hợp trên Sân chơi Hóa học.',
          ],
          targetOutcome: 'Nâng điểm trung bình HQTest lên mức Khá – Giỏi (≥ 8.0/10) và duy trì nhịp học đều mỗi tuần.',
        },
      ],
      missions: [
        'Tia chớp Nguyên tử & Liên kết hóa học (+40 XP)',
        'Thử thách Cân bằng Oxi hóa – Khử tốc độ',
        'Đấu trường Bảng tuần hoàn & Nhóm Halogen',
      ],
    },
    '11': {
      coreFocus: 'Hóa học lớp 11 (GDPT 2018): Cân bằng hóa học, Nitrogen – Sulfur, Đại cương Hóa hữu cơ và Hydrocarbon – Dẫn xuất',
      steps: [
        {
          week: 'Tuần 1',
          title: 'Nền tảng Cân bằng hóa học & Thuyết Brønsted – Lowry',
          focusTopics: ['Hằng số cân bằng Kc & Chuyển dịch cân bằng Le Chatelier', 'Tính pH dung dịch acid/base mạnh', 'Chuẩn độ acid – base'],
          activities: [
            'Làm 1 bài kiểm tra 20 câu về cân bằng và pH trên HQTest.',
            'Hoàn thành 2 lượt Sân chơi Hóa học về môi trường pH và chất điện li.',
          ],
          targetOutcome: 'Dự đoán chính xác chiều chuyển dịch cân bằng và tính nhanh pH đạt ≥ 8.0 điểm.',
        },
        {
          week: 'Tuần 2',
          title: 'Chuyên đề Nitrogen – Sulfur & Hóa học môi trường',
          focusTopics: ['Ammonia (NH₃) và muối ammonium', 'Nitric acid & Hiện tượng phú dưỡng', 'Sulfur dioxide & Mưa acid'],
          activities: [
            'Ôn tập sơ đồ chuyển hóa hợp chất Nitrogen và Sulfur, tập trung các câu Đúng/Sai thực tiễn.',
            'Luyện 1 đề chuyên đề Vô cơ 11 trên HQTest.',
          ],
          targetOutcome: 'Xử lý chính xác các câu hỏi ứng dụng thực tiễn và bài toán H₂SO₄ đặc/loãng.',
        },
        {
          week: 'Tuần 3',
          title: 'Đại cương Hóa hữu cơ & Hydrocarbon',
          focusTopics: ['Phổ hồng ngoại (IR) & Phổ khối lượng (MS)', 'Danh pháp IUPAC Alkane, Alkene, Alkyne, Arene', 'Đồng phân cấu tạo & Đồng phân hình học'],
          activities: [
            'Thực hành đọc đỉnh phổ IR và công thức phân tử từ phổ MS qua câu hỏi trả lời ngắn.',
            'Luyện tập phản ứng cộng Markovnikov và phản ứng thế của Arene trên HQTest.',
          ],
          targetOutcome: 'Gọi đúng tên IUPAC và xác định nhanh công thức cấu tạo từ dữ kiện phổ.',
        },
        {
          week: 'Tuần 4',
          title: 'Alcohol – Phenol – Hợp chất Carbonyl – Carboxylic acid & Tổng kiểm tra',
          focusTopics: ['So sánh tính acid của Phenol và Carboxylic acid', 'Phản ứng tráng bạc Tollens & Iodoform', 'Đề tổng hợp chuẩn cấu trúc 2025'],
          activities: [
            'Làm 1 đề kiểm tra tổng hợp 50 phút trên HQTest và rà soát lỗ hổng kiến thức.',
            'Hoàn thành nhiệm vụ tuần trên Sân chơi Hóa học để củng cố phản xạ nhận biết chất.',
          ],
          targetOutcome: 'Đạt tối thiểu 8.0/10 trong đề tổng hợp và nắm chắc chuỗi chuyển hóa hữu cơ 11.',
        },
      ],
      missions: [
        'Tia chớp pH & Cân bằng hóa học',
        'Đọc nhanh phổ IR/MS & Danh pháp Hydrocarbon',
        'Thử thách Chuỗi phản ứng Alcohol – Aldehyde – Acid',
      ],
    },
    '12': {
      coreFocus: 'Hóa học lớp 12 (GDPT 2018): Ester – Lipid, Carbohydrate, Amine – Amino acid – Peptide – Protein, Polymer, Pin điện – Điện phân & Đại cương Kim loại',
      steps: [
        {
          week: 'Tuần 1',
          title: 'Củng cố Ester – Lipid & Carbohydrate',
          focusTopics: ['Phản ứng xà phòng hóa & Tính chất chất béo', 'Glucose, Fructose, Saccharose, Tinh bột & Cellulose', 'Thí nghiệm màu Cu(OH)₂ và I₂'],
          activities: [
            'Làm 1 đề luyện tập Ester – Carbohydrate trên HQTest (ưu tiên dạng Đúng/Sai 4 ý).',
            'Hoàn thành thử thách "Ester – Lipid & Kim loại" (+50 XP) trên Sân chơi Hóa học.',
          ],
          targetOutcome: 'Nắm vững công thức, phản ứng đặc trưng và giải nhanh bài toán hiệu suất ester hóa.',
        },
        {
          week: 'Tuần 2',
          title: 'Hợp chất chứa Nitrogen & Polymer',
          focusTopics: ['Tính base của Amine', 'Tính lưỡng tính của Amino acid & Phản ứng màu biuret của Peptide', 'Phân loại Polymer trùng hợp và trùng ngưng'],
          activities: [
            'Luyện 15 câu trắc nghiệm lý thuyết + 5 câu tính toán trả lời ngắn về amino acid và peptide.',
            'Ôn lại các câu hay nhầm lẫn về màu quỳ tím và bậc amine.',
          ],
          targetOutcome: 'Đạt ≥ 85% câu đúng ở chuyên đề Hợp chất chứa Nitrogen.',
        },
        {
          week: 'Tuần 3',
          title: 'Pin điện hóa, Điện phân & Đại cương Kim loại',
          focusTopics: ['Thế điện cực chuẩn & Sức điện động của pin Galvani', 'Thứ tự điện phân tại cathode và anode', 'Ăn mòn kim loại & Điều chế kim loại'],
          activities: [
            'Giải bài toán tính sức điện động E°pin và khối lượng kim loại bám ở điện cực (Phần III HQTest).',
            'Luyện nhận diện nhanh cặp oxi hóa – khử và phương pháp tách kim loại trên Sân chơi Hóa học.',
          ],
          targetOutcome: 'Tính chính xác E°pin và tránh mất điểm ở câu hỏi điện phân dung dịch hỗn hợp.',
        },
        {
          week: 'Tuần 4',
          title: 'Nguyên tố nhóm IA, IIA, Kim loại chuyển tiếp & Đề thi thử THPT',
          focusTopics: ['Nước cứng & Cách làm mềm nước cứng', 'Phức chất đơn giản của kim loại chuyển tiếp dãy thứ nhất', 'Chiến thuật phân bổ 50 phút thi tốt nghiệp'],
          activities: [
            'Thi thử 1 đề chuẩn cấu trúc Bộ GD&ĐT (18 TN + 4 Đ/S + 6 TLN) trên HQTest.',
            'Phân tích câu sai và lập danh sách công thức trọng tâm cần ghi nhớ.',
          ],
          targetOutcome: 'Ổn định phong độ ≥ 8.25/10 trên đề thi chuẩn cấu trúc tốt nghiệp THPT.',
        },
      ],
      missions: [
        'Thử thách Sân chơi: Ester – Lipid & Kim loại (+50 XP)',
        'Đấu trường Pin điện hóa & Thế điện cực chuẩn',
        'Tốc độ nhận diện Carbohydrate – Amino acid – Polymer',
      ],
    },
  };

  const selected =
    gradeBlueprints[grade] ||
    (grade === 'Chuyên Hóa' ? gradeBlueprints['12'] : gradeBlueprints['10']);

  const isFoundational = mode === 'foundational';
  const summary = isFoundational
    ? `Học sinh ${params.studentName} chưa có dữ liệu bài thi HQTest hoặc lượt chơi Sân chơi Hóa học. Lộ trình nền tảng 4 tuần dưới đây được thiết kế chuẩn chương trình ${selected.coreFocus} giúp khởi động học tập hiệu quả và bắt đầu tích lũy điểm XP.`
    : `Dựa trên dữ liệu đồng bộ theo email (${metrics.hqtestCount} bài thi HQTest${
        metrics.hqtestAvgScore !== null ? `, điểm TB ${metrics.hqtestAvgScore.toFixed(2)}/10` : ''
      }; Sân chơi Hóa học: ${metrics.playgroundCount} lượt; tổng ${metrics.totalXp} XP), lộ trình 4 tuần này tập trung củng cố kiến thức trọng tâm lớp ${grade} và khắc phục các phần còn hay nhầm lẫn.`;

  const strengths = isFoundational
    ? [
        'Tài khoản đã sẵn sàng đồng bộ xuyên suốt HTQ Chemistry Hub – HQTest – Sân chơi Hóa học qua email.',
        `Có thể bắt đầu ngay từ lộ trình chuẩn hóa kiến thức Hóa học lớp ${grade} (GDPT 2018).`,
      ]
    : [
        metrics.hqtestCount > 0
          ? `Đã hoàn thành ${metrics.hqtestCount} bài kiểm tra trên HQTest${
              metrics.hqtestAvgScore !== null
                ? ` với điểm trung bình ${metrics.hqtestAvgScore.toFixed(2)}/10`
                : ''
            }.`
          : 'Đã bắt đầu làm quen kiến thức Hóa học thông qua các thử thách tương tác.',
        metrics.playgroundCount > 0
          ? `Tích cực luyện phản xạ trên Sân chơi Hóa học (${metrics.playgroundCount} lượt, tích lũy ${metrics.totalXp} XP).`
          : 'Nên kết hợp thêm Sân chơi Hóa học để tăng phản xạ lý thuyết nhanh.',
      ];

  const gapsToImprove = isFoundational
    ? [
        'Chưa có bài kiểm tra chẩn đoán năng lực đầu vào trên HQTest.',
        'Chưa tham gia thử thách khởi động trên Sân chơi Hóa học (0 lượt).',
      ]
    : wrongTopics.length > 0
    ? wrongTopics.slice(0, 5).map((t) => `Cần ôn kỹ lại nội dung liên quan đến: ${t}`)
    : [
        'Tăng độ chính xác ở câu hỏi Đúng/Sai nhiều ý (Phần II) và bài toán Trả lời ngắn (Phần III).',
        'Duy trì tối thiểu 2 lượt luyện tập/tuần trên cả HQTest và Sân chơi Hóa học.',
      ];

  return {
    studentEmail: params.studentEmail,
    studentCode: params.studentCode,
    studentName: params.studentName,
    classId: params.classId,
    className: params.className,
    grade,
    mode,
    summary,
    strengths,
    gapsToImprove,
    steps: selected.steps,
    recommendedPlaygroundMissions: selected.missions,
    metrics,
    generatedAt: nowIso,
    source: 'curriculum_fallback',
  };
}

async function fetchServerStudentAggregates(params: {
  studentEmail: string;
  studentCode?: string;
}): Promise<{
  studentName?: string;
  classId?: string;
  className?: string;
  studentCode?: string;
  testResults: IncomingTestSummary[];
  playgroundCount: number;
  playgroundScore: number;
  totalXp: number;
  wrongTopics: string[];
}> {
  const empty = {
    testResults: [] as IncomingTestSummary[],
    playgroundCount: 0,
    playgroundScore: 0,
    totalXp: 0,
    wrongTopics: [] as string[],
  };

  if (!isFirebaseAdminReady()) return empty;

  try {
    const adminDb = getFirebaseAdminDb();
    const matchedDocs = new Map<string, Record<string, unknown>>();

    const byEmailSnap = await adminDb
      .collection('hub_learning_profiles')
      .where('studentEmail', '==', params.studentEmail)
      .limit(20)
      .get();
    byEmailSnap.docs.forEach((d) => matchedDocs.set(d.id, d.data() as Record<string, unknown>));

    if (params.studentCode) {
      const byCodeSnap = await adminDb
        .collection('hub_learning_profiles')
        .where('studentCode', '==', params.studentCode)
        .limit(10)
        .get()
        .catch(() => null);
      byCodeSnap?.docs.forEach((d) => matchedDocs.set(d.id, d.data() as Record<string, unknown>));
    }

    let studentName: string | undefined;
    let classId: string | undefined;
    let className: string | undefined;
    let studentCode: string | undefined = params.studentCode;
    let totalXp = 0;
    let playgroundCount = 0;
    let playgroundScore = 0;
    const wrongTopicsSet = new Set<string>();
    const testMap = new Map<string, IncomingTestSummary>();
    const matchedUids = new Set<string>();

    for (const raw of matchedDocs.values()) {
      if (!studentName && typeof raw.studentName === 'string' && raw.studentName.trim()) {
        studentName = raw.studentName.trim();
      }
      if (!classId && typeof raw.classId === 'string' && raw.classId.trim()) {
        classId = raw.classId.trim();
      }
      if (!className && typeof raw.className === 'string' && raw.className.trim()) {
        className = raw.className.trim();
      }
      if (!studentCode && typeof raw.studentCode === 'string' && raw.studentCode.trim()) {
        studentCode = raw.studentCode.trim();
      }
      if (typeof raw.studentUid === 'string' && raw.studentUid.trim()) {
        matchedUids.add(raw.studentUid.trim());
      }
      if (typeof raw.xp === 'number' && Number.isFinite(raw.xp)) {
        totalXp += raw.xp;
      }
      if (typeof raw.playgroundCount === 'number' && Number.isFinite(raw.playgroundCount)) {
        playgroundCount += raw.playgroundCount;
      }
      if (typeof raw.playgroundScore === 'number' && Number.isFinite(raw.playgroundScore)) {
        playgroundScore += raw.playgroundScore;
      }
      if (Array.isArray(raw.wrongTopics)) {
        raw.wrongTopics.forEach((t) => {
          if (typeof t === 'string' && t.trim()) wrongTopicsSet.add(t.trim());
        });
      }
      if (Array.isArray(raw.testResults)) {
        raw.testResults.forEach((item, idx) => {
          if (!item || typeof item !== 'object') return;
          const rec = item as Record<string, unknown>;
          const id = String(rec.id || rec.submissionId || `hub_${idx}_${rec.submittedAt || ''}`);
          testMap.set(id, {
            id,
            examCode: typeof rec.examCode === 'string' ? rec.examCode : undefined,
            examTitle: typeof rec.examTitle === 'string' ? rec.examTitle : undefined,
            score: typeof rec.score === 'number' ? rec.score : Number(rec.totalScore || 0),
            maxScore: typeof rec.maxScore === 'number' ? rec.maxScore : 10,
            source: rec.source === 'playground' ? 'playground' : 'exam_bank',
            wrongCount: typeof rec.wrongCount === 'number' ? rec.wrongCount : undefined,
            wrongTopics: Array.isArray(rec.wrongTopics)
              ? rec.wrongTopics.filter((x): x is string => typeof x === 'string')
              : undefined,
            submittedAt: typeof rec.submittedAt === 'string' ? rec.submittedAt : undefined,
          });
        });
      }
    }

    // Also pull recent HQTest submissions for matched student UIDs
    for (const uid of matchedUids) {
      const subSnap = await adminDb
        .collection('submissions')
        .where('studentId', '==', uid)
        .limit(30)
        .get()
        .catch(() => null);
      subSnap?.docs.forEach((d) => {
        const sub = d.data() as Record<string, unknown>;
        const id = String(sub.id || d.id);
        if (!testMap.has(id)) {
          testMap.set(id, {
            id,
            examCode: typeof sub.examCode === 'string' ? sub.examCode : undefined,
            examTitle: typeof sub.examTitle === 'string' ? sub.examTitle : undefined,
            score: typeof sub.totalScore === 'number' ? sub.totalScore : 0,
            maxScore: typeof sub.maxPossibleScore === 'number' ? sub.maxPossibleScore : 10,
            source: 'exam_bank',
            wrongCount: typeof sub.wrongQuestionsCount === 'number' ? sub.wrongQuestionsCount : undefined,
            submittedAt: typeof sub.submittedAt === 'string' ? sub.submittedAt : undefined,
          });
        }
      });
    }

    return {
      studentName,
      classId,
      className,
      studentCode,
      testResults: Array.from(testMap.values()),
      playgroundCount,
      playgroundScore,
      totalXp,
      wrongTopics: Array.from(wrongTopicsSet),
    };
  } catch (err) {
    console.warn(
      '[HQTest LearningPath] Server Firestore aggregation skipped:',
      err instanceof Error ? err.message : err
    );
    return empty;
  }
}

async function isCallerPrivileged(uid: string): Promise<boolean> {
  if (!isFirebaseAdminReady() || !uid) return false;
  try {
    const adminDb = getFirebaseAdminDb();
    const [adminDoc, userDoc] = await Promise.all([
      adminDb.collection('admins').doc(uid).get().catch(() => null),
      adminDb.collection('users').doc(uid).get().catch(() => null),
    ]);
    if (adminDoc?.exists) return true;
    const role = userDoc?.exists ? String(userDoc.data()?.role || '') : '';
    return role === 'teacher' || role === 'admin' || role === 'super_admin';
  } catch {
    return false;
  }
}

/**
 * POST /api/ai/learning-path (also aliased at /api/hub/learning-path and /api/learning-path)
 * Aggregates HQTest + Sân chơi Hóa học data by normalized studentEmail and returns 200 OK
 * with either a personalized roadmap or a foundational Chemistry roadmap (NEVER 404 on 0 tests).
 */
export async function handleGenerateLearningPath(req: ApiRequest): Promise<ApiResponse> {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'POST' && method !== 'GET') {
    return { status: 405, body: { error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' } };
  }

  // 1. Verify Firebase ID Token (required for server-side Gemini endpoint)
  const bearerToken = extractBearerToken(req.headers);
  const verifiedUser = bearerToken ? await verifyFirebaseIdToken(bearerToken) : null;
  if (!verifiedUser) {
    return {
      status: 401,
      body: {
        error: 'Vui lòng đăng nhập tài khoản hợp lệ trước khi tạo lộ trình AI cá nhân.',
        code: 'UNAUTHENTICATED',
      },
    };
  }

  const rawBody =
    method === 'POST' && req.body && typeof req.body === 'object'
      ? (req.body as Record<string, unknown>)
      : {};
  const rawQuery = req.query || {};
  const pickParam = (key: string): unknown =>
    rawBody[key] !== undefined ? rawBody[key] : rawQuery[key];

  const callerEmail = normalizeEmail(verifiedUser.email);
  const requestedEmail = normalizeEmail(
    pickParam('studentEmail') || pickParam('email') || callerEmail
  );
  if (!requestedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
    return {
      status: 400,
      body: {
        error: 'Thiếu hoặc sai định dạng studentEmail để tạo lộ trình học tập.',
        code: 'INVALID_STUDENT_EMAIL',
      },
    };
  }

  // Authorization check: student can only request their own email; teachers/admins can request for students
  if (callerEmail && requestedEmail !== callerEmail) {
    const privileged = await isCallerPrivileged(verifiedUser.uid);
    if (!privileged && isFirebaseAdminReady()) {
      return {
        status: 403,
        body: {
          error: 'Bạn chỉ có thể tạo lộ trình AI cho tài khoản của chính mình hoặc học sinh trong lớp bạn quản lý.',
          code: 'FORBIDDEN',
        },
      };
    }
  }

  const requestedCode = sanitizeText(pickParam('studentCode'), 64) || undefined;
  const requestedClassId = sanitizeText(pickParam('classId'), 128) || undefined;
  const requestedClassCode = sanitizeText(pickParam('classCode'), 32) || undefined;
  const requestedClassName = sanitizeText(pickParam('className'), 120) || undefined;
  const requestedName =
    sanitizeText(pickParam('studentName') || pickParam('fullName'), 150) ||
    verifiedUser.name ||
    requestedEmail.split('@')[0] ||
    'Học sinh';
  const requestedGrade = sanitizeText(pickParam('grade'), 32);

  // 2. Aggregate server-side Firestore data by studentEmail + merge verified request payload
  const serverAgg = await fetchServerStudentAggregates({
    studentEmail: requestedEmail,
    studentCode: requestedCode,
  });

  const mergedTestMap = new Map<string, IncomingTestSummary>();
  serverAgg.testResults.forEach((tr, idx) => {
    mergedTestMap.set(tr.id || `srv_${idx}`, tr);
  });

  if (Array.isArray(rawBody.testResults)) {
    rawBody.testResults.slice(0, 60).forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const rec = item as Record<string, unknown>;
      const id = sanitizeText(rec.id || rec.submissionId, 128) || `cli_${idx}`;
      if (!mergedTestMap.has(id)) {
        mergedTestMap.set(id, {
          id,
          examCode: sanitizeText(rec.examCode, 32) || undefined,
          examTitle: sanitizeText(rec.examTitle, 200) || undefined,
          score: typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : 0,
          maxScore: typeof rec.maxScore === 'number' && rec.maxScore > 0 ? rec.maxScore : 10,
          source: rec.source === 'playground' ? 'playground' : 'exam_bank',
          wrongCount: typeof rec.wrongCount === 'number' ? rec.wrongCount : undefined,
          wrongTopics: Array.isArray(rec.wrongTopics)
            ? rec.wrongTopics.slice(0, 10).map((t) => sanitizeText(t, 120)).filter(Boolean)
            : undefined,
          submittedAt: sanitizeText(rec.submittedAt, 64) || undefined,
        });
      }
    });
  }

  const allTests = Array.from(mergedTestMap.values());
  const hqtestTests = allTests.filter((t) => t.source !== 'playground');
  const playgroundTests = allTests.filter((t) => t.source === 'playground');

  const clientPlaygroundCount =
    typeof rawBody.playgroundCount === 'number' && Number.isFinite(rawBody.playgroundCount)
      ? Math.max(0, Math.floor(rawBody.playgroundCount))
      : 0;
  const clientPlaygroundScore =
    typeof rawBody.playgroundScore === 'number' && Number.isFinite(rawBody.playgroundScore)
      ? Math.max(0, rawBody.playgroundScore)
      : 0;
  const clientXp =
    typeof rawBody.xp === 'number' && Number.isFinite(rawBody.xp) ? Math.max(0, rawBody.xp) : 0;

  const playgroundCount = Math.max(
    playgroundTests.length,
    serverAgg.playgroundCount,
    clientPlaygroundCount
  );
  const playgroundScoreFromTests = playgroundTests.reduce(
    (sum, item) => sum + (typeof item.score === 'number' ? item.score : 0),
    0
  );
  const playgroundScore = Number(
    Math.max(playgroundScoreFromTests, serverAgg.playgroundScore, clientPlaygroundScore).toFixed(2)
  );
  const totalXp = Math.max(serverAgg.totalXp, clientXp);

  const hqtestCount = hqtestTests.length;
  const hqtestAvgScore =
    hqtestCount > 0
      ? Number(
          (
            hqtestTests.reduce((sum, item) => sum + (typeof item.score === 'number' ? item.score : 0), 0) /
            hqtestCount
          ).toFixed(2)
        )
      : null;

  const wrongTopicsSet = new Set<string>(serverAgg.wrongTopics);
  if (Array.isArray(rawBody.wrongTopics)) {
    rawBody.wrongTopics.slice(0, 20).forEach((t) => {
      const clean = sanitizeText(t, 120);
      if (clean) wrongTopicsSet.add(clean);
    });
  }
  allTests.forEach((tr) => {
    (tr.wrongTopics || []).forEach((t) => {
      const clean = sanitizeText(t, 120);
      if (clean) wrongTopicsSet.add(clean);
    });
    if (
      tr.source !== 'playground' &&
      typeof tr.score === 'number' &&
      tr.score < 7 &&
      tr.examTitle
    ) {
      wrongTopicsSet.add(`${tr.examTitle} (${tr.score.toFixed(1)}đ)`);
    }
  });
  const wrongTopics = Array.from(wrongTopicsSet).slice(0, 12);

  const resolvedName = serverAgg.studentName || requestedName;
  const resolvedClassId = requestedClassId || serverAgg.classId;
  const resolvedClassName = requestedClassName || serverAgg.className || requestedClassCode;
  const resolvedCode = requestedCode || serverAgg.studentCode;
  const grade =
    requestedGrade ||
    inferChemistryGrade([resolvedClassName, requestedClassCode, resolvedCode, resolvedClassId]);

  const mode: 'personalized' | 'foundational' =
    hqtestCount === 0 && playgroundCount === 0 ? 'foundational' : 'personalized';

  const metrics: LearningPathMetrics = {
    hqtestCount,
    hqtestAvgScore,
    playgroundCount,
    playgroundScore,
    totalXp,
  };

  const recentExamTitles = hqtestTests
    .slice(0, 8)
    .map((t) => `${t.examTitle || t.examCode || 'Bài thi'}: ${typeof t.score === 'number' ? t.score.toFixed(1) : '?'}/${t.maxScore || 10}`)
    .filter(Boolean);

  // Build deterministic foundational/personalized fallback first (guarantees 200 OK even if AI key missing)
  const fallbackPath = buildCurriculumFallbackPath({
    studentEmail: requestedEmail,
    studentCode: resolvedCode,
    studentName: resolvedName,
    classId: resolvedClassId,
    className: resolvedClassName,
    grade,
    mode,
    metrics,
    wrongTopics,
    recentExamTitles,
  });

  const ai = getServerGeminiClient();
  if (!ai) {
    return {
      status: 200,
      body: {
        ok: true,
        learningPath: fallbackPath,
        ...fallbackPath,
      },
    };
  }

  try {
    const prompt =
      mode === 'foundational'
        ? `Bạn là chuyên gia giáo dục môn Hóa học THPT theo chương trình GDPT 2018 Việt Nam (hệ sinh thái HTQ Chemistry Hub – HQTest – Sân chơi Hóa học).
Học sinh: ${resolvedName} | Mã HS: ${resolvedCode || 'Chưa gắn'} | Lớp: ${resolvedClassName || `Lớp ${grade}`} | Khối: ${grade}.
Trạng thái dữ liệu hiện tại: Học sinh chưa làm bài thi nào trên HQTest (0 bài) và chưa có lượt chơi trên Sân chơi Hóa học (0 lượt).

NHIỆM VỤ: Xây dựng lộ trình học tập Hóa học NỀN TẢNG 4 tuần chuẩn chương trình GDPT 2018 cho khối ${grade} để học sinh khởi động hiệu quả trên cả HQTest (ngân hàng đề) và Sân chơi Hóa học.
Yêu cầu trả về đúng JSON tiếng Việt ngắn gọn, rõ ràng, thực tiễn, mỗi tuần 2-3 chủ đề trọng tâm và 2 hoạt động cụ thể.`
        : `Bạn là chuyên gia giáo dục môn Hóa học THPT theo chương trình GDPT 2018 Việt Nam (hệ sinh thái HTQ Chemistry Hub – HQTest – Sân chơi Hóa học).
Thông tin học sinh (đã đồng bộ theo email ${requestedEmail}):
- Họ tên: ${resolvedName} | Mã HS: ${resolvedCode || 'Chưa gắn'} | Lớp: ${resolvedClassName || `Lớp ${grade}`} | Khối: ${grade}
- Số bài thi HQTest đã làm: ${hqtestCount} (Điểm trung bình: ${hqtestAvgScore !== null ? `${hqtestAvgScore}/10` : 'Chưa có'})
- Sân chơi Hóa học: ${playgroundCount} lượt (Tổng điểm tích lũy sân chơi: ${playgroundScore}, Tổng XP: ${totalXp})
- Kết quả gần đây: ${recentExamTitles.length > 0 ? recentExamTitles.join('; ') : 'Chưa có'}
- Nội dung / câu sai cần cải thiện: ${wrongTopics.length > 0 ? wrongTopics.join('; ') : 'Chưa ghi nhận lỗi cụ thể'}

NHIỆM VỤ: Xây dựng lộ trình học tập Hóa học CÁ NHÂN HÓA 4 tuần chuẩn GDPT 2018 cho học sinh này, ưu tiên lấp lỗ hổng kiến thức từ câu sai HQTest và kết hợp nhiệm vụ Sân chơi Hóa học.
Yêu cầu trả về đúng JSON tiếng Việt súc tích, khoa học, có thể áp dụng ngay.`;

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
            gapsToImprove: { type: Type.ARRAY, items: { type: Type.STRING } },
            steps: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  week: { type: Type.STRING },
                  title: { type: Type.STRING },
                  focusTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
                  activities: { type: Type.ARRAY, items: { type: Type.STRING } },
                  targetOutcome: { type: Type.STRING },
                },
              },
            },
            recommendedPlaygroundMissions: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
        },
      },
    });

    const parsed = JSON.parse((response.text || '{}').trim()) as Partial<GeneratedLearningPath>;
    const validSteps = Array.isArray(parsed.steps)
      ? parsed.steps
          .filter((s) => s && typeof s.title === 'string' && s.title.trim())
          .slice(0, 6)
          .map((s, idx) => ({
            week: sanitizeText(s.week, 32) || `Tuần ${idx + 1}`,
            title: sanitizeText(s.title, 200),
            focusTopics: Array.isArray(s.focusTopics)
              ? s.focusTopics.map((x) => sanitizeText(x, 160)).filter(Boolean).slice(0, 5)
              : [],
            activities: Array.isArray(s.activities)
              ? s.activities.map((x) => sanitizeText(x, 260)).filter(Boolean).slice(0, 4)
              : [],
            targetOutcome: sanitizeText(s.targetOutcome, 260) || 'Hoàn thành mục tiêu kiến thức tuần.',
          }))
      : [];

    const aiPath: GeneratedLearningPath = {
      ...fallbackPath,
      summary: sanitizeText(parsed.summary, 600) || fallbackPath.summary,
      strengths:
        Array.isArray(parsed.strengths) && parsed.strengths.length > 0
          ? parsed.strengths.map((x) => sanitizeText(x, 220)).filter(Boolean).slice(0, 5)
          : fallbackPath.strengths,
      gapsToImprove:
        Array.isArray(parsed.gapsToImprove) && parsed.gapsToImprove.length > 0
          ? parsed.gapsToImprove.map((x) => sanitizeText(x, 220)).filter(Boolean).slice(0, 5)
          : fallbackPath.gapsToImprove,
      steps: validSteps.length > 0 ? validSteps : fallbackPath.steps,
      recommendedPlaygroundMissions:
        Array.isArray(parsed.recommendedPlaygroundMissions) &&
        parsed.recommendedPlaygroundMissions.length > 0
          ? parsed.recommendedPlaygroundMissions
              .map((x) => sanitizeText(x, 180))
              .filter(Boolean)
              .slice(0, 5)
          : fallbackPath.recommendedPlaygroundMissions,
      source: 'gemini_ai',
    };

    return {
      status: 200,
      body: {
        ok: true,
        learningPath: aiPath,
        ...aiPath,
      },
    };
  } catch (err) {
    console.warn(
      '[HQTest LearningPath] Gemini generation fallback:',
      err instanceof Error ? err.message : err
    );
    return {
      status: 200,
      body: {
        ok: true,
        learningPath: fallbackPath,
        ...fallbackPath,
      },
    };
  }
}
