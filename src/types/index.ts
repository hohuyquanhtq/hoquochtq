/**
 * HQTest - Type Definitions
 * Hệ thống ngân hàng câu hỏi, tạo đề và thi trắc nghiệm online
 */

export type UserRole = 'super_admin' | 'admin' | 'teacher' | 'student';

export type AccountStatus = 'pending' | 'active' | 'approved' | 'locked' | 'rejected';

export type TeacherApprovalStatus = 'pending' | 'approved' | 'rejected';

export type PilotGroup = 'host_school' | 'expanded_pilot' | 'standard';

export type ExamShareStatus = 'private' | 'pending_review' | 'city_public';

export type QuestionCityStatus = 'pending' | 'approved' | 'rejected';

export interface User {
  id: string;
  uid?: string;
  name: string;
  email: string;
  role: UserRole;
  status?: AccountStatus;
  approval_status?: TeacherApprovalStatus;
  pilot_group?: PilotGroup;
  department?: string; // Tổ chuyên môn (VD: Tổ Hóa học)
  phone?: string;
  avatar?: string;
  className?: string; // For students (auto-replaced by canonical Hub classCode when matched)
  manualClassName?: string; // Free-text class name originally typed by student before Hub sync
  hubClassCode?: string; // Canonical Hub class code (e.g. 11HK24)
  hubClassName?: string; // Canonical Hub class name
  hubStudentCode?: string; // Canonical Hub student ID (e.g. 11HK24_06)
  hubSynced?: boolean; // True when linked & activated against HTQ Chemistry Hub
  hubSyncedAt?: string; // ISO timestamp of last Hub link sync
  hubProfileDocId?: string; // Matched Hub document ID on dbHub
  school?: string;
  joinedClassIds?: string[];
  approvedBy?: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface Classroom {
  id: string;
  ownerId: string;
  teacherName: string;
  school?: string;
  className: string;
  classCode: string;
  description?: string;
  assignedExamCodes: string[];
  isActive: boolean;
  source?: 'hub' | 'local';
  createdAt: string;
  updatedAt: string;
}

export interface ClassJoinLookup {
  classCode: string;
  classId: string;
  className: string;
  teacherId: string;
  teacherName: string;
  school?: string;
  assignedExamCodes: string[];
  isActive: boolean;
  updatedAt: string;
}

export interface HubTestResult {
  id: string;
  submissionId?: string;
  examId?: string;
  examCode: string;
  examTitle: string;
  score: number;
  maxScore: number;
  xpEarned: number;
  durationSeconds?: number;
  source: 'exam_bank' | 'playground';
  studentEmail?: string;
  studentUid?: string;
  studentCode?: string;
  wrongCount?: number;
  wrongTopics?: string[];
  badgeId?: string;
  badgeName?: string;
  submittedAt: string;
}

export interface HubBadge {
  id: string;
  name: string;
  icon?: string;
  xpReward?: number;
  earnedAt: string;
  source?: 'exam_bank' | 'playground';
}

export type HubAccountSyncStatus = 'synced' | 'pending_registration';

export interface AiLearningPathStep {
  week: string;
  title: string;
  focusTopics: string[];
  activities: string[];
  targetOutcome: string;
}

export interface AiLearningPathRecord {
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
  steps: AiLearningPathStep[];
  recommendedPlaygroundMissions: string[];
  metrics: {
    hqtestCount: number;
    hqtestAvgScore: number | null;
    playgroundCount: number;
    playgroundScore: number;
    totalXp: number;
  };
  generatedAt: string;
  source: 'gemini_ai' | 'curriculum_fallback';
}

export interface HubLearningProfile {
  id: string; // `${classCode}_${stt}`
  classId?: string;
  classCode: string;
  className?: string;
  stt: number;
  studentCode?: string; // VD: TCV10H_02
  studentUid?: string;
  uid?: string;
  hqtestUid?: string;
  studentId?: string;
  studentName: string;
  fullName?: string;
  studentEmail?: string; // Always normalized lowercase
  status?: HubAccountSyncStatus | string;
  syncStatus?: HubAccountSyncStatus;
  hubStatusLabel?: string; // e.g. 'Đã kích hoạt' | 'Chờ học sinh đăng ký'
  activatedAt?: string;
  ownerId?: string;
  teacherId?: string;
  xp: number;
  playgroundCount?: number;
  playgroundScore?: number;
  wrongTopics?: string[];
  badges?: HubBadge[];
  testResults?: HubTestResult[];
  aiLearningPath?: AiLearningPathRecord;
  mergedFromIds?: string[];
  joinedAt?: string;
  updatedAt?: string;
}

export interface ClassEnrollment {
  id: string; // `${classId}_${studentId}` or `${classCode}_${stt}`
  classId: string;
  classCode: string;
  className: string;
  teacherId: string;
  teacherName: string;
  studentId: string;
  studentUid?: string;
  studentCode?: string;
  studentName: string;
  studentEmail: string;
  studentClassName?: string;
  syncStatus?: HubAccountSyncStatus;
  stt?: number;
  xp?: number;
  playgroundCount?: number;
  playgroundScore?: number;
  wrongTopics?: string[];
  badges?: HubBadge[];
  testResults?: HubTestResult[];
  aiLearningPath?: AiLearningPathRecord;
  hubProfileDocId?: string;
  source?: 'hub' | 'local';
  joinedAt: string;
}

export interface UploadRecord {
  id: string;
  ownerId: string;
  fileName: string;
  fileType: 'docx' | 'pdf' | 'text';
  examTitle: string;
  totalQuestions: number;
  grade: ChemGrade;
  createdAt: string;
}

export type QuestionType = 
  | 'part1_single_choice'    // Phần I: Trắc nghiệm 4 lựa chọn (1 đáp án đúng)
  | 'part1_multiple_choice'  // Phần I mở rộng: Trắc nghiệm nhiều lựa chọn
  | 'part2_true_false'       // Phần II: Trắc nghiệm Đúng - Sai (4 ý a, b, c, d)
  | 'part3_short_answer';    // Phần III: Trắc nghiệm trả lời ngắn (số/chữ)

export type CognitiveLevel = 
  | 'nhan_biet'   // Nhận biết
  | 'thong_hieu'  // Thông hiểu
  | 'van_dung'    // Vận dụng
  | 'van_dung_cao'; // Vận dụng cao

export type ChemGrade = '10' | '11' | '12' | 'chuyen_hsg';
export type CurriculumGrade = '10' | '11' | '12';
export type CurriculumStatus = 'active' | 'inactive';

export interface CurriculumConfig {
  id: string;
  textbookSeries: string;
  textbookYear: string;
  schoolName?: string;
  updatedBy?: string;
  updatedAt: string;
}

export interface CurriculumLesson {
  id: string;
  subjectId: string;
  subjectName: string;
  grade: CurriculumGrade;
  textbookSeries: string;
  textbookYear: string;
  chapterId: string;
  chapterName: string;
  chapterOrder?: number;
  lessonId: string;
  lessonName: string;
  lessonOrder: number;
  status: CurriculumStatus;
  createdBy?: string;
  updatedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export type CurriculumImportMode = 'append' | 'sync';

export interface CurriculumImportLog {
  id: string;
  fileName: string;
  actorUid: string;
  actorName: string;
  actorEmail?: string;
  importedAt: string;
  mode: CurriculumImportMode;
  subjectsCount: number;
  gradesCount: number;
  chaptersCount: number;
  lessonsCount: number;
  addedCount: number;
  updatedCount: number;
  skippedCount: number;
  deletedCount: number;
  errorCount: number;
  duplicateCount: number;
  textbooks?: string[];
}

export interface SubjectItem {
  id: string;
  name: string;
  shortName?: string;
  codePrefix?: string;
  isDefault?: boolean;
  order?: number;
  ownerId?: string;
  authorId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type ChemTopic = 
  | 'hoa_dai_cuong'    // Hóa học đại cương (nguyên tử, liên kết, tốc độ phản ứng, cân bằng hóa học)
  | 'hoa_vo_co'        // Hóa vô cơ (kim loại, phi kim, phức chất, pin điện hóa)
  | 'hoa_huu_co'       // Hóa hữu cơ (hydrocarbon, dẫn xuất halogen, alcohol, amine, amino acid, polymer)
  | 'hoa_thuc_nghiem'  // Hóa học thực nghiệm & ứng dụng
  | 'chuyen_sau_hsg';  // Bồi dưỡng học sinh giỏi & Chuyên Hóa

export interface MultipleChoiceOption {
  id: string; // 'A' | 'B' | 'C' | 'D'
  text: string;
  isCorrect?: boolean;
}

export interface TrueFalseStatement {
  id: string; // 'a' | 'b' | 'c' | 'd'
  statement: string;
  correctAnswer: boolean; // true = Đúng, false = Sai
  explanation?: string;
}

export interface ShortAnswerConfig {
  acceptableAnswers: string[]; // Ví dụ: ["4", "4.0", "4,0"] hoặc ["CH3COOH"]
  isNumeric: boolean;
  numericValue?: number;
  tolerance?: number; // Ví dụ: ±0.05
  unit?: string;      // Ví dụ: "g/mol", "M", "mL"
}

export interface Question {
  id: string;
  code: string;               // Mã câu hỏi, VD: "H12_HC_001"
  content: string;            // Nội dung câu hỏi (chứa công thức hóa học, latex, text)
  type: QuestionType;
  subjectId?: string;         // ID môn học GDPT 2018 (mặc định fallback: "hoa_hoc")
  subjectName?: string;       // Tên môn học hiển thị (mặc định fallback: "Hóa học")
  grade: ChemGrade;
  topic: ChemTopic;
  chapterId?: string;         // Mã chương / chủ đề lớn chuẩn GDPT 2018
  chapterName?: string;       // Tên chương / chủ đề lớn
  lessonId?: string;          // Mã bài học chuẩn hóa từ danh mục SGK
  lessonName?: string;        // Tên bài học chuẩn hóa từ danh mục SGK
  lessonTopic?: string;       // Tên bài học / chủ đề hiển thị (tương thích ngược dữ liệu cũ)
  level: CognitiveLevel;
  folderId?: string;
  
  // Dành cho Phần I (4 lựa chọn hoặc nhiều lựa chọn)
  options?: MultipleChoiceOption[];
  correctOptionId?: string;   // 'A' | 'B' | 'C' | 'D'
  correctOptionIds?: string[]; // Hỗ trợ câu hỏi nhiều đáp án đúng, VD: ['A', 'C']
  
  // Dành cho Phần II (Đúng / Sai)
  statements?: TrueFalseStatement[];
  
  // Dành cho Phần III (Trả lời ngắn)
  shortAnswerConfig?: ShortAnswerConfig;
  
  // Tài liệu bổ trợ
  imageUrl?: string;          // Sơ đồ thí nghiệm, bảng số liệu, đồ thị
  explanation?: string;       // Hướng dẫn giải chi tiết
  source?: string;            // Đề thi thử THPT Quốc gia 2024, Chuyên Sư Phạm...
  ownerId?: string;
  authorId: string;
  authorName?: string;
  authorSchool?: string;
  createdAt: string;
  updatedAt: string;
  
  // Câu hỏi chùm dùng chung ngữ liệu (Đọc hiểu, bảng số liệu, biểu đồ — ĐGNL ĐHQG TP.HCM)
  groupId?: string;           // Mã nhóm câu hỏi chùm, VD: "group_1", "group_2"
  groupTitle?: string;        // Chỉ dẫn/tiêu đề nhóm, VD: "Dựa vào thông tin dưới đây để trả lời các câu từ 51 đến 54:"
  groupContent?: string;      // Nội dung ngữ liệu chung (HTML/Markdown: đoạn văn, <table>, <img>, KaTeX)

  // Trạng thái kiểm tra (cho parser)
  parseStatus?: 'verified' | 'needs_review' | 'error';
  parseWarning?: string;
  equationWarnings?: string[];
  ommlSources?: string[];
  teacherVerified?: boolean;
  isSharedCity?: boolean;     // Chia sẻ câu hỏi vào Kho Thành phố
  isPublicCity?: boolean;     // Tương thích ngược trường chia sẻ Kho TP
  cityStatus?: QuestionCityStatus; // Trạng thái kiểm duyệt câu hỏi đóng góp Kho TP
  recognitionSource?: RecognitionSource;
  sectionId?: string;
  section?: string;
  part?: string;
  sectionTitle?: string;
  partTitle?: string;
  rawSourceText?: string;
}

export interface QuestionGroupPassage {
  id: string;                 // Mã nhóm (trùng với Question.groupId)
  title?: string;             // Chỉ dẫn của nhóm câu hỏi
  content: string;            // Nội dung ngữ liệu chung (HTML/Markdown/KaTeX)
  rangeStart?: number;        // Số thứ tự câu bắt đầu (nếu nhận diện được)
  rangeEnd?: number;          // Số thứ tự câu kết thúc (nếu nhận diện được)
}

export interface Folder {
  id: string;
  folderId?: string;
  name: string;
  parentId?: string | null;
  description?: string;
  grade?: ChemGrade;
  color?: string;
  ownerId?: string;
  authorId: string;
  createdBy?: string;
  updatedBy?: string;
  createdAt: string;
  updatedAt?: string;
  itemCount?: number;
}

export interface ExamRuleScore {
  part1ScorePerQuestion: number; // Mặc định 0.25đ/câu (18 câu = 4.5đ)
  part2GradingModel: 'standard_moet' | 'custom_per_statement'; // Quy chế Bộ GD&ĐT: 1 ý=0.1, 2 ý=0.25, 3 ý=0.5, 4 ý=1.0
  part2CustomScorePerStatement?: number;
  part3ScorePerQuestion: number; // Mặc định 0.25đ/câu (6 câu = 1.5đ)
  totalTargetScore: number;      // Bắt buộc 10.0 điểm
}

export interface ExamVariant {
  code: string; // VD: "101", "102", "103", "104"
  questionIds: string[];
  optionShuffles?: Record<string, string[]>; // questionId -> ['B', 'A', 'D', 'C']
}

export interface Exam {
  id: string;
  examId?: string;
  title: string;
  description?: string;       // Mô tả ngắn của đề thi
  code: string;                 // Mã phòng thi 6 ký tự (VD: "NFKELZ"), đồng bộ với publicCode / shortId / slug
  publicCode?: string;          // Mã truy cập đường dẫn ngắn 6 ký tự (chữ hoa + số không nhầm lẫn, hoặc 6 chữ số cũ)
  shortId?: string;             // Đồng bộ mã định danh ngắn 6 ký tự với đường dẫn rút gọn
  slug?: string;                // Đường dẫn rút gọn đồng bộ (VD: "/NFKELZ")
  folderId?: string | null;
  subjectId?: string;
  subjectName?: string;
  grade: ChemGrade;
  topic?: ChemTopic;
  durationMinutes: number;      // Thời gian làm bài (phút), VD: 50 phút
  totalQuestions: number;
  totalScore: number;           // Mặc định 10.0
  
  questions: Question[];
  detectedSections?: DetectedExamSection[];
  rules: ExamRuleScore;
  
  variants?: ExamVariant[];     // Các mã đề đảo
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  
  // Cài đặt thi online
  isPublished: boolean;
  openAt?: string;
  closeAt?: string;
  maxAttempts: number;          // Số lần làm bài, 0 = không giới hạn
  showScoreAfterSubmit: boolean;
  showAnswersAfterSubmit: boolean;
  showSolutionsAfterSubmit: boolean;
  allowReviewLater: boolean;
  assignedClassCodes?: string[];

  // Bảo mật đề thi & mở đáp án theo điểm sàn
  requiresPassword?: boolean;          // Chỉ boolean trạng thái; tuyệt đối không lưu mật khẩu rõ/hash ở đây
  passwordUpdatedAt?: string | null;   // Mốc cập nhật mật khẩu gần nhất (hủy grant cũ khi đổi/bật mật khẩu)
  allowAnswerReview?: boolean;         // Mặc định true cho đề mới; đề cũ fallback theo showAnswersAfterSubmit
  answerReviewMinScore?: number;       // Điểm sàn từ 0.0 -> 10.0 (bước 0.1), mặc định 8.0 cho đề mới
  answerReviewEnabledAt?: string | null; // Thời điểm mở xem đáp án (ISO datetime hoặc null = mở ngay khi đạt sàn)
  
  ownerId?: string;
  authorId: string;
  authorName: string;
  authorSchool?: string;
  authorDepartment?: string;
  share_status?: ExamShareStatus;
  shareRequestedAt?: string;
  cityApprovedBy?: string;
  cityApprovedAt?: string;
  cityReviewNote?: string;
  clonedFromExamId?: string;
  cloneCount?: number;
  createdBy?: string;
  updatedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExamAnswerReviewCheck {
  allowed: boolean;
  reason?:
    | 'allowed'
    | 'disabled'
    | 'below_min_score'
    | 'not_yet_enabled'
    | 'unauthenticated'
    | 'no_submission'
    | 'access_denied'
    | 'server_unavailable';
  score?: number;
  minScore?: number;
  enabledAt?: string | null;
  message?: string;
}

export interface StudentAnswer {
  questionId: string;
  questionType: QuestionType;
  
  // Phần I
  selectedOptionId?: string;
  selectedOptionIds?: string[];
  
  // Phần II
  selectedStatements?: Record<string, boolean>; // statementId ('a','b','c','d') -> true (Đúng) | false (Sai)
  
  // Phần III
  textAnswer?: string;
  
  isMarkedForReview?: boolean;
}

export type QuestionResultStatus = 'correct' | 'incorrect' | 'unanswered';

export interface StatementEvaluationDetail {
  statementId: string;
  statementText: string;
  studentChoice?: boolean;
  correctAnswer: boolean;
  isCorrect: boolean;
  isAnswered: boolean;
  explanation?: string;
}

export interface QuestionEvaluationDetail {
  questionId: string;
  questionCode: string;
  orderIndex: number;
  type: QuestionType;
  status: QuestionResultStatus;
  earnedScore: number;
  maxScore: number;
  selectedOptionId?: string;
  selectedOptionIds?: string[];
  correctOptionId?: string;
  correctOptionIds?: string[];
  statementDetails?: StatementEvaluationDetail[];
  correctStatementsCount?: number;
  totalStatementsCount?: number;
  textAnswer?: string;
  acceptableAnswers?: string[];
  isNumeric?: boolean;
  numericValue?: number;
  tolerance?: number;
  unit?: string;
}

export interface SubmissionQuestionSnapshot {
  questionId: string;
  questionCode: string;
  orderIndex: number;
  type: QuestionType;
  content: string;
  imageUrl?: string;
  groupId?: string;
  groupTitle?: string;
  groupContent?: string;
  options?: MultipleChoiceOption[];
  correctOptionId?: string;
  correctOptionIds?: string[];
  statements?: TrueFalseStatement[];
  shortAnswerConfig?: ShortAnswerConfig;
  explanation?: string;
  studentAnswer?: StudentAnswer;
  statementDetails?: StatementEvaluationDetail[];
  correctStatementsCount?: number;
  totalStatementsCount?: number;
  earnedScore: number;
  maxScore: number;
  status: QuestionResultStatus;
}

export interface SubmissionSnapshotRecord {
  id: string;
  submissionId: string;
  attemptId?: string;
  examId: string;
  examCode: string;
  publicCode?: string;
  variantCode?: string;
  examTitle: string;
  examVersionUpdatedAt?: string;
  ownerId: string;
  studentId: string;
  studentName: string;
  studentClass: string;
  startedAt: string;
  submittedAt: string;
  durationSeconds: number;
  part1Score: number;
  part2Score: number;
  part3Score: number;
  totalScore: number;
  maxPossibleScore: number;
  totalQuestions: number;
  correctQuestionsCount: number;
  wrongQuestionsCount: number;
  unansweredQuestionsCount: number;
  tabSwitchesCount?: number;
  status: 'completed' | 'in_progress' | 'timed_out';
  gradedByServer?: boolean;
  isLegacyReconstructed?: boolean;
  capturedAt: string;
  questionResults: SubmissionQuestionSnapshot[];
}

export interface StudentSubmission {
  id: string;
  attemptId?: string;
  examId: string;
  examTitle: string;
  examCode: string;
  publicCode?: string;
  variantCode?: string;
  ownerId?: string;
  
  studentId: string;
  studentName: string;
  studentClass: string;
  
  startedAt: string;
  submittedAt: string;
  durationSeconds: number;
  
  answers: Record<string, StudentAnswer>;
  
  // Kết quả chấm điểm
  part1Score: number;
  part2Score: number;
  part3Score: number;
  totalScore: number;
  maxPossibleScore: number;
  totalQuestions?: number;
  correctQuestionsCount: number;
  wrongQuestionsCount?: number;
  unansweredQuestionsCount?: number;
  
  tabSwitchesCount?: number;    // Giám sát rời màn hình thi
  status: 'completed' | 'in_progress' | 'timed_out';
  gradedByServer?: boolean;
  serverGradeDigest?: string;
  serverGradedAt?: string;
  examVersionUpdatedAt?: string;
  hasSubmissionSnapshot?: boolean;
}

export interface ExamStatistics {
  examId: string;
  totalSubmissions: number;
  averageScore: number;
  highestScore: number;
  lowestScore: number;
  scoreDistribution: {
    under5: number;
    from5to65: number;
    from65to8: number;
    from8to9: number;
    from9to10: number;
  };
  questionAccuracy: {
    questionId: string;
    questionCode: string;
    questionText: string;
    type: QuestionType;
    correctCount: number;
    totalAttempts: number;
    accuracyPercent: number;
  }[];
}

export type RecognitionStatus = 'verified' | 'needs_review' | 'not_found' | 'conflicted';
export type RecognitionSource = 'answer_table' | 'question_content' | 'detailed_solution' | 'manual' | 'table' | 'text' | 'gemini_ai';

export interface AnswerRecognitionItem {
  id: string; // e.g. "I.1", "II.1a", "III.1"
  questionId: string;
  section: 'part1' | 'part2' | 'part3';
  questionNumber: number;
  subQuestion?: 'a' | 'b' | 'c' | 'd';
  answerType: 'choice' | 'true_false' | 'short_answer';
  correctAnswer: string;
  acceptedAnswers?: string[];
  tolerance?: number;
  recognitionStatus: RecognitionStatus;
  recognitionSource: RecognitionSource;
  teacherVerified: boolean;
  notes?: string;
  validationIssues?: string[];
}

export type SectionDetectionMethod = 'roman_header' | 'semantic_header' | 'structure_inferred' | 'ambiguous';

export interface DetectedExamSection {
  id: string;
  rawTitle: string;
  detectedType: QuestionType;
  detectionMethod: SectionDetectionMethod;
  confidence: number;
  needsConfirmation: boolean;
  warning?: string;
  questionCount: number;
  statementCount: number;
  teacherConfirmed?: boolean;
}

export interface AnswerTableCandidate {
  id: string;
  label: string;
  variantCode?: string;
  sectionHint?: 'part1' | 'part2' | 'part3' | 'mixed';
  questionRange?: string;
  itemCount: number;
  previewText: string;
  sourceSnippet?: string;
}

export interface PdfExtractionMeta {
  pageCount: number;
  pagesWithText: number;
  charCount: number;
  isLikelyScanned: boolean;
  warning?: string;
}

export interface ParsedExamResult {
  title: string;
  grade?: ChemGrade;
  totalQuestions: number;
  part1Count: number;
  part2Count: number;
  part2StatementsCount?: number;
  part3Count: number;
  questionsWithAnswers: number;
  questionsMissingAnswers: number;
  questionsWithWarnings: number;
  questions: Question[];
  rawTextPreview?: string;
  
  // Dedicated Answer Recognition Breakdown (Sections V, VI, VIII)
  answerItems: AnswerRecognitionItem[];
  part1FoundCount: number;
  part1TotalCount: number;
  part2StatementsFoundCount: number;
  part2StatementsTotalCount: number;
  part3FoundCount: number;
  part3TotalCount: number;
  allAnswersVerified: boolean;
  successRatePercent?: number;

  // Detected Exam Sections & Confirmation
  detectedSections?: DetectedExamSection[];
  hasAmbiguousSections?: boolean;
  sectionsConfirmed?: boolean;

  // Multi-table / Variant Answer Mapping Confirmation
  answerTableCandidates?: AnswerTableCandidate[];
  selectedAnswerCandidateId?: string;
  hasAmbiguousAnswerMapping?: boolean;
  answerMappingConfirmed?: boolean;
  part3LengthWarningsCount?: number;

  // PDF & Table Extraction Diagnostics
  pdfMeta?: PdfExtractionMeta;
  extractedTables?: {
    id: string;
    sourceType: string;
    surroundingHeader?: string;
    rows: string[][];
  }[];

  // Equation & OMML Parse Diagnostics
  equationWarnings?: string[];
  unsupportedEquationCount?: number;

  // Thống kê câu hỏi chùm dùng chung ngữ liệu (ĐGNL)
  groupPassagesCount?: number;
  groupedQuestionsCount?: number;
}

declare global {
  const __APP_URL__: string | undefined;
  const __PRODUCTION_APP_URL__: string | undefined;
}
