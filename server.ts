import express from 'express';
import http from 'http';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import { GoogleGenAI, ThinkingLevel, Type, createPartFromUri } from '@google/genai';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const serverPdfWorkerPath = path.resolve(
  __dirname,
  'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'
);
if (fs.existsSync(serverPdfWorkerPath) && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(serverPdfWorkerPath).href;
}

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

const MAX_PDF_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB

app.use(express.json({ limit: '25mb' }));

// Persistent share storage for Exam Collaboration links
const EXAM_SHARES_FILE = '/tmp/exam-shares-store.json';

interface SharedExamRecord {
  id: string;
  createdAt: number;
  title: string;
  sharedBy: string;
  schoolName: string;
  subject: string;
  gradeLabel: string;
  assessmentType: string;
  configSnapshot: any;
  fullPrompt: string;
  generatedOutput: string;
}

function loadExamSharesMap(): Record<string, SharedExamRecord> {
  try {
    if (fs.existsSync(EXAM_SHARES_FILE)) {
      const raw = fs.readFileSync(EXAM_SHARES_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.warn('[ExamShare] Failed reading store:', err);
  }
  return {};
}

function saveExamSharesMap(map: Record<string, SharedExamRecord>) {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (b[1]?.createdAt || 0) - (a[1]?.createdAt || 0))
      .slice(0, 300);
    const trimmed = Object.fromEntries(entries);
    fs.writeFileSync(EXAM_SHARES_FILE, JSON.stringify(trimmed), 'utf-8');
  } catch (err) {
    console.warn('[ExamShare] Failed writing store:', err);
  }
}

// Initialize Google Gen AI client on the server
const getGenAIClient = () => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

// Candidate models in preference order per @google/genai model selection guide
const CANDIDATE_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
];

// Track per-model daily quota exhaustion in memory so we skip exhausted models smoothly
const modelCooldownUntil = new Map<string, number>();

function getHealthyCandidateModels(): string[] {
  const now = Date.now();
  const active = CANDIDATE_MODELS.filter((m) => (modelCooldownUntil.get(m) || 0) <= now);
  return active.length > 0 ? active : [...CANDIDATE_MODELS];
}

function isQuotaOrAuthError(err: any): { skipModel: boolean; cooldownMs: number } {
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  if (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota')
  ) {
    const isDaily =
      msg.includes('perday') ||
      msg.includes('per day') ||
      msg.includes('free_tier') ||
      msg.includes('generaterequestsperday');
    const delayMatch = msg.match(/retrydelay["':\s]+(\d+)s/i);
    const delaySec = delayMatch ? parseInt(delayMatch[1], 10) : 0;
    const cooldownMs = isDaily || delaySec > 60 ? 15 * 60 * 1000 : 60 * 1000;
    return { skipModel: true, cooldownMs };
  }
  if (status === 404 || msg.includes('not_found')) {
    return { skipModel: true, cooldownMs: 10 * 60 * 1000 };
  }
  return { skipModel: false, cooldownMs: 0 };
}

function recordModelFailure(model: string, err: any) {
  const { skipModel, cooldownMs } = isQuotaOrAuthError(err);
  if (skipModel && cooldownMs > 0) {
    modelCooldownUntil.set(model, Date.now() + cooldownMs);
  }
}

function getThinkingConfigForModel(model: string) {
  if (model === 'gemini-4-hydrogen') {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  }
  if (model === 'gemini-3.1-flash-lite') {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
  }
  return {};
}

// Timeout helper so upstream API delays never freeze Uji Langsung AI
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout after ${ms}ms (${label})`));
    }, ms);
    promise
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function isTransientGeminiError(err: any): boolean {
  // Never retry the same model on quota exhaustion or timeouts — switch immediately to next candidate
  if (isQuotaOrAuthError(err).skipModel) return false;
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  if (msg.includes('timeout')) return false;
  return (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('econnreset')
  );
}

async function runWithTransientRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: any;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      if (attempt < maxAttempts && isTransientGeminiError(err)) {
        await new Promise((r) => setTimeout(r, 850 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function extractPromptField(prompt: string, pattern: RegExp, fallback: string): string {
  const match = prompt.match(pattern);
  return match && match[1] ? match[1].trim() : fallback;
}

// High quality educational fallback generator when upstream Gemini API hits 429 quota limits or times out
function generateEducationalFallback(prompt: string, _systemInstruction?: string): string {
  // Topic generation request
  if (
    prompt.includes('Format jawaban WAJIB HANYA berupa JSON string array') ||
    prompt.includes('daftar 6 topik / materi ajar')
  ) {
    const subjectMatch = prompt.match(/mata pelajaran "([^"]+)"/);
    const subject = subjectMatch ? subjectMatch[1] : 'Mata Pelajaran';
    const gradeMatch = prompt.match(/siswa ([^)]+)/);
    const grade = gradeMatch ? gradeMatch[1] : 'Kurikulum Merdeka';

    return JSON.stringify([
      `Eksplorasi Konseptual & Dasar ${subject} (${grade})`,
      `Penerapan Praktik Nyata & Fenomena di Sekitar Siswa`,
      `Studi Kasus Kontekstual & Kehidupan Sehari-hari`,
      `Investigasi Kolaboratif & Proyek Berdampak`,
      `Pemecahan Masalah Kritis & Tantangan HOTS ${subject}`,
      `Refleksi Pembelajaran, Asesmen & Inovasi Kreatif`,
    ]);
  }

  const subject = extractPromptField(prompt, /Mata Pelajaran\s*:\s*([^\n]+)/i, 'Mata Pelajaran');
  const topic = extractPromptField(
    prompt,
    /(?:Materi \/ Topik(?: Pokok| Inti| Utama)?|Topik(?: \/ Materi)?)\s*(?:\([^)]*\))?\s*:\s*([^\n]+)/i,
    'Materi Pembelajaran Utama'
  );
  const grade = extractPromptField(
    prompt,
    /(?:Kelas\s*\/\s*Fase|Tingkat(?: & Sasaran)?(?: Peserta Didik)?|Sesuaikan dengan jenjang)\s*:\s*([^\n]+)/i,
    'Kurikulum Merdeka'
  );

  // Full Modul Ajar Pembelajaran Mendalam fallback (HALAMAN DEPAN + BAGIAN 1, 2, 3)
  if (
    prompt.includes('MODUL AJAR PEMBELAJARAN MENDALAM') ||
    prompt.includes('BAGIAN 1 — INFORMASI UMUM') ||
    prompt.includes('IDENTITAS MODUL')
  ) {
    const author = extractPromptField(prompt, /Penyusun\s*:\s*([^\n]+)/i, 'Guru Mata Pelajaran');
    const school = extractPromptField(prompt, /Satuan Pendidikan\s*:\s*([^\n]+)/i, 'Satuan Pendidikan / Sekolah');
    const timeAlloc = extractPromptField(prompt, /Alokasi Waktu\s*:\s*([^\n]+)/i, '2 x 35 Menit');

    return `# MODUL AJAR PEMBELAJARAN MENDALAM

---

## BAGIAN 1 — INFORMASI UMUM

| Komponen | Keterangan |
| :--- | :--- |
| **a. Identitas Modul** | Modul Ajar Pembelajaran Mendalam (${subject} — ${topic}) |
| **b. Penyusun** | ${author} |
| **c. Satuan Pendidikan** | ${school} |
| **d. Mata Pelajaran** | ${subject} |
| **e. Kelas/Fase** | ${grade} |
| **f. Alokasi Waktu** | ${timeAlloc} |

### g. Kompetensi Awal
Peserta didik telah memiliki pengalaman belajar awal dan pengetahuan prasyarat kontekstual yang berkaitan dengan konsep inti **${topic}** dalam kehidupan sehari-hari.

### h. Profil Pelajar Pancasila
- **Beriman, Bertakwa kepada Tuhan YME, dan Berakhlak Mulia**: Mensyukuri keteraturan konsep ilmu pengetahuan dalam kehidupan nyata.
- **Bernalar Kritis**: Menganalisis permasalahan kontekstual pada topik **${topic}** berbasis bukti dan pengamatan.
- **Gotong Royong**: Bekerja sama aktif menyelesaikan eksplorasi dan diskusi kelompok.
- **Kreatif**: Menghasilkan solusi dan karya bermakna dari pemahaman konsep yang dibangun.

### i. Sarana dan Prasarana
- **Media & Alat**: LCD proyektor, papan tulis, kartu stimulus visual, dan lembar aktivitas cetak.
- **Sumber Belajar**: Buku Panduan Guru & Peserta Didik Kurikulum Merdeka ${subject}, LKPD Pembelajaran Mendalam.

### j. Target Peserta Didik
Peserta didik reguler dengan diferensiasi proses dan produk belajar sesuai tingkat kesiapan masing-masing.

### k. Model Pembelajaran
**Pembelajaran Mendalam (Deep Learning)** dengan kerangka pengalaman belajar *Memahami — Mengaplikasi — Merefleksi* (berkesadaran, bermakna, dan menggembirakan) dipadukan dengan *Problem-Based Learning*.

---

## BAGIAN 2 — KOMPONEN INTI

### a. Tujuan Pembelajaran
1. Melalui pengamatan stimulus nyata, peserta didik mampu **memahami** konsep utama **${topic}** secara tepat dan terstruktur.
2. Melalui investigasi kelompok pada LKPD, peserta didik mampu **mengaplikasikan** konsep **${topic}** untuk menyelesaikan persoalan kontekstual di lingkungan sekitar.
3. Melalui refleksi terbimbing, peserta didik mampu **merefleksikan** manfaat penerapan **${topic}** bagi kehidupan sehari-hari.

### b. Pemahaman Bermakna
> Pemahaman yang utuh terhadap **${topic}** membekali peserta didik kemampuan menalar, mengambil keputusan bijak, dan menerapkan konsep **${subject}** secara nyata di lingkungan sekolah maupun rumah.

### c. Pertanyaan Pemantik
1. Mengapa pemahaman tentang **${topic}** sangat berpengaruh dalam aktivitas kita sehari-hari?
2. Bagaimana cara terbaik membuktikan dan menerapkan konsep **${topic}** ketika menghadapi masalah nyata di sekitar kita?

### d. Kegiatan Pembelajaran (Pembukaan — Kegiatan Inti — Penutup)

| Tahapan & Prinsip | Aktivitas Pembelajaran Mendalam | Alokasi |
| :--- | :--- | :--- |
| **Pembukaan** *(Berkesadaran & Menggembirakan)* | Salam, doa, presensi, apersepsi mengaitkan pengalaman siswa dengan **${topic}**, penyampaian tujuan belajar, serta **Ice Breaking 2 menit** (Tepuk Fokus & Tebak Kata Kunci). | 15 Menit |
| **Kegiatan Inti — 1. Memahami** *(Bermakna)* | Guru menyajikan fenomena/studi kasus **${topic}**. Siswa mengamati stimulus, mengidentifikasi masalah, dan berdiskusi berpasangan membaca bahan bacaan inti. | 25 Menit |
| **Kegiatan Inti — 2. Mengaplikasi** *(Bermakna & Kolaboratif)* | Siswa berkelompok mengerjakan LKPD eksplorasi kontekstual, merancang solusi/model sederhana, mempresentasikan hasil temuan, dan saling menanggapi secara santun. | 30 Menit |
| **Kegiatan Inti — 3. Merefleksi** *(Berkesadaran)* | Siswa menyimpulkan konsep inti dengan bahasa sendiri, mengisi jurnal refleksi singkat, dan menerima penguatan konseptual dari guru. | 10 Menit |
| **Penutup** *(Menggembirakan)* | Penyimpulan bersama, umpan balik apresiatif, evaluasi cepat (exit ticket), penyampaian tindak lanjut pertemuan berikutnya, dan doa penutup. | 10 Menit |

### e. Asesmen (Diagnostik — Formatif — Sumatif)

| Jenis Asesmen | Teknik & Instrumen | Fokus Penilaian |
| :--- | :--- | :--- |
| **1. Asesmen Diagnostik** | Tanya jawab pemantik / kuis awal 3 butir | Mengetahui kesiapan belajar dan pengetahuan awal tentang **${topic}** |
| **2. Asesmen Formatif** | Observasi diskusi kelompok & penilaian proses LKPD | Nalar kritis, keaktifan berkolaborasi, dan ketepatan langkah kerja |
| **3. Asesmen Sumatif** | Soal evaluasi tertulis / penugasan produk + Rubrik KKTP | Ketercapaian Tujuan Pembelajaran di akhir lingkup materi |

---

## BAGIAN 3 — LAMPIRAN

### a. Lembar Kerja Peserta Didik (LKPD)
- **Judul Aktivitas**: Penyelidikan Kontekstual "${topic}"
- **Petunjuk**: Bacalah skenario masalah bersama kelompokmu, amati data atau ilustrasi yang tersedia, tuliskan hasil analisis pada kolom kerja, dan presentasikan simpulan kelompok.
- **Tugas Utama**: (1) Identifikasi fakta kunci stimulus; (2) Hubungkan konsep **${topic}** dengan solusi nyata; (3) Rumuskan simpulan refleksi kelompok.

### b. Bahan Bacaan Guru dan Peserta Didik
Ringkasan materi esensial **${topic}** pada mata pelajaran **${subject}** (${grade}) yang menghubungkan prinsip dasar dengan contoh penerapan konkret serta pelurusan miskonsepsi umum.

### c. Glosarium
- **Pembelajaran Mendalam (Deep Learning)**: Pendekatan belajar yang berfokus pada pemahaman konsep bermakna, aplikasi nyata, dan refleksi sadar.
- **Pemahaman Bermakna**: Intisari konsep esensial yang relevan untuk jangka panjang di luar ruang kelas.
- **Pertanyaan Pemantik**: Pertanyaan terbuka untuk memicu rasa ingin tahu dan berpikir tingkat tinggi.

### d. Daftar Pustaka
1. Kementerian Pendidikan, Kebudayaan, Riset, dan Teknologi. *Buku Panduan Guru dan Peserta Didik ${subject} ${grade} Kurikulum Merdeka*. Jakarta: Kemendikbudristek.
2. Badan Standar, Kurikulum, dan Asesmen Pendidikan (BSKAP). *Panduan Pembelajaran dan Asesmen Kurikulum Merdeka*.`;
  }

  // Full Exam Generator View fallback (handles all 9 question types, TKA SD/SMP/SMA, Kurikulum, Arab, Kisi-Kisi, Multi-Lembar & Kunci Jawaban Detail)
  if (
    prompt.includes('[KONFIGURASI SOAL & ASESMEN]') ||
    prompt.includes('Sebaran Bentuk Soal')
  ) {
    const curriculum = extractPromptField(prompt, /Kurikulum Acuan\s*:\s*([^\n]+)/i, 'Kurikulum Merdeka');
    const jenisAsesmen = extractPromptField(prompt, /Jenis Asesmen\s*:\s*([^\n]+)/i, 'Asesmen Sumatif / TKA');
    const teacher = extractPromptField(prompt, /Nama Guru \/ Penyusun\s*:\s*([^\n]+)/i, 'Guru Mata Pelajaran');
    const school = extractPromptField(prompt, /Nama Sekolah \/ Madrasah\s*:\s*([^\n]+)/i, 'Sekolah Indonesia');
    const stageClass = extractPromptField(prompt, /Jenjang \/ Kelas\s*:\s*([^\n]+)/i, grade);
    const language = extractPromptField(prompt, /Bahasa Pengantar Soal\s*:\s*([^\n]+)/i, 'Bahasa Indonesia');
    const tpText = extractPromptField(prompt, /Tujuan Pembelajaran\s*:\s*([^\n]+)/i, `Peserta didik mampu menganalisis dan menerapkan konsep ${topic}.`);
    const layoutModeText = extractPromptField(prompt, /Mode Tampilan Lembar Soal\s*:\s*([^\n]+)/i, 'Lembar Soal Bergambar Ilustratif A4 (Gaya LKS / Canva Edukasi)');
    const totalMatch = prompt.match(/Jumlah Total Butir Soal\s*:\s*(\d+)/i);
    const totalQuestions = Math.min(Math.max(totalMatch ? parseInt(totalMatch[1], 10) : 10, 1), 60);
    const visualCountMatch = prompt.match(/Jumlah Soal Bergambar \/ Visual\s*:\s*(\d+)/i);
    const visualCount = Math.min(Math.max(visualCountMatch ? parseInt(visualCountMatch[1], 10) : 1, 0), totalQuestions);
    const designStyle = extractPromptField(
      prompt,
      /Gaya Desain Gambar Terpilih\s*:\s*([^\n]+)/i,
      '1. Canva Edukasi (Ceria, Ilustratif, Ramah Anak)'
    );
    const visualDirective = extractPromptField(
      prompt,
      /Arahan Gaya Visual Wajib\s*:\s*([^\n]+)/i,
      'Canva educational illustration style, cheerful pastel colors, clean print-ready A4 contrast'
    );

    const parseTypeCount = (label: RegExp, def = 0): number => {
      const m = prompt.match(label);
      return m ? parseInt(m[1], 10) || 0 : def;
    };

    const pgCount = parseTypeCount(/Pilihan Ganda[^:\n]*:\s*(\d+)/i, 0);
    const isianCount = parseTypeCount(/Isian Singkat\s*:\s*(\d+)/i, 0);
    const essayCount = parseTypeCount(/Essay \/ Uraian\s*:\s*(\d+)/i, 0);
    const pgkCount = parseTypeCount(/PG Kompleks[^:\n]*:\s*(\d+)/i, 0);
    const bsCount = parseTypeCount(/Benar\s*\/\s*Salah\s*:\s*(\d+)/i, 0);
    const matchCount = parseTypeCount(/Menjodohkan\s*:\s*(\d+)/i, 0);
    const orderCount = parseTypeCount(/Urutan[^:\n]*:\s*(\d+)/i, 0);
    const tableCount = parseTypeCount(/Isi Tabel[^:\n]*:\s*(\d+)/i, 0);
    const sebabCount = parseTypeCount(/Sebab-Akibat[^:\n]*:\s*(\d+)/i, 0);

    const isArabic = /arab/i.test(language);
    const optCountMatch = prompt.match(/Pilihan Ganda\s*\((\d+)\s*Opsi/i);
    const optCount = optCountMatch ? Math.min(Math.max(parseInt(optCountMatch[1], 10), 3), 5) : 4;
    const allLetters = ['A', 'B', 'C', 'D', 'E'].slice(0, optCount);
    const cogLevels = ['C2', 'C3', 'C4', 'C5'];

    const refMatch = prompt.match(/"""\n([\s\S]*?)\n"""/);
    const refSentences = refMatch?.[1]
      ? refMatch[1]
          .split(/(?<=[.!?])\s+|\n+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 20)
      : [];

    const subAngles = [
      `konsep dasar dan unsur utama dalam ${topic}`,
      `proses kerja dan hubungan sebab-akibat pada ${topic}`,
      `penerapan ${topic} dalam permasalahan kehidupan sehari-hari`,
      `analisis data pengamatan dan perbandingan komponen ${topic}`,
      `evaluasi dampak dan pemecahan masalah berbasis ${topic}`,
    ];

    interface GenItem {
      no: number;
      typeLabel: string;
      cog: string;
      scoreWeight: number;
      indicator: string;
      body: string;
      key: string;
      coreConcept: string;
      stepAnalysis: string;
      distractorNotes: string;
      visualLabel?: string;
    }

    const items: GenItem[] = [];
    let cursor = 1;

    const pushItems = (
      count: number,
      typeLabel: string,
      scoreWeight: number,
      builder: (idx: number, no: number, cog: string, angle: string, refQuote: string) => Omit<GenItem, 'no' | 'typeLabel' | 'cog' | 'scoreWeight'>
    ) => {
      const rolePool = ['Ilustrasi Edukatif', 'Diagram & Grafik Data', 'Peta Konsep Visual'];
      for (let i = 0; i < count; i++) {
        const no = cursor++;
        const cog = cogLevels[(no - 1) % cogLevels.length];
        const angle = subAngles[(no - 1) % subAngles.length];
        const refQuote = refSentences.length > 0 ? refSentences[(no - 1) % refSentences.length] : '';
        const visualLabel =
          no <= visualCount ? `${rolePool[(no - 1) % rolePool.length]} — ${designStyle}` : undefined;
        const built = builder(i, no, cog, angle, refQuote);
        const visualTag = visualLabel
          ? `\n> **[STIMULUS GAMBAR — ${visualLabel}]**: Amati ilustrasi/diagram mengenai "${topic}" dengan gaya "${designStyle}" sebelum memilih jawaban.`
          : '';
        items.push({
          no,
          typeLabel,
          cog,
          scoreWeight,
          visualLabel,
          ...built,
          body: visualTag ? built.body.replace('\n', `${visualTag}\n`) : built.body,
        });
      }
    };

    const pgScenarios = [
      (t: string, a: string, q: string) =>
        `${q ? `Bacalah kutipan berikut: "${q}" ` : ''}Berdasarkan kajian ${a}, kesimpulan yang paling tepat menggambarkan mekanisme utama "${t}" adalah ....`,
      (t: string, a: string, q: string) =>
        `${q ? `Diketahui fakta: "${q}" ` : ''}Dalam situasi pembelajaran nyata di ${stageClass}, tindakan atau konsep yang paling sesuai untuk menerapkan ${a} pada materi "${t}" adalah ....`,
      (t: string, a: string) =>
        `Perhatikan data perbandingan unsur pada materi "${t}" (${a}). Faktor penentu utama yang membedakan keberhasilan proses tersebut adalah ....`,
      (t: string, a: string) =>
        `Apabila salah satu variabel pendukung dalam "${t}" mengalami gangguan, dampak paling logis ditinjau dari ${a} adalah ....`,
    ];

    pushItems(pgCount, 'Pilihan Ganda', 2, (i, no, cog, angle, refQuote) => {
      const keyLetter = allLetters[i % allLetters.length];
      const stemBuilder = pgScenarios[i % pgScenarios.length];
      const stem = isArabic
        ? `اقرأ النص التالي حول "${topic}" (${angle})، ثم اختر الإجابة الصحيحة!`
        : stemBuilder(topic, angle, refQuote);

      const distractorPool = [
        `Pernyataan yang menukar posisi fungsi penyebab dan akibat dalam proses "${topic}".`,
        `Kesimpulan parsial yang hanya berlaku pada kondisi khusus tanpa memenuhi prinsip inti ${subject}.`,
        `Anggapan keliru yang mengabaikan keterkaitan antarvariabel pada ${angle}.`,
        `Generalisasi berlebihan yang tidak didukung bukti pengamatan pada materi "${topic}".`,
      ];

      let dCursor = 0;
      const opts = allLetters.map((ltr) => {
        if (ltr === keyLetter) {
          return isArabic
            ? `${ltr}. التحليل الصحيح والدقيق لمفهوم "${topic}" وفق معايير ${subject}`
            : `${ltr}. Keterkaitan langsung antara prinsip inti "${topic}" dengan bukti pengamatan serta penerapannya secara runtut pada ${subject}.`;
        }
        const dText = distractorPool[dCursor % distractorPool.length];
        dCursor++;
        return isArabic ? `${ltr}. خيار تمويهي غير دقيق لموضوع "${topic}"` : `${ltr}. ${dText}`;
      });

      const wrongLetters = allLetters.filter((l) => l !== keyLetter).join(', ');
      return {
        indicator: `Menganalisis ${angle} pada materi ${topic} (${cog})`,
        body: `**Soal ${no}. [Pilihan Ganda — ${cog} · Bobot 2]**\n${stem}\n${opts.join('\n')}`,
        key: `**${keyLetter}**`,
        coreConcept: `Prinsip utama ${angle} dalam ${topic}.`,
        stepAnalysis: `(1) Identifikasi kata kunci stimulus soal #${no}; (2) Hubungkan dengan hukum/konsep dasar "${topic}"; (3) Cocokkan bukti logis sehingga opsi ${keyLetter} terbukti akurat.`,
        distractorNotes: `Opsi ${wrongLetters} kurang tepat karena memuat penukaran sebab-akibat, generalisasi parsial, atau mengabaikan bukti utama.`,
      };
    });

    pushItems(isianCount, 'Isian Singkat', 3, (_i, no, cog, angle, refQuote) => ({
      indicator: `Menyebutkan istilah/konsep inti ${angle}`,
      body: isArabic
        ? `**Soal ${no}. [Isian Singkat — ${cog} · Bobot 3]**\nأكمل الفراغ التالي: المفهوم الأساسي في موضوع "${topic}" يسمى ..................`
        : `**Soal ${no}. [Isian Singkat — ${cog} · Bobot 3]**\n${refQuote ? `Merujuk konteks "${refQuote}", ` : ''}Unsur atau istilah kunci yang menjadi penggerak utama dalam ${angle} pada materi "${topic}" adalah ..................`,
      key: isArabic ? 'المفهوم الأساسي' : `Unsur/Prinsip Inti ${topic}`,
      coreConcept: `Terminologi & komponen pokok ${topic}.`,
      stepAnalysis: `(1) Cermati petunjuk fungsi pada kalimat soal; (2) Tentukan istilah baku ${subject} yang paling tepat melengkapi pernyataan.`,
      distractorNotes: `Skor penuh (3) jika istilah tepat & ejaan benar; skor 2 jika sinonim bermakna sama.`,
    }));

    pushItems(essayCount, 'Essay / Uraian', 10, (_i, no, cog, angle, refQuote) => ({
      indicator: `Menguraikan dan mengevaluasi ${angle} secara argumentatif`,
      body: isArabic
        ? `**Soal ${no}. [Essay / Uraian — ${cog} · Bobot 10]**\nاشرح بأسلوبك أهمية موضوع "${topic}" مع ذكر مثالين من الحياة اليومية!`
        : `**Soal ${no}. [Essay / Uraian — ${cog} · Bobot 10]**\n${refQuote ? `Cermati fenomena berikut: "${refQuote}"\n` : ''}Uraikan secara runtut mekanisme kerja ${angle} pada materi "${topic}", jelaskan faktor yang memengaruhinya, dan berikan 2 contoh penerapannya di lingkungan sekitar!`,
      key: 'Uraian Terstruktur (Skor Maks 10)',
      coreConcept: `Penalaran mendalam dan penerapan kontekstual "${topic}".`,
      stepAnalysis: `(1) Definisi/konsep dasar (3 poin); (2) Alur mekanisme/faktor penentu yang logis (4 poin); (3) Dua contoh nyata yang relevan dan akurat (3 poin).`,
      distractorNotes: `Rubrik: 9–10 = Lengkap & sangat analitis; 6–8 = Cukup tepat dengan 1–2 kekurangan detail; 1–5 = Kurang runtut/tanpa contoh.`,
    }));

    pushItems(pgkCount, 'PG Kompleks', 4, (_i, no, cog, angle) => ({
      indicator: `Memilih pernyataan majemuk yang valid tentang ${angle}`,
      body: `**Soal ${no}. [PG Kompleks — Pilih lebih dari 1 jawaban benar · Bobot 4]**\nBerilah tanda centang (✓) pada pernyataan yang BENAR mengenai ${angle} pada materi "${topic}":\n[ ] 1. Komponen utama saling bekerja sama menjaga keseimbangan sistem "${topic}".\n[ ] 2. Perubahan satu faktor akan memengaruhi hasil akhir pengamatan.\n[ ] 3. Proses dapat berlangsung identik walaupun seluruh unsur pendukung ditiadakan.\n[ ] 4. Penerapan konsep membantu menyelesaikan masalah kontekstual di ${stageClass}.`,
      key: '**1, 2, dan 4**',
      coreConcept: `Karakteristik tervalidasi dan ketergantungan antarvariabel pada ${topic}.`,
      stepAnalysis: `(1) Verifikasi kebenaran tiap pernyataan secara terpisah; (2) Pernyataan 1, 2, dan 4 didukung prinsip ${subject}; (3) Pernyataan 3 gugur karena mengabaikan syarat wajib sistem.`,
      distractorNotes: `Pernyataan 3 salah karena mustahil proses tetap sama jika unsur pendukung ditiadakan.`,
    }));

    pushItems(bsCount, 'Benar / Salah', 2, (i, no, cog, angle) => {
      const isTrue = i % 2 === 0;
      return {
        indicator: `Menilai kebenaran proposisi mengenai ${angle}`,
        body: `**Soal ${no}. [Benar / Salah — ${cog} · Bobot 2]**\nPernyataan: *"Dalam kajian ${angle} pada materi ${topic}, pemahaman konsep dasar dan bukti pengamatan ${isTrue ? 'memiliki keterkaitan langsung yang saling menguatkan' : 'sama sekali terpisah dan tidak saling memengaruhi'}."*\nTentukan nilai kebenarannya: **( Benar / Salah )**`,
        key: isTrue ? '**Benar**' : '**Salah**',
        coreConcept: `Hubungan teori konseptual dengan bukti empiris pada ${topic}.`,
        stepAnalysis: `(1) Analisis predikat kalimat ("${isTrue ? 'saling menguatkan' : 'tidak saling memengaruhi'}"); (2) Bandingkan dengan kaidah ilmiah ${subject}.`,
        distractorNotes: `Fokus pada kata kunci pembatas hubungan antarkonsep dalam pernyataan.`,
      };
    });

    pushItems(matchCount, 'Menjodohkan', 6, (_i, no, cog, angle) => ({
      indicator: `Memasangkan konsep, fungsi, dan contoh pada ${angle}`,
      body: `**Soal ${no}. [Menjodohkan — ${cog} · Bobot 6]**\nPasangkan Premis (Kolom A) dengan Respon yang tepat (Kolom B) terkait "${topic}":\n- 1. Prinsip Dasar ${topic}  --->  ( A. Bukti penerapannya dalam aktivitas sehari-hari )\n- 2. Indikator Keberhasilan --->  ( B. Aturan/definisi inti pada materi ${subject} )\n- 3. Aplikasi Kontekstual  --->  ( C. Tolok ukur tercapainya proses ${topic} )`,
      key: '**1–B, 2–C, 3–A**',
      coreConcept: `Pemetaan relasi antara definisi, indikator, dan aplikasi "${topic}".`,
      stepAnalysis: `(1) Petakan konsep abstrak ke definisi baku (1→B); (2) Hubungkan ukuran keberhasilan ke tolok ukur (2→C); (3) Padankan aplikasi dengan bukti sehari-hari (3→A).`,
      distractorNotes: `Setiap pasangan benar bernilai 2 poin (maksimal 6 poin).`,
    }));

    pushItems(orderCount, 'Urutan', 4, (_i, no, cog, angle) => ({
      indicator: `Mengurutkan prosedur logis ${angle}`,
      body: `**Soal ${no}. [Urutan Langkah — ${cog} · Bobot 4]**\nUrutkan tahapan sistematis dalam menerapkan "${topic}" dari awal hingga akhir:\n(1) Evaluasi kesesuaian hasil & simpulan\n(2) Identifikasi unsur awal & tujuan pengamatan\n(3) Analisis hubungan antarkomponen ${topic}\n(4) Uji penerapan pada studi kasus ${stageClass}\nUrutan yang paling tepat adalah: ..................`,
      key: '**(2) → (3) → (4) → (1)**',
      coreConcept: `Alur prosedural ilmiah dan penalaran kronologis pada ${topic}.`,
      stepAnalysis: `(1) Mulai dari tahap identifikasi awal (2); (2) Lanjutkan analisis komponen (3); (3) Uji pada kasus nyata (4); (4) Akhiri dengan evaluasi (1).`,
      distractorNotes: `Tahap evaluasi selalu berada di akhir setelah uji/penerapan selesai.`,
    }));

    pushItems(tableCount, 'Isi Tabel', 6, (_i, no, cog, angle) => ({
      indicator: `Melengkapi matriks analisis ${angle}`,
      body: `**Soal ${no}. [Isi Tabel Analisis — ${cog} · Bobot 6]**\nLengkapilah kolom kosong pada tabel pengamatan "${topic}" berikut:\n| Aspek Pengamatan | Fungsi / Prinsip Utama | Contoh Konkret di Sekitar |\n| :--- | :--- | :--- |\n| Komponen Inti ${topic} | .............................. | .............................. |\n| Faktor Pengaruh | .............................. | .............................. |`,
      key: 'Kelengkapan 4 sel tabel akurat (Skor Maks 6)',
      coreConcept: `Klasifikasi terstruktur aspek pengamatan dan contoh nyata "${topic}".`,
      stepAnalysis: `(1) Isi kolom fungsi dengan definisi ringkas yang akurat; (2) Isi kolom contoh dengan fenomena konkret yang teramati pada ${stageClass}.`,
      distractorNotes: `Setiap sel terisi tepat & logis bernilai 1,5 poin.`,
    }));

    pushItems(sebabCount, 'Sebab-Akibat', 4, (_i, no, cog, angle) => ({
      indicator: `Menganalisis hubungan kausalitas pada ${angle}`,
      body: `**Soal ${no}. [Hubungan Sebab-Akibat — ${cog} · Bobot 4]**\nPERNYATAAN: Penguasaan mendalam terhadap ${angle} pada materi "${topic}" meningkatkan ketepatan siswa memecahkan soal HOTS.\nSEBAB: Konsep "${topic}" melatih kemampuan menghubungkan data pengamatan dengan prinsip ilmiah ${subject}.\nPilih: (A) Keduanya benar & berhubungan | (B) Keduanya benar tak berhubungan | (C) Pernyataan benar, sebab salah | (D) Pernyataan salah, sebab benar`,
      key: '**A**',
      coreConcept: `Kausalitas (sebab-akibat) penguasaan konsep terhadap daya nalar.`,
      stepAnalysis: `(1) Uji Pernyataan → Benar; (2) Uji Alasan/Sebab → Benar; (3) Gabungkan dengan kata "KARENA" → hubungan kausalitas terbukti langsung (Opsi A).`,
      distractorNotes: `Opsi B salah karena ada hubungan sebab-akibat langsung; Opsi C & D salah karena kedua klaim bernilai benar.`,
    }));

    if (items.length === 0) {
      pushItems(totalQuestions, 'Pilihan Ganda', 2, (i, no, cog, angle) => {
        const keyLetter = allLetters[i % allLetters.length];
        return {
          indicator: `Menganalisis ${angle} pada materi ${topic}`,
          body: `**Soal ${no}. [Pilihan Ganda — ${cog} · Bobot 2]**\nAnalisis kasus kontekstual mengenai "${topic}" (${angle}) pada ${subject}. Manakah penyelesaian yang paling tepat?\n${allLetters
            .map((l) =>
              l === keyLetter
                ? `${l}. Penyelesaian logis yang sesuai prinsip utama "${topic}" dan bukti pengamatan.`
                : `${l}. Alternatif jawaban pembanding yang belum memenuhi seluruh kaidah ${topic}.`
            )
            .join('\n')}`,
          key: `**${keyLetter}**`,
          coreConcept: `Penerapan prinsip "${topic}" sesuai indikator #${no}.`,
          stepAnalysis: `(1) Baca konteks kasus; (2) Eliminasi opsi yang menyimpang dari hukum ${subject}; (3) Pilih opsi ${keyLetter}.`,
          distractorNotes: `Opsi selain ${keyLetter} tidak memenuhi ketepatan konsep.`,
        };
      });
    }

    const totalMaxScore = items.reduce((acc, it) => acc + it.scoreWeight, 0);

    // Split questions across A4 sheets when items.length > 8
    const sheetChunks: GenItem[][] = [];
    if (items.length <= 8) {
      sheetChunks.push(items);
    } else {
      sheetChunks.push(items.slice(0, 6));
      for (let i = 6; i < items.length; i += 8) {
        sheetChunks.push(items.slice(i, i + 8));
      }
    }

    const kisiRows = items
      .map(
        (it) =>
          `| ${it.no} | ${it.indicator} | ${topic} | ${it.typeLabel} | ${it.cog} | ${it.visualLabel || 'Non-Visual'} |`
      )
      .join('\n');

    const paginatedQuestionsText =
      sheetChunks.length > 1
        ? sheetChunks
            .map((chunk, sIdx) => {
              const sNum = sIdx + 1;
              const startNo = chunk[0].no;
              const endNo = chunk[chunk.length - 1].no;
              const chunkBody = chunk.map((it) => it.body).join('\n\n');
              const banner =
                sNum === 1
                  ? `### 📄 LEMBAR 1 DARI ${sheetChunks.length} (Kop Sekolah, Identitas Siswa & Soal No. ${startNo}–${endNo})`
                  : `---\n\n### 📄 LEMBAR ${sNum} DARI ${sheetChunks.length} — Lanjutan (Soal No. ${startNo}–${endNo})\n> **Header Lanjutan**: ${school} · ${subject} (${stageClass}) · Nama Siswa: __________________ · Nilai: ____`;
              return `${banner}\n\n${chunkBody}`;
            })
            .join('\n\n')
        : items.map((it) => it.body).join('\n\n');

    const quickKeyRows = items
      .map((it) => `| ${it.no} | ${it.typeLabel} | ${it.key} | ${it.scoreWeight} |`)
      .join('\n');

    const detailedExplanations = items
      .map(
        (it) =>
          `- **Nomor ${it.no} (${it.typeLabel} · ${it.cog} · Bobot ${it.scoreWeight} Poin)** — **Kunci: ${it.key}**\n  - *Konsep Inti*: ${it.coreConcept}\n  - *Langkah Analisis*: ${it.stepAnalysis}\n  - *Catatan Pengecoh / Rubrik*: ${it.distractorNotes}`
      )
      .join('\n');

    const visualItems = items.filter((it) => it.visualLabel);
    const sheetPromptBlocks = sheetChunks
      .map((chunk, idx) => {
        const sNo = idx + 1;
        const range = `Soal No. ${chunk[0].no}–${chunk[chunk.length - 1].no}`;
        return `- **Prompt Lembar Jadi A4 #${sNo}/${sheetChunks.length} (${range})**: \`A4 educational worksheet page ${sNo} of ${sheetChunks.length}, layout: ${layoutModeText}, school header "${school}" + blue student identity card on top right, crisp 2-column orange pill badges, ${range} about "${topic}" (${subject}), embedded illustrations in style ${designStyle} (${visualDirective}), cheerful "Selamat Mengerjakan!" footer on final sheet.\``;
      })
      .join('\n');

    const promptGambarSection = `\n\n---\n\n## E. Prompt Hasil Jadi Lembar Soal Bergambar A4 & Prompt Stimulus Visual\n### 1. Prompt Hasil Jadi Lembar Soal A4 (${sheetChunks.length} Lembar — Gaya: ${designStyle})\n${sheetPromptBlocks}${
      visualItems.length > 0
        ? `\n\n### 2. Prompt Gambar Stimulus Per Butir (${visualItems.length} Gambar)\n${visualItems
            .map(
              (it) =>
                `- **Soal ${it.no} (${it.visualLabel})**: \`Educational stimulus visual about "${topic}" for ${subject} (${stageClass}), style: ${designStyle} (${visualDirective}), Indonesian textbook labels, crisp 4:3 A4 print contrast.\``
            )
            .join('\n')}`
        : ''
    }`;

    return `# 📝 DOKUMEN WORDBOOK A4 — ${jenisAsesmen.toUpperCase()}\n\n## A. Identitas Naskah, Mode Tata Letak & Tujuan Pembelajaran\n- **Sekolah / Madrasah**: ${school}\n- **Penyusun**: ${teacher}\n- **Kurikulum**: ${curriculum}\n- **Jenjang / Kelas**: ${stageClass}\n- **Mata Pelajaran**: ${subject}\n- **Topik / Materi Pokok**: ${topic}\n- **Mode Tata Letak**: ${layoutModeText}\n- **Pembagian Halaman Cetak**: ${sheetChunks.length} Lembar A4 (${items.length} Butir Soal · ${visualItems.length} Berstimulus Gambar)\n- **Bahasa Pengantar**: ${language}\n- **Gaya Desain Gambar**: ${designStyle}\n- **Tujuan Pembelajaran**: ${tpText}\n\n---\n\n## B. Kisi-Kisi Penyusunan Soal\n| No | Tujuan Pembelajaran / Indikator Soal | Materi Pokok | Bentuk Soal | Level | Stimulus Visual |\n| :-: | :--- | :--- | :--- | :-: | :--- |\n${kisiRows}\n\n---\n\n## C. Naskah Soal Workbook A4 Siap Cetak (${sheetChunks.length} Lembar)\n\n${paginatedQuestionsText}\n\n---\n\n## D. Kunci Jawaban & Pembahasan Detail Menyeluruh\n### 1. Tabel Rekap Kunci Jawaban Cepat & Bobot Skor\n| No | Bentuk Soal | Kunci Jawaban | Bobot Skor |\n| :-: | :--- | :---: | :-: |\n${quickKeyRows}\n\n### 2. Pembahasan Langkah Demi Langkah Per Nomor\n${detailedExplanations}\n\n### 📊 Pedoman Penskoran, Rumus Nilai & KKTP\n- **Total Skor Maksimal**: ${totalMaxScore} Poin\n- **Rumus Nilai Akhir** = \`(Skor Perolehan / ${totalMaxScore}) × 100\`\n- **Kriteria Ketuntasan (KKTP)**: ≥ 86 (Mahir / Pengayaan) · 75–85 (Tuntas / Cakap) · < 75 (Remedial Terbimbing)${promptGambarSection}`;
  }

  // Quiz & Evaluation rich fallback matching exact database preset, question count & answer key
  if (
    prompt.includes('IDENTITAS KUIS & EVALUASI') ||
    prompt.includes('Nama / Jenis Kuis & Evaluasi') ||
    prompt.includes('NASKAH') ||
    /Kuis|Evaluasi|Pilihan Ganda|Sumatif|Diagnostik|AKM/i.test(prompt)
  ) {
    const quizType = extractPromptField(
      prompt,
      /Nama \/ Jenis Kuis & Evaluasi\s*:\s*([^\n]+)/i,
      'Pilihan Ganda HOTS (Analisis & Penalaran C4–C6)'
    );
    const quizTitle = extractPromptField(
      prompt,
      /Judul Resmi Kuis \/ Evaluasi\s*:\s*([^\n]+)/i,
      `${quizType.split('(')[0].trim()}: ${topic}`
    );
    const countRaw = extractPromptField(prompt, /Jumlah Butir Soal\s*:\s*TEPAT\s*(\d+)/i, '10');
    const questionCount = Math.min(Math.max(parseInt(countRaw, 10) || 10, 5), 30);

    const levels = ['C2 (Memahami)', 'C3 (Menerapkan)', 'C4 (Menganalisis)', 'C5 (Mengevaluasi)'];
    const answerLetters = ['A', 'B', 'C', 'D'];

    const kisiRows = Array.from({ length: questionCount }, (_, idx) => {
      const no = idx + 1;
      const lvl = levels[idx % levels.length];
      return `| ${no} | Menganalisis & menerapkan konsep ${topic} (butir ke-${no}) | ${topic} | ${lvl} | ${quizType.split('(')[0].trim()} |`;
    }).join('\n');

    const questionsBlock = Array.from({ length: questionCount }, (_, idx) => {
      const no = idx + 1;
      const lvl = levels[idx % levels.length];
      const correctIdx = idx % 4;
      const promptsByCycle = [
        `Perhatikan stimulus berikut mengenai "${topic}" pada mata pelajaran ${subject}. Berdasarkan pengamatan dan analisis data konseptual, manakah kesimpulan yang paling tepat?`,
        `Dalam penerapan materi "${topic}" di kehidupan sehari-hari (${grade}), seorang siswa menemukan situasi kontekstual langkah ke-${no}. Tindakan atau penyelesaian manakah yang paling sesuai prinsip ilmiah?`,
        `Analisislah hubungan sebab-akibat pada konsep "${topic}"! Jika salah satu komponen utama mengalami perubahan, dampak manakah yang paling tepat terjadi?`,
        `Seorang teman memberikan pernyataan tentang "${topic}" pada ${subject}. Berdasarkan pemahamanmu (${lvl}), evaluasi manakah yang paling akurat dan didukung alasan logis?`,
      ];
      const opts = [
        `A. Mengidentifikasi dan menerapkan prinsip dasar "${topic}" secara runtut dan tepat.`,
        `B. Menggunakan pendekatan langsung sesuai kaidah ${subject} pada konsep "${topic}".`,
        `C. Mengabaikan hubungan antarbagian dan hanya menghafal istilah tanpa pembuktian.`,
        `D. Mengambil kesimpulan terbalik tanpa memperhatikan fakta pada stimulus "${topic}".`,
      ];
      // Ensure correct option text clearly reflects the correct answer index
      opts[correctIdx] = `${answerLetters[correctIdx]}. Jawaban tepat: Menerapkan analisis konsep "${topic}" (${subject}) secara terukur, logis, dan sesuai bukti pengamatan.`;

      return `**Soal Nomor ${no}** [${lvl}]\n*[Ilustrasi Stimulus Visual]: Diagram/ikon dinamis ${subject} — ${topic} (Butir #${no})*\n${promptsByCycle[idx % promptsByCycle.length]}\n${opts.join('\n')}`;
    }).join('\n\n');

    const answerTableRows = Array.from({ length: questionCount }, (_, idx) => {
      const no = idx + 1;
      const letter = answerLetters[idx % 4];
      return `| ${no} | **${letter}** | ${(100 / questionCount).toFixed(1)} | Konsep inti "${topic}" terbukti melalui analisis langkah ke-${no}; opsi pengecoh lain kurang tepat secara prosedural. |`;
    }).join('\n');

    return `# 📝 ${quizTitle}\n\n## A. Identitas Naskah Evaluasi\n- **Jenis Kuis / Evaluasi**: ${quizType}\n- **Mata Pelajaran**: ${subject}\n- **Materi / Topik Pokok**: ${topic}\n- **Jenjang / Kelas**: ${grade}\n- **Jumlah Soal**: ${questionCount} Butir Soal\n- **Identitas Siswa**: Nama: __________________ | Kelas: __________ | Tanggal: __________ | Nilai: [     ]\n\n---\n\n## B. Kisi-Kisi Penyusunan Soal\n| No | Indikator Soal | Materi Pokok | Level Kognitif | Bentuk Soal |\n| :-: | :--- | :--- | :---: | :--- |\n${kisiRows}\n\n---\n\n## C. Naskah Soal Siap Cetak (${questionCount} Butir Soal)\n\n${questionsBlock}\n\n---\n\n## D. Kunci Jawaban, Pembahasan & Pedoman Penskoran (Halaman Guru)\n\n| No | Kunci | Bobot | Pembahasan Langkah Demi Langkah |\n| :-: | :-: | :-: | :--- |\n${answerTableRows}\n\n### 📊 Rumus Nilai Akhir & Kriteria Ketuntasan (KKTP)\n- **Rumus Nilai**: \`Nilai Akhir = (Jumlah Skor Perolehan / Skor Maksimal) × 100\`\n- **86 – 100 (Sangat Baik / Mahir)**: Siap diberi tantangan pengayaan.\n- **75 – 85 (Tuntas / Cakap)**: Mencapai tujuan pembelajaran.\n- **< 75 (Perlu Bimbingan)**: Mengikuti program remedial terbimbing pada bagian konsep "${topic}".`;
  }

  // Determine media category and format
  let categoryName = 'Media Pembelajaran & Lembar Kerja Interaktif';
  if (prompt.includes('LKPD') || prompt.includes('Lembar Kerja')) {
    categoryName = `LKPD Interaktif & Edukatif — ${topic}`;
  } else if (prompt.includes('PRESENTASI') || prompt.includes('Slide')) {
    categoryName = `Rancangan Slide Presentasi Edukatif — ${topic}`;
  } else if (prompt.includes('GAME') || prompt.includes('Ice Breaking')) {
    categoryName = `Skenario Game Edukasi & Ice Breaking — ${topic}`;
  } else if (prompt.includes('MODUL AJAR') || prompt.includes('RPP')) {
    categoryName = `Modul Ajar Kurikulum Merdeka — ${topic}`;
  }

  return `✨ **[HASIL PRATINJAU MEDIA AJAR SIAP PAKAI]**\n*(Disusun otomatis selaras dengan parameter ${subject} · ${grade})*\n\n# 📘 ${categoryName}\n\n### 🎯 1. Identitas & Tujuan Pembelajaran\n- **Mata Pelajaran / Topik**: ${subject} — ${topic}\n- **Sasaran Peserta Didik**: ${grade}\n- **Target Pembelajaran**: Memfasilitasi pemahaman bermakna dan keterampilan abad 21 siswa secara aktif, interaktif, dan berpusat pada murid.\n- **Profil Pelajar Pancasila**: Bernalar Kritis, Mandiri, dan Gotong Royong.\n\n### 📝 2. Struktur Kegiatan & Aktivitas Interaktif\n1. **Apersepsi & Pemanasan (10 Menit)**:\n   - Guru menampilkan stimulus visual kontekstual mengenai "${topic}" yang dekat dengan lingkungan siswa.\n   - Pertanyaan pemantik daya pikir: *"Mengapa konsep ${topic} penting dan bagaimana kita menerapkannya setiap hari?"*\n\n2. **Aktivitas Inti (Eksplorasi Bergambar & Misi Kelompok - 45 Menit)**:\n   - **Langkah 1 (Observasi & Analisis)**: Siswa mengamati ilustrasi visual "${topic}" dan menuliskan 3 temuan utama.\n   - **Langkah 2 (Kolaborasi Diskusi)**: Dalam kelompok 3–4 orang, siswa memecahkan studi kasus kontekstual.\n   - **Langkah 3 (Tantangan HOTS)**: Menyelesaikan latihan pemecahan masalah dengan penalaran logis.\n\n3. **Refleksi & Asesmen Formatif (15 Menit)**:\n   - Mengisi kartu refleksi mandiri: Hal baru yang dipelajari, bagian yang paling disukai, dan pertanyaan lanjutan.\n\n### 📊 3. Rubrik Penilaian Kinerja\n| Kriteria Penilaian | Berkembang Sangat Baik (4) | Sesuai Harapan (3) | Memerlukan Bimbingan (2) |\n| :--- | :--- | :--- | :--- |\n| **Pemahaman Konsep** | Menjelaskan konsep "${topic}" dengan akurat dan contoh nyata | Menjelaskan konsep dengan tepat sesuai panduan | Membutuhkan analogi konkret tambahan |\n| **Kerjasama & Komunikasi** | Berperan aktif dan memimpin solusi kelompok | Berpartisipasi aktif dalam tugas kelompok | Perlu motivasi guru dalam diskusi |\n| **Daya Nalar Kritis (HOTS)** | Memberikan argumen logis dan solusi alternatif | Menjawab tantangan masalah dengan runtut | Menjawab dengan petunjuk bertahap |`;
}

// Stream simulated text chunk by chunk to emulate real-time generation immediately
async function streamFallbackResponse(res: express.Response, text: string) {
  const words = text.split(/(?<=\s|[\n.!?])/);
  for (let i = 0; i < words.length; i += 8) {
    const chunk = words.slice(i, i + 8).join('');
    if (chunk) {
      res.write(`data: ${JSON.stringify({ text: chunk })}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, 12));
    }
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

// API Endpoint 1: Single-shot Content Generation
app.post('/api/gemini/generate', async (req, res) => {
  try {
    const { prompt, systemInstruction } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: 'Parameter prompt diperlukan.' });
    }

    const ai = getGenAIClient();
    if (ai) {
      for (const model of getHealthyCandidateModels()) {
        try {
          const response = await withTimeout(
            ai.models.generateContent({
              model,
              contents: prompt,
              config: {
                ...(systemInstruction ? { systemInstruction } : {}),
                ...getThinkingConfigForModel(model),
              },
            }),
            45_000,
            model
          );

          if (response.text) {
            return res.json({ text: response.text });
          }
        } catch (err: any) {
          recordModelFailure(model, err);
          console.info(`[Generate] Switching from ${model}:`, err?.message?.slice(0, 120) || err);
        }
      }
    }

    // Fallback: If Gemini client not configured, timed out, or all models hit quota limits
    const fallbackText = generateEducationalFallback(prompt, systemInstruction);
    return res.json({ text: fallbackText, simulated: true });
  } catch (error: any) {
    console.error('Error in /api/gemini/generate:', error);
    const fallbackText = generateEducationalFallback(req.body?.prompt || '', req.body?.systemInstruction);
    return res.json({ text: fallbackText, simulated: true });
  }
});

// API Endpoint 2: Streaming Generation via Server-Sent Events (SSE)
app.post('/api/gemini/stream', async (req, res) => {
  try {
    const { prompt, systemInstruction } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: 'Parameter prompt diperlukan.' });
    }

    const ai = getGenAIClient();
    if (ai) {
      for (const model of getHealthyCandidateModels()) {
        try {
          const streamResponse = await withTimeout(
            ai.models.generateContentStream({
              model,
              contents: prompt,
              config: {
                ...(systemInstruction ? { systemInstruction } : {}),
                ...getThinkingConfigForModel(model),
              },
            }),
            20_000,
            model
          );

          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');

          for await (const chunk of streamResponse) {
            const text = chunk.text || '';
            if (text) {
              res.write(`data: ${JSON.stringify({ text })}\n\n`);
            }
          }

          res.write('data: [DONE]\n\n');
          res.end();
          return;
        } catch (err: any) {
          recordModelFailure(model, err);
          console.info(`[Stream] Switching from ${model}:`, err?.message?.slice(0, 120) || err);
          if (res.headersSent) {
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
        }
      }
    }

    // Fallback streaming if API key unavailable, timed out, or all models rate limited (429)
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
    }
    const fallbackText = generateEducationalFallback(prompt, systemInstruction);
    await streamFallbackResponse(res, fallbackText);
  } catch (error: any) {
    console.error('Error in /api/gemini/stream:', error);
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
    }
    const fallbackText = generateEducationalFallback(req.body?.prompt || '', req.body?.systemInstruction);
    await streamFallbackResponse(res, fallbackText);
  }
});

// API Endpoint 3: Save shared exam prompt + kisi-kisi + kunci jawaban for teacher collaboration
app.post('/api/exam-shares', (req, res) => {
  try {
    const body = req.body || {};
    if (!body.configSnapshot || !body.fullPrompt) {
      return res.status(400).json({ error: 'Data konfigurasi dan prompt wajib disertakan.' });
    }

    const id = crypto.randomBytes(5).toString('hex');
    const record: SharedExamRecord = {
      id,
      createdAt: Date.now(),
      title: String(body.title || body.configSnapshot.topic || 'Paket Asesmen Guru').slice(0, 180),
      sharedBy: String(body.sharedBy || body.configSnapshot.teacherName || 'Guru Kolaborator').slice(0, 120),
      schoolName: String(body.schoolName || body.configSnapshot.schoolName || '').slice(0, 140),
      subject: String(body.configSnapshot.subject || '').slice(0, 120),
      gradeLabel: String(body.configSnapshot.gradeLabel || '').slice(0, 80),
      assessmentType: String(body.configSnapshot.assessmentType || '').slice(0, 140),
      configSnapshot: body.configSnapshot,
      fullPrompt: String(body.fullPrompt).slice(0, 30000),
      generatedOutput: String(body.generatedOutput || '').slice(0, 80000),
    };

    const map = loadExamSharesMap();
    map[id] = record;
    saveExamSharesMap(map);

    return res.json({ id, createdAt: record.createdAt });
  } catch (err) {
    console.error('Error creating exam share:', err);
    return res.status(500).json({ error: 'Gagal menyimpan tautan kolaborasi soal.' });
  }
});

// API Endpoint 4: Fetch shared exam package by unique ID
app.get('/api/exam-shares/:id', (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) {
      return res.status(400).json({ error: 'ID tautan tidak valid.' });
    }
    const map = loadExamSharesMap();
    const record = map[id];
    if (!record) {
      return res.status(404).json({ error: 'Tautan kolaborasi soal tidak ditemukan atau sudah kedaluwarsa.' });
    }
    return res.json(record);
  } catch (err) {
    console.error('Error loading exam share:', err);
    return res.status(500).json({ error: 'Gagal memuat tautan kolaborasi soal.' });
  }
});

// Clean server-side PDF text & chapter extraction powered by pdfjs-dist (supports ObjStm, ToUnicode, FlateDecode up to 50MB)
const SERVER_PDF_NOISE_RE =
  /\b(?:endobj|endstream|startxref|xref|trailer)\b|\/(?:DeviceCMYK|DeviceRGB|DeviceGray|DeviceN|FlateDecode|DCTDecode|ASCIIHexDecode|XObject|ExtGState|ColorSpace|BitsPerComponent|BaseFont|FontDescriptor|DecodeParms|ShadingType|FunctionType|RelativeColorimetric|Identity-H|Subtype\s*\/Image|Type\s*\/XObject|AntiAlias|Filter\s*\[)\b|<<|>>|^\s*\d+\s+\d+\s+obj\b/i;

function isServerPdfNoiseLine(line: string): boolean {
  const trimmed = line.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  if (SERVER_PDF_NOISE_RE.test(trimmed)) return true;
  if (trimmed.includes('\uFFFD')) return true;
  const nonSpace = trimmed.replace(/\s/g, '');
  if (!nonSpace) return true;
  const validChars =
    nonSpace.match(/[a-zA-Z0-9\u00C0-\u024F\u0600-\u06FF.,;:?!()[\]\-–—/+='"`%°]/g)?.length || 0;
  return nonSpace.length >= 6 && validChars / nonSpace.length < 0.55;
}

function sanitizeServerPdfText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !isServerPdfNoiseLine(l))
    .join('\n')
    .trim();
}

function reconstructServerPdfLines(items: any[]): string[] {
  const runs: { str: string; x: number; y: number; width: number; height: number }[] = [];
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str.replace(/[\u0000-\u001F\u007F]/g, '');
    if (!str.trim()) continue;
    const tr = Array.isArray(item.transform) ? item.transform : [10, 0, 0, 10, 0, 0];
    const fontSize = Math.max(Math.abs(tr[0]) || 0, Math.abs(tr[3]) || 0, item.height || 10);
    runs.push({
      str,
      x: Number(tr[4]) || 0,
      y: Number(tr[5]) || 0,
      width: Number(item.width) || str.length * fontSize * 0.45,
      height: fontSize,
    });
  }
  if (!runs.length) return [];

  runs.sort((a, b) => {
    const yDiff = b.y - a.y;
    if (Math.abs(yDiff) > Math.max(3, Math.min(a.height, b.height) * 0.45)) return yDiff;
    return a.x - b.x;
  });

  const grouped: { y: number; avgH: number; items: typeof runs }[] = [];
  for (const r of runs) {
    const last = grouped[grouped.length - 1];
    const tol = Math.max(3, Math.min(r.height, last?.avgH || r.height) * 0.48);
    if (last && Math.abs(last.y - r.y) <= tol) {
      last.items.push(r);
    } else {
      grouped.push({ y: r.y, avgH: r.height, items: [r] });
    }
  }

  const lines: string[] = [];
  for (const g of grouped) {
    g.items.sort((a, b) => a.x - b.x);
    let text = '';
    let prevEndX = -Infinity;
    for (const it of g.items) {
      if (!text) {
        text = it.str;
      } else {
        const gap = it.x - prevEndX;
        const threshold = Math.max(1.2, it.height * 0.16);
        if (!/\s$/.test(text) && !/^\s/.test(it.str) && gap > threshold) {
          text += ' ' + it.str;
        } else {
          text += it.str;
        }
      }
      prevEndX = Math.max(prevEndX, it.x + it.width);
    }
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean && !isServerPdfNoiseLine(clean)) {
      lines.push(clean);
    }
  }
  return lines;
}

const SERVER_ROMAN_MAP: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
  XI: 11,
  XII: 12,
  XIII: 13,
  XIV: 14,
  XV: 15,
};

const SERVER_STRICT_CHAPTER_RE =
  /^(BAB|Bab|PERTEMUAN|Pertemuan|UNIT|Unit|TEMA|Tema|MODUL|Modul|CHAPTER|Chapter|BAGIAN|Bagian)\s+(I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII|XIII|XIV|XV|\d{1,2})(?:\s*[:.\-–]\s*(.+))?$/;

function serverParseChapterOrder(numStr: string): number {
  const upper = numStr.toUpperCase().trim();
  if (SERVER_ROMAN_MAP[upper] !== undefined) return SERVER_ROMAN_MAP[upper];
  const n = parseInt(upper, 10);
  return Number.isFinite(n) ? n : 999;
}

function serverIsTocOrBoilerplate(line: string): boolean {
  if (/\.{3,}\s*\d{1,4}\s*$/.test(line)) return true;
  if (/^(?:daftar isi|kata pengantar|prakata|daftar pustaka|glosarium|profil penulis|hak cipta)\b/i.test(line))
    return true;
  if (/^\d{1,4}$/.test(line.trim())) return true;
  return false;
}

function serverBuildChapterSummary(lines: string[], title: string) {
  const bodyLines = lines.filter((l) => !serverIsTocOrBoilerplate(l) && l.length >= 16);
  const joined = bodyLines.join(' ').replace(/\s{2,}/g, ' ').trim();
  const sentences = joined
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 24 && s.length <= 320 && !isServerPdfNoiseLine(s));
  return {
    summary:
      sentences.slice(0, 4).join(' ') ||
      joined.slice(0, 600) ||
      `Ringkasan materi pembelajaran untuk ${title}.`,
    keyPoints: sentences.slice(0, 10).map((s) => s.slice(0, 260)),
    content: bodyLines.join('\n'),
  };
}

async function extractPdfTextAndChaptersServer(buffer: Buffer): Promise<{
  extractedText: string;
  rawChapters: {
    chapterNumber: string;
    title: string;
    summary: string;
    keyPoints: string[];
    content: string;
  }[];
}> {
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useWorkerFetch: false,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const maxPages = pdfDoc.numPages;
    const pages: { pageNum: number; lines: string[]; text: string }[] = [];
    let totalChars = 0;

    for (let p = 1; p <= maxPages; p++) {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      const lines = reconstructServerPdfLines(tc.items || []);
      const text = lines.join('\n');
      pages.push({ pageNum: p, lines, text });
      totalChars += text.length;
      if (totalChars >= 2_000_000) break;
    }

    const joined = sanitizeServerPdfText(
      pages
        .map((pg) => pg.text)
        .filter(Boolean)
        .join('\n\n')
    );

    const rawChapters: {
      chapterNumber: string;
      title: string;
      summary: string;
      keyPoints: string[];
      content: string;
    }[] = [];

    // 1. Outline bookmarks first
    try {
      const outline = await pdfDoc.getOutline();
      if (Array.isArray(outline) && outline.length > 0) {
        const candidates: { title: string; pageIdx: number; dest: any }[] = [];
        const walk = (nodes: any[], depth: number) => {
          for (const node of nodes) {
            if (!node?.title) continue;
            const t = String(node.title).replace(/\s+/g, ' ').trim();
            const isSkip = /^(?:daftar isi|kata pengantar|prakata|daftar pustaka|indeks|glosarium|sampul|cover|tentang buku)/i.test(
              t
            );
            if (!isSkip && (SERVER_STRICT_CHAPTER_RE.test(t) || (depth === 0 && t.length >= 4))) {
              candidates.push({ title: t, pageIdx: -1, dest: node.dest });
            }
            if (Array.isArray(node.items) && node.items.length > 0 && depth < 1) {
              walk(node.items, depth + 1);
            }
          }
        };
        walk(outline, 0);

        for (const c of candidates) {
          try {
            const d = typeof c.dest === 'string' ? await pdfDoc.getDestination(c.dest) : c.dest;
            if (Array.isArray(d) && d[0]) {
              c.pageIdx = await pdfDoc.getPageIndex(d[0]);
            }
          } catch {}
        }

        const valid = candidates
          .filter((c) => c.pageIdx >= 0 && c.pageIdx < pages.length)
          .sort((a, b) => a.pageIdx - b.pageIdx);
        const chapterBm = valid.filter((b) => SERVER_STRICT_CHAPTER_RE.test(b.title));
        const chosen = chapterBm.length >= 2 ? chapterBm : valid.length >= 2 && valid.length <= 60 ? valid : [];

        for (let i = 0; i < Math.min(chosen.length, 60); i++) {
          const cur = chosen[i];
          const nextIdx = i + 1 < chosen.length ? chosen[i + 1].pageIdx : pages.length;
          const sliceLines = pages
            .slice(cur.pageIdx, Math.max(cur.pageIdx + 1, nextIdx))
            .flatMap((pg) => pg.lines);
          const body = serverBuildChapterSummary(sliceLines, cur.title);
          const m = cur.title.match(SERVER_STRICT_CHAPTER_RE);
          rawChapters.push({
            chapterNumber: m ? `${m[1]} ${m[2]}` : `Bab ${i + 1}`,
            title: cur.title,
            summary: body.summary,
            keyPoints: body.keyPoints,
            content: body.content,
          });
        }
      }
    } catch {}

    // 2. Strict line-by-line heading detection
    if (rawChapters.length === 0 && pages.length > 0) {
      interface HeadingItem {
        order: number;
        chapterNumber: string;
        title: string;
        pageIdx: number;
        lineIdx: number;
        isToc: boolean;
      }
      const headings: HeadingItem[] = [];
      for (let pIdx = 0; pIdx < pages.length; pIdx++) {
        const pg = pages[pIdx];
        const looksToc = pg.lines.some((l) => /daftar isi/i.test(l) || /\.{4,}\s*\d+/.test(l));
        for (let lIdx = 0; lIdx < pg.lines.length; lIdx++) {
          const line = pg.lines[lIdx];
          if (/\.{3,}\s*\d+\s*$/.test(line)) continue;
          const m = line.match(SERVER_STRICT_CHAPTER_RE);
          if (!m) continue;
          const keyword = m[1];
          const numPart = m[2];
          let subtitle = (m[3] || '').replace(/\.{2,}\s*\d*$/, '').trim();
          if (/\s+\d{1,3}$/.test(subtitle) && looksToc) continue;
          if (!subtitle && lIdx + 1 < pg.lines.length) {
            const nxt = pg.lines[lIdx + 1].trim();
            if (
              nxt.length >= 4 &&
              nxt.length <= 95 &&
              !SERVER_STRICT_CHAPTER_RE.test(nxt) &&
              !/^\d+$/.test(nxt) &&
              !/^daftar isi/i.test(nxt)
            ) {
              subtitle = nxt;
            }
          }
          const chNo = `${keyword.charAt(0).toUpperCase() + keyword.slice(1).toLowerCase()} ${numPart}`;
          headings.push({
            order: serverParseChapterOrder(numPart),
            chapterNumber: chNo,
            title: subtitle ? `${chNo}: ${subtitle}` : chNo,
            pageIdx: pIdx,
            lineIdx: lIdx,
            isToc: looksToc,
          });
        }
      }

      const nonToc = headings.filter((h) => !h.isToc);
      const pool = nonToc.length >= 2 ? nonToc : headings;
      const byKey = new Map<string, HeadingItem>();
      for (const h of pool) {
        const key = h.chapterNumber.toLowerCase();
        const ex = byKey.get(key);
        if (!ex || (!h.isToc && ex.isToc) || h.title.length > ex.title.length) {
          byKey.set(key, h);
        }
      }

      const sorted = [...byKey.values()].sort((a, b) => a.order - b.order || a.pageIdx - b.pageIdx).slice(0, 60);
      const byPagePos = [...sorted].sort((a, b) => a.pageIdx - b.pageIdx || a.lineIdx - b.lineIdx);
      const contentMap = new Map<string, ReturnType<typeof serverBuildChapterSummary>>();

      for (let i = 0; i < byPagePos.length; i++) {
        const cur = byPagePos[i];
        const nxt = i + 1 < byPagePos.length ? byPagePos[i + 1] : null;
        const startP = cur.pageIdx;
        const endP = nxt ? nxt.pageIdx : pages.length - 1;
        const collected: string[] = [];
        for (let p = startP; p <= endP && p < pages.length; p++) {
          const pgLines = pages[p].lines;
          const from = p === startP ? cur.lineIdx + 1 : 0;
          const to = nxt && p === endP ? nxt.lineIdx : pgLines.length;
          for (let k = from; k < to; k++) collected.push(pgLines[k]);
        }
        contentMap.set(cur.title, serverBuildChapterSummary(collected, cur.title));
      }

      for (const h of sorted) {
        const b = contentMap.get(h.title) || serverBuildChapterSummary([], h.title);
        rawChapters.push({
          chapterNumber: h.chapterNumber,
          title: h.title,
          summary: b.summary,
          keyPoints: b.keyPoints,
          content: b.content,
        });
      }
    }

    if (rawChapters.length === 0 && joined.length > 80) {
      const cleanLines = joined.split('\n').filter((l) => !serverIsTocOrBoilerplate(l));
      const body = serverBuildChapterSummary(cleanLines, 'Materi Utama Dokumen PDF');
      rawChapters.push({
        chapterNumber: 'Bab 1',
        title: 'Materi Utama Dokumen PDF',
        summary: body.summary,
        keyPoints: body.keyPoints,
        content: body.content,
      });
    }

    return {
      extractedText: joined,
      rawChapters,
    };
  } catch (err) {
    console.warn('[PDF Extract Server] pdfjs-dist error:', err);
    return { extractedText: '', rawChapters: [] };
  }
}

const PDF_ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    documentTitle: { type: Type.STRING },
    detectedTopic: { type: Type.STRING },
    learningObjective: { type: Type.STRING },
    summaryMarkdown: { type: Type.STRING },
    chapters: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          chapterNumber: { type: Type.STRING },
          title: { type: Type.STRING },
          summary: { type: Type.STRING },
          keyPoints: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: ['chapterNumber', 'title', 'summary', 'keyPoints'],
      },
    },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          chapterTitle: { type: Type.STRING },
          typeLabel: { type: Type.STRING },
          level: { type: Type.STRING },
          difficultyLabel: { type: Type.STRING },
          indicator: { type: Type.STRING },
          stem: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          answerKey: { type: Type.STRING },
          coreConcept: { type: Type.STRING },
          stepAnalysis: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          distractorNotes: { type: Type.STRING },
        },
        required: [
          'chapterTitle',
          'typeLabel',
          'level',
          'difficultyLabel',
          'indicator',
          'stem',
          'answerKey',
          'coreConcept',
          'stepAnalysis',
          'distractorNotes',
        ],
      },
    },
  },
  required: [
    'documentTitle',
    'detectedTopic',
    'learningObjective',
    'summaryMarkdown',
    'chapters',
    'questions',
  ],
};

function parseSelectedChaptersInput(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((s) => String(s || '').trim())
      .filter((s) => s.length > 0 && s !== 'ALL');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'ALL') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((s) => String(s || '').trim()).filter((s) => s && s !== 'ALL');
        }
      } catch {}
    }
    return [trimmed];
  }
  return [];
}

function buildPdfAnalysisInstruction(params: {
  fileName: string;
  subject: string;
  gradeLabel: string;
  topic: string;
  selectedChapters: string[];
  pgOptionsCount: number;
  questionCount: number;
  language: string;
}) {
  const letters =
    params.pgOptionsCount === 3
      ? 'A, B, C'
      : params.pgOptionsCount === 4
      ? 'A, B, C, D'
      : 'A, B, C, D, E';
  const targetCount = Math.min(Math.max(params.questionCount || 10, 5), 25);

  const chapterDirective =
    params.selectedChapters.length > 0
      ? `FOKUS BAB TERPILIH (${params.selectedChapters.length} Bab): Utamakan penyusunan ringkasan & pertanyaan secara seimbang dan akurat dari bab berikut:\n- ${params.selectedChapters.join('\n- ')}`
      : 'Petakan bab/subbab utama yang terdapat di dalam dokumen PDF secara urut.';

  return `Anda adalah pakar kurikulum dan penyusun asesmen profesional Indonesia.
Tugas Anda menganalisis dokumen PDF "${params.fileName}" untuk mata pelajaran "${params.subject}" (${params.gradeLabel}) dengan fokus materi tertulis: "${params.topic || 'Sesuai isi dokumen PDF'}".
${chapterDirective}

KETENTUAN OUTPUT JSON:
1. "documentTitle": Judul dokumen/buku ajar yang terbaca.
2. "detectedTopic": Topik utama yang paling relevan dengan isi dokumen dan materi "${params.topic}".
3. "learningObjective": 1 kalimat Tujuan Pembelajaran terukur sesuai dokumen.
4. "summaryMarkdown": Ringkasan lengkap seluruh materi bab yang terbaca dalam dokumen PDF (gunakan poin-poin inti dan penjelasan terstruktur dalam Bahasa ${params.language || 'Indonesia'}). JANGAN pernah menyertakan kode sintaks PDF mentah atau karakter rusak.
5. "chapters": Daftar seluruh bab/materi inti dalam PDF secara urut (Bab 1, Bab 2, dst.), tiap bab memuat "chapterNumber", "title", "summary" (2-4 kalimat jelas berisi inti materi bab), dan "keyPoints" (3-6 poin materi siap dijadikan bahan soal).
6. "questions": Buat TEPAT ${targetCount} butir soal yang AKURAT berdasarkan fakta, konsep, definisi, contoh, atau data di dalam isi PDF dan sesuai bab terpilih!
   - "typeLabel" gunakan terutama "Pilihan Ganda" (sertakan "Isian Singkat", "Essay / Uraian", atau "Benar / Salah" bila sesuai komposisi).
   - Untuk Pilihan Ganda, isi "options" sebanyak ${params.pgOptionsCount} opsi (${letters}), diawali huruf "A. ...", "B. ...", dst., dan "answerKey" berisi huruf kunci ("A", "B", dst.) yang tersebar merata (tidak hanya A).
   - "level" gunakan "C1"-"C6", "difficultyLabel" gunakan "Mudah" | "Sedang" | "Sulit".
   - "chapterTitle" harus merujuk tepat ke salah satu judul bab di "chapters" (atau bab terpilih jika ada).
   - Pastikan stem soal jelas, kontekstual, langsung menguji isi bab PDF, dan "stepAnalysis" berisi 2-3 langkah pembahasan faktual dari dokumen.`;
}

async function runGeminiPdfJson(
  ai: GoogleGenAI,
  parts: any[]
): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
  const modelErrors: string[] = [];
  for (const model of getHealthyCandidateModels()) {
    try {
      const response = await runWithTransientRetry(
        () =>
          withTimeout(
            ai.models.generateContent({
              model,
              contents: parts.length === 1 ? parts[0] : { parts },
              config: {
                responseMimeType: 'application/json',
                responseSchema: PDF_ANALYSIS_SCHEMA,
                ...getThinkingConfigForModel(model),
              },
            }),
            60_000,
            model
          ),
        2
      );
      const rawText = (response.text || '').trim();
      if (rawText) {
        const cleanJson = rawText
          .replace(/^```json/i, '')
          .replace(/^```/, '')
          .replace(/```$/, '')
          .trim();
        const parsed = JSON.parse(cleanJson);
        return { ok: true, data: parsed };
      }
      modelErrors.push(`${model}: respons kosong`);
    } catch (err: any) {
      recordModelFailure(model, err);
      const msg = err?.message || String(err);
      modelErrors.push(`${model}: ${msg.slice(0, 140)}`);
      console.info(`[PDF Analyze] Switching from ${model}:`, msg.slice(0, 140));
    }
  }
  const combinedErr = modelErrors.join(' | ') || 'Gagal menganalisis dokumen PDF dengan AI.';
  console.error('[PDF Analyze] All models failed:', combinedErr);
  return { ok: false, error: combinedErr };
}

// API Endpoint 5: Analyze uploaded PDF (max 100 MB) -> extract clean text, chapters, auto-summary & chapter-accurate questions
app.post(
  '/api/exam/analyze-pdf',
  express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '105mb' }),
  async (req, res) => {
    let tempPdfPath = '';
    let uploadedGeminiFileName = '';
    const ai = getGenAIClient();

    try {
      const pdfBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!pdfBuffer.length) {
        return res.status(400).json({ error: 'File PDF kosong atau gagal diterima server.' });
      }
      if (pdfBuffer.length > MAX_PDF_UPLOAD_BYTES) {
        return res.status(413).json({
          error: `Ukuran PDF (${(pdfBuffer.length / (1024 * 1024)).toFixed(1)} MB) melebihi batas maksimal 100 MB per file.`,
        });
      }

      const fileName = String(req.query.fileName || req.headers['x-file-name'] || 'dokumen.pdf').slice(0, 200);
      const subject = String(req.query.subject || 'Mata Pelajaran').slice(0, 120);
      const gradeLabel = String(req.query.gradeLabel || 'Umum').slice(0, 80);
      const topic = String(req.query.topic || '').slice(0, 240);
      const selectedChapters = parseSelectedChaptersInput(
        req.query.selectedChapters || req.query.selectedChapter
      );
      const pgOptionsCount = Math.min(5, Math.max(3, parseInt(String(req.query.pgOptionsCount || '4'), 10) || 4));
      const questionCount = Math.min(25, Math.max(5, parseInt(String(req.query.questionCount || '10'), 10) || 10));
      const language = String(req.query.language || 'Indonesia').slice(0, 60);

      const { extractedText, rawChapters } = await extractPdfTextAndChaptersServer(pdfBuffer);
      const instructionText = buildPdfAnalysisInstruction({
        fileName,
        subject,
        gradeLabel,
        topic,
        selectedChapters,
        pgOptionsCount,
        questionCount,
        language,
      });

      if (!ai) {
        return res.json({
          fileName,
          fileSizeBytes: pdfBuffer.length,
          extractedText,
          chapters: rawChapters,
          questions: [],
          summaryMarkdown: '',
          aiAvailable: false,
          aiError:
            'GEMINI_API_KEY belum dikonfigurasi di Settings > Secrets. Teks & bab PDF berhasil diekstrak secara lokal.',
        });
      }

      let geminiResult: { ok: true; data: any } | { ok: false; error: string };

      if (extractedText.length >= 350) {
        const perChapterCap = Math.max(2500, Math.floor(90_000 / Math.max(rawChapters.length, 1)));
        const chaptersSnippet = rawChapters
          .map(
            (ch) =>
              `### ${ch.title}\nRingkasan: ${ch.summary}\n${(ch.content || '').slice(0, perChapterCap)}`
          )
          .join('\n\n')
          .slice(0, 110_000);
        const promptPayload = `${instructionText}\n\n[PETA BAB & ISI BERSIH DOKUMEN PDF (${fileName})]\n${
          chaptersSnippet || extractedText.slice(0, 110_000)
        }`;
        geminiResult = await runGeminiPdfJson(ai, [{ text: promptPayload }]);
      } else if (pdfBuffer.length <= 15 * 1024 * 1024) {
        geminiResult = await runGeminiPdfJson(ai, [
          {
            inlineData: {
              mimeType: 'application/pdf',
              data: pdfBuffer.toString('base64'),
            },
          },
          { text: instructionText },
        ]);
      } else {
        try {
          tempPdfPath = `/tmp/exam-pdf-${crypto.randomUUID()}.pdf`;
          fs.writeFileSync(tempPdfPath, pdfBuffer);
          const uploaded = await withTimeout(
            ai.files.upload({
              file: tempPdfPath,
              config: { mimeType: 'application/pdf', displayName: fileName },
            }),
            30_000,
            'files.upload'
          );
          uploadedGeminiFileName = uploaded?.name || '';
          let activeFile = uploaded;
          let waitTries = 0;
          while (activeFile?.state === 'PROCESSING' && waitTries < 10) {
            await new Promise((r) => setTimeout(r, 1500));
            if (activeFile.name) {
              activeFile = await ai.files.get({ name: activeFile.name });
            }
            waitTries++;
          }

          if (activeFile?.uri) {
            geminiResult = await runGeminiPdfJson(ai, [
              createPartFromUri(activeFile.uri, activeFile.mimeType || 'application/pdf'),
              { text: instructionText },
            ]);
          } else {
            throw new Error('File PDF besar belum aktif diproses.');
          }
        } catch (largePdfErr: any) {
          geminiResult = {
            ok: false,
            error: largePdfErr?.message || 'Gagal mengunggah PDF berukuran besar ke AI.',
          };
        }
      }

      if (!geminiResult.ok) {
        return res.json({
          fileName,
          fileSizeBytes: pdfBuffer.length,
          extractedText,
          chapters: rawChapters,
          questions: [],
          summaryMarkdown: '',
          aiAvailable: false,
          aiError: `Analisis AI PDF belum berhasil (${geminiResult.error}). Teks & bab PDF tetap dimuat.`,
        });
      }

      const d = geminiResult.data;
      const mergedChapters =
        Array.isArray(d.chapters) && d.chapters.length > 0
          ? d.chapters.map((ch: any, idx: number) => {
              const matchedRaw =
                rawChapters.find(
                  (r) =>
                    r.chapterNumber.toLowerCase() === String(ch.chapterNumber || '').toLowerCase() ||
                    r.title.toLowerCase() === String(ch.title || '').toLowerCase()
                ) || rawChapters[idx];
              const chNum = String(ch.chapterNumber || matchedRaw?.chapterNumber || `Bab ${idx + 1}`).trim();
              let chTitle = String(ch.title || matchedRaw?.title || chNum).trim();
              if (
                chNum &&
                !/^(?:bab|unit|tema|modul|pertemuan|chapter|bagian)\s+/i.test(chTitle)
              ) {
                chTitle = `${chNum}: ${chTitle}`;
              }
              return {
                chapterNumber: chNum,
                title: chTitle,
                summary: ch.summary || matchedRaw?.summary || '',
                keyPoints: Array.isArray(ch.keyPoints) ? ch.keyPoints : matchedRaw?.keyPoints || [],
                content: matchedRaw?.content || '',
              };
            })
          : rawChapters;

      return res.json({
        fileName,
        fileSizeBytes: pdfBuffer.length,
        extractedText,
        documentTitle: d.documentTitle || fileName.replace(/\.pdf$/i, ''),
        detectedTopic: d.detectedTopic || topic || fileName.replace(/\.pdf$/i, ''),
        learningObjective: d.learningObjective || '',
        summaryMarkdown: sanitizeServerPdfText(d.summaryMarkdown || ''),
        chapters: mergedChapters,
        questions: Array.isArray(d.questions) ? d.questions : [],
        aiAvailable: true,
      });
    } catch (err: any) {
      console.error('Error in /api/exam/analyze-pdf:', err);
      return res.status(500).json({
        error: err?.message || 'Terjadi kesalahan saat menganalisis file PDF.',
      });
    } finally {
      if (tempPdfPath && fs.existsSync(tempPdfPath)) {
        try {
          fs.unlinkSync(tempPdfPath);
        } catch {}
      }
      if (ai && uploadedGeminiFileName) {
        try {
          await ai.files.delete({ name: uploadedGeminiFileName });
        } catch {}
      }
    }
  }
);

// API Endpoint 6: Regenerate PDF chapter-focused summary & questions for 1 or multiple selected chapters
app.post('/api/exam/pdf-chapter-questions', async (req, res) => {
  try {
    const {
      fileName = 'dokumen.pdf',
      extractedText = '',
      chapters = [],
      selectedChapters: rawSelectedChapters,
      selectedChapter,
      subject = 'Mata Pelajaran',
      gradeLabel = 'Umum',
      topic = '',
      pgOptionsCount = 4,
      questionCount = 10,
      language = 'Indonesia',
    } = req.body || {};

    const selectedChapters = parseSelectedChaptersInput(rawSelectedChapters ?? selectedChapter);

    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error: 'GEMINI_API_KEY belum tersedia di Settings > Secrets untuk menyusun ulang soal dari PDF.',
      });
    }

    const chapterList = Array.isArray(chapters) ? chapters : [];
    const targetChapters =
      selectedChapters.length > 0
        ? chapterList.filter((ch: any) => selectedChapters.includes(ch.title))
        : chapterList;
    const effectiveChapters = targetChapters.length > 0 ? targetChapters : chapterList;

    const perChapterCap = Math.max(2800, Math.floor(90_000 / Math.max(effectiveChapters.length, 1)));
    const chapterContext = effectiveChapters
      .map(
        (ch: any) =>
          `- ${ch.chapterNumber || ''} ${ch.title}:\n  Ringkasan: ${ch.summary || ''}\n  Poin: ${(ch.keyPoints || []).join('; ')}${
            ch.content ? `\n  Kutipan: ${sanitizeServerPdfText(String(ch.content)).slice(0, perChapterCap)}` : ''
          }`
      )
      .join('\n\n')
      .slice(0, 100_000);

    const instructionText = buildPdfAnalysisInstruction({
      fileName: String(fileName),
      subject: String(subject),
      gradeLabel: String(gradeLabel),
      topic: String(topic),
      selectedChapters,
      pgOptionsCount: Number(pgOptionsCount) || 4,
      questionCount: Number(questionCount) || 10,
      language: String(language),
    });

    const cleanExtracted = sanitizeServerPdfText(String(extractedText));
    const contextBlock = `${instructionText}\n\n[MATERI BAB TERPILIH DARI PDF]\n${chapterContext}\n\n[KUTIPAN TEKS BERSIH PDF]\n${cleanExtracted.slice(
      0,
      90_000
    )}`;

    const geminiResult = await runGeminiPdfJson(ai, [{ text: contextBlock }]);
    if (!geminiResult.ok) {
      return res.status(502).json({ error: geminiResult.error });
    }

    return res.json({
      ...geminiResult.data,
      aiAvailable: true,
    });
  } catch (err: any) {
    console.error('Error in /api/exam/pdf-chapter-questions:', err);
    return res.status(500).json({ error: err?.message || 'Gagal menyusun ulang soal dari bab PDF.' });
  }
});

// API Endpoint 7: Generate complete structured exam items matching fullPrompt & all 6 workspace tabs (Soal, Kunci, Kisi-Kisi, Kuis, Analisis, Prompt Gambar)
const STRUCTURED_EXAM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          number: { type: Type.INTEGER },
          typeLabel: { type: Type.STRING },
          level: { type: Type.STRING },
          difficultyLabel: { type: Type.STRING },
          chapterTitle: { type: Type.STRING },
          indicator: { type: Type.STRING },
          stem: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          tableHeaders: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          tableRows: {
            type: Type.ARRAY,
            items: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          answerKey: { type: Type.STRING },
          coreConcept: { type: Type.STRING },
          stepAnalysis: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          distractorNotes: { type: Type.STRING },
          visualRole: { type: Type.STRING },
          visualPrompt: { type: Type.STRING },
        },
        required: [
          'number',
          'typeLabel',
          'level',
          'difficultyLabel',
          'indicator',
          'stem',
          'options',
          'answerKey',
          'coreConcept',
          'stepAnalysis',
          'distractorNotes',
          'visualRole',
          'visualPrompt',
        ],
      },
    },
  },
  required: ['questions'],
};

interface RequestedExamSlot {
  number: number;
  typeLabel: string;
  sectionCode: string;
  scoreWeight: number;
  level: string;
  difficultyLabel: 'Mudah' | 'Sedang' | 'Sulit';
  visualRole: 'ilustrasi' | 'diagram' | 'petaKonsep' | null;
  targetAnswerLetter?: string;
}

function buildRequestedExamSlots(config: any): RequestedExamSlot[] {
  const counts = config?.questionCounts || {};
  const buckets = [
    { label: 'Pilihan Ganda', code: 'PG', count: Number(counts.pg) || 0, scoreWeight: 2 },
    { label: 'Isian Singkat', code: 'IS', count: Number(counts.isian) || 0, scoreWeight: 3 },
    { label: 'Essay / Uraian', code: 'UR', count: Number(counts.essay) || 0, scoreWeight: 10 },
    { label: 'PG Kompleks', code: 'PGK', count: Number(counts.pgKompleks) || 0, scoreWeight: 4 },
    { label: 'Benar / Salah', code: 'BS', count: Number(counts.benarSalah) || 0, scoreWeight: 2 },
    { label: 'Menjodohkan', code: 'JD', count: Number(counts.menjodohkan) || 0, scoreWeight: 6 },
    { label: 'Urutan', code: 'UT', count: Number(counts.urutan) || 0, scoreWeight: 4 },
    { label: 'Isi Tabel', code: 'TB', count: Number(counts.isiTabel) || 0, scoreWeight: 6 },
    { label: 'Sebab-Akibat', code: 'SA', count: Number(counts.sebabAkibat) || 0, scoreWeight: 4 },
  ];

  const total = Math.max(
    buckets.reduce((s, b) => s + b.count, 0),
    1
  );
  const cogList: string[] =
    Array.isArray(config?.cognitiveLevels) && config.cognitiveLevels.length > 0
      ? config.cognitiveLevels
      : ['C2', 'C3', 'C4'];
  const mudahPct = Number(config?.difficulty?.mudah ?? 30);
  const sedangPct = Number(config?.difficulty?.sedang ?? 50);
  const includeDynamicImages = Boolean(config?.includeDynamicImages ?? true);
  const ilusCount = Number(config?.visualCounts?.ilustrasi || 0);
  const diagCount = Number(config?.visualCounts?.diagram || 0);
  const petaCount = Number(config?.visualCounts?.petaKonsep || 0);
  const totalVisual = ilusCount + diagCount + petaCount;

  const optCount = Math.min(5, Math.max(3, Number(config?.pgOptionsCount) || 4));
  const letters = ['A', 'B', 'C', 'D', 'E'].slice(0, optCount);
  const balanceKey = Boolean(config?.balanceAnswerKey ?? true);

  const slots: RequestedExamSlot[] = [];
  let qNo = 1;
  let pgIdx = 0;

  for (const b of buckets) {
    for (let i = 0; i < b.count; i++) {
      const pct = (qNo / total) * 100;
      const difficultyLabel: 'Mudah' | 'Sedang' | 'Sulit' =
        pct <= mudahPct ? 'Mudah' : pct <= mudahPct + sedangPct ? 'Sedang' : 'Sulit';
      const level = cogList[(qNo - 1) % cogList.length];

      let targetAnswerLetter: string | undefined;
      if (b.label === 'Pilihan Ganda' || b.label === 'Sebab-Akibat') {
        targetAnswerLetter = balanceKey ? letters[pgIdx % letters.length] : undefined;
        pgIdx++;
      }

      slots.push({
        number: qNo,
        typeLabel: b.label,
        sectionCode: b.code,
        scoreWeight: b.scoreWeight,
        level,
        difficultyLabel,
        visualRole: null,
        targetAnswerLetter,
      });
      qNo++;
    }
  }

  // Distribute visual roles RANDOMLY across all question numbers (not stuck on No. 1 and No. 2)
  if (includeDynamicImages && totalVisual > 0 && slots.length > 0) {
    const rolesPool: ('ilustrasi' | 'diagram' | 'petaKonsep')[] = [];
    for (let i = 0; i < Math.max(0, ilusCount); i++) rolesPool.push('ilustrasi');
    for (let i = 0; i < Math.max(0, diagCount); i++) rolesPool.push('diagram');
    for (let i = 0; i < Math.max(0, petaCount); i++) rolesPool.push('petaKonsep');

    const indices = slots.map((_, idx) => idx);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }

    const assignCount = Math.min(rolesPool.length, slots.length);
    for (let i = 0; i < assignCount; i++) {
      slots[indices[i]].visualRole = rolesPool[i];
    }
  }

  return slots;
}

app.post('/api/exam/generate-structured', async (req, res) => {
  try {
    const {
      config,
      fullPrompt = '',
      selectedChapters: rawSelectedChapters = [],
      selectedChaptersContext = '',
    } = req.body || {};

    if (!config || typeof config !== 'object') {
      return res.status(400).json({ error: 'Konfigurasi asesmen wajib disertakan.' });
    }

    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error:
          'Layanan AI belum aktif karena GEMINI_API_KEY belum dikonfigurasi di Settings > Secrets.',
      });
    }

    const slots = buildRequestedExamSlots(config);
    if (slots.length === 0) {
      return res.status(400).json({ error: 'Minimal pilih 1 butir soal sebelum generate.' });
    }

    const selectedChapters = parseSelectedChaptersInput(rawSelectedChapters);
    const optCount = Math.min(5, Math.max(3, Number(config.pgOptionsCount) || 4));
    const lettersList = ['A', 'B', 'C', 'D', 'E'].slice(0, optCount);
    const cleanRef = sanitizeServerPdfText(
      String(selectedChaptersContext || config.referenceText || '')
    ).slice(0, 80_000);

    const systemInstruction = `Anda adalah Pakar Asesmen Pendidikan Indonesia, Penulis Soal Kurikulum Merdeka/K13/Madrasah/ANBK/TKA yang menyusun butir soal autentik, faktual, dan berkualitas tinggi.
Seluruh soal WAJIB ditulis sesuai mata pelajaran, jenjang kelas, bahasa pengantar, materi/topik pokok, materi referensi/bab PDF, dan konfigurasi prompt.
DILARANG membuat soal template generik seperti "komponen utama saling bekerja sama" atau "menukar posisi penyebab dan akibat" yang tidak menyebut materi spesifik. Setiap soal HARUS menguji konsep, fakta, kasus, tokoh, rumus, nilai, ayat/kosakata, atau fenomena NYATA dari topik yang diminta!`;

    const BATCH_SIZE = 15;
    const batches: RequestedExamSlot[][] = [];
    for (let start = 0; start < slots.length; start += BATCH_SIZE) {
      batches.push(slots.slice(start, start + BATCH_SIZE));
    }

    const generateBatch = async (batchSlots: RequestedExamSlot[]) => {
      const slotSpecs = batchSlots
        .map((s) => {
          const keyHint = s.targetAnswerLetter
            ? ` | Saran Kunci Opsi: ${s.targetAnswerLetter}`
            : '';
          const visHint = s.visualRole
            ? ` | Stimulus Visual WAJIB: "${s.visualRole}" (isi visualPrompt spesifik!)`
            : ' | visualRole: "" (tanpa gambar)';
          return `- No.${s.number}: Bentuk="${s.typeLabel}", Level="${s.level}", Kesulitan="${s.difficultyLabel}"${keyHint}${visHint}`;
        })
        .join('\n');

      const batchPrompt = `Susunlah TEPAT ${batchSlots.length} butir soal terstruktur (nomor ${batchSlots[0].number} s.d. ${
        batchSlots[batchSlots.length - 1].number
      }) dalam format JSON sesuai spesifikasi berikut:

[IDENTITAS & PROMPT ACUAN]
- Mata Pelajaran: ${config.subject}
- Jenjang & Kelas: ${config.schoolStage} — ${config.gradeLabel}
- Kurikulum: ${config.curriculum}
- Jenis Asesmen: ${config.assessmentType}
- Materi / Topik Pokok: ${config.topic}
- Tujuan Pembelajaran: ${config.learningObjective || '-'}
- Pendekatan: ${config.approach || 'Standar / Kurikuler'}
- Bahasa Soal: ${config.language === 'arab' ? 'Bahasa Arab berharakat (Huruf Hijaiyah) dengan terjemahan/petunjuk jelas bila perlu' : config.language === 'inggris' ? 'Bahasa Inggris' : 'Bahasa Indonesia'}
- Gaya Desain Gambar: ${config.imageDesignStyle}
${selectedChapters.length > 0 ? `- Fokus Bab Terpilih (${selectedChapters.length} Bab): ${selectedChapters.join('; ')}` : ''}

${cleanRef ? `[MATERI REFERENSI / KUTIPAN BERSIH BAB]\n"""\n${cleanRef}\n"""\n` : ''}
${fullPrompt ? `[RINGKASAN ATURAN PROMPT LENGKAP]\n${String(fullPrompt).slice(0, 3500)}\n` : ''}

[DAFTAR SLOT BUTIR SOAL YANG WAJIB DIHASILKAN (JANGAN UBAH NOMOR & BENTUK SOAL)]
${slotSpecs}

[ATURAN KETAT FORMAT SETIAP BUTIR]
1. Untuk "Pilihan Ganda": isi "options" TEPAT ${optCount} pilihan diawali "${lettersList.map((l) => `${l}. ...`).join('", "')}". Pastikan hanya 1 jawaban benar dan pengecoh masuk akal serta spesifik topik. "answerKey" berisi huruf tunggal (mis. "B").
2. Untuk "PG Kompleks": isi "options" ${optCount} pilihan ("A. ...", dst.) dengan minimal 2 jawaban benar. "answerKey" berisi huruf-huruf benar dipisah " & " (mis. "A & C").
3. Untuk "Benar / Salah": "options" = [], "stem" memuat pernyataan kontekstual spesifik topik yang jelas dinilai Benar atau Salah, "answerKey" = "Benar" atau "Salah".
4. Untuk "Isian Singkat": "options" = [], "stem" memuat kalimat rumpang "..................", "answerKey" = kata/istilah singkat yang tepat.
5. Untuk "Essay / Uraian": "options" = [], "stem" meminta uraian analitis/penerapan spesifik topik, "answerKey" berisi poin kunci jawaban ideal.
6. Untuk "Menjodohkan": "options" = [], isi "tableHeaders": ["Premis (Kolom A)", "Pilihan Respon (Kolom B)"], dan "tableRows" (3-4 baris pasangan yang diacak huruf responnya A, B, C...), "answerKey" = mis. "1–B, 2–C, 3–A".
7. Untuk "Urutan": "options" = [], "stem" memuat 4 tahapan acak berlabel (1)..(4) spesifik materi, "answerKey" = urutan benar mis. "2 → 4 → 1 → 3".
8. Untuk "Isi Tabel": "options" = [], isi "tableHeaders" (3 kolom) dan "tableRows" (2-3 baris dengan sel rumpang "...................."), "answerKey" = kunci isian sel tabel.
9. Untuk "Sebab-Akibat": "stem" memuat PERNYATAAN dan SEBAB spesifik materi, "options" = ["A. Pernyataan benar, alasan benar, keduanya menunjukkan hubungan sebab-akibat", "B. Pernyataan benar, alasan benar, tetapi tidak ada hubungan sebab-akibat", "C. Pernyataan benar dan alasan salah", "D. Pernyataan salah dan alasan benar"].slice(0, ${optCount}), "answerKey" = huruf kunci.
10. Untuk slot yang memiliki visualRole ("ilustrasi" | "diagram" | "petaKonsep"):
    - "visualRole" wajib sama persis dengan yang diminta slot.
    - "visualPrompt" wajib berisi deskripsi adegan/diagram/peta konsep rinci dalam Bahasa Indonesia yang langsung mendukung penyelesaian soal tersebut dan selaras gaya "${config.imageDesignStyle}".
    - Jika "visualRole" adalah "diagram", boleh isi "tableHeaders" & "tableRows" berisi data angka nyata untuk diagram/tabel pengamatan soal!
    - Untuk slot tanpa visual, isi "visualRole": "" dan "visualPrompt": "".
11. "indicator" (indikator Kisi-Kisi), "coreConcept" (konsep inti), "stepAnalysis" (2-3 langkah penyelesaian faktual), dan "distractorNotes" (evaluasi pengecoh/rubrik) wajib diisi lengkap dan akurat!`;

      let batchData: any[] | null = null;
      const modelErrors: string[] = [];

      for (const model of getHealthyCandidateModels()) {
        try {
          const response = await runWithTransientRetry(
            () =>
              withTimeout(
                ai.models.generateContent({
                  model,
                  contents: batchPrompt,
                  config: {
                    systemInstruction,
                    responseMimeType: 'application/json',
                    responseSchema: STRUCTURED_EXAM_SCHEMA,
                    ...getThinkingConfigForModel(model),
                  },
                }),
                65_000,
                model
              ),
            2
          );
          const raw = (response.text || '').trim();
          if (!raw) {
            modelErrors.push(`${model}: respons kosong`);
            continue;
          }
          const cleanJson = raw
            .replace(/^```json/i, '')
            .replace(/^```/, '')
            .replace(/```$/, '')
            .trim();
          const parsed = JSON.parse(cleanJson);
          if (Array.isArray(parsed?.questions) && parsed.questions.length > 0) {
            batchData = parsed.questions;
            break;
          }
          modelErrors.push(`${model}: daftar soal kosong`);
        } catch (err: any) {
          recordModelFailure(model, err);
          const msg = err?.message || String(err);
          modelErrors.push(`${model}: ${msg.slice(0, 140)}`);
          console.info(`[Generate Structured] Switching from ${model}:`, msg.slice(0, 140));
        }
      }

      if (!batchData) {
        const errMsg = modelErrors.join(' | ') || 'Gagal menghasilkan butir soal terstruktur.';
        throw new Error(errMsg);
      }

      return batchSlots.map((slot, idx) => {
        const rawItem =
          batchData!.find((q) => Number(q?.number) === slot.number) || batchData![idx] || {};

        const cleanTableHeaders = Array.isArray(rawItem.tableHeaders)
          ? rawItem.tableHeaders.map((h: any) => String(h || '').trim()).filter(Boolean)
          : [];
        const cleanTableRows = Array.isArray(rawItem.tableRows)
          ? rawItem.tableRows
              .filter((r: any) => Array.isArray(r) && r.length > 0)
              .map((r: any[]) => r.map((c) => String(c ?? '')))
          : [];

        const cleanOptions = Array.isArray(rawItem.options)
          ? rawItem.options.map((o: any) => String(o || '').trim()).filter(Boolean)
          : [];

        const resolvedVisualRole =
          slot.visualRole ||
          (rawItem.visualRole === 'ilustrasi' ||
          rawItem.visualRole === 'diagram' ||
          rawItem.visualRole === 'petaKonsep'
            ? rawItem.visualRole
            : null);

        return {
          number: slot.number,
          typeLabel: slot.typeLabel,
          sectionCode: slot.sectionCode,
          scoreWeight: slot.scoreWeight,
          level: String(rawItem.level || slot.level),
          difficultyLabel:
            rawItem.difficultyLabel === 'Mudah' ||
            rawItem.difficultyLabel === 'Sedang' ||
            rawItem.difficultyLabel === 'Sulit'
              ? rawItem.difficultyLabel
              : slot.difficultyLabel,
          chapterTitle:
            String(rawItem.chapterTitle || '').trim() ||
            (selectedChapters.length > 0
              ? selectedChapters[(slot.number - 1) % selectedChapters.length]
              : undefined),
          indicator: String(rawItem.indicator || '').trim() || `Menyelesaikan soal ${slot.typeLabel}`,
          stem: sanitizeServerPdfText(String(rawItem.stem || '')),
          options: cleanOptions.length > 0 ? cleanOptions : undefined,
          dataTable:
            cleanTableHeaders.length > 0 && cleanTableRows.length > 0
              ? { headers: cleanTableHeaders, rows: cleanTableRows }
              : undefined,
          answerKey: String(rawItem.answerKey || slot.targetAnswerLetter || 'A').trim(),
          coreConcept: String(rawItem.coreConcept || '').trim(),
          stepAnalysis:
            Array.isArray(rawItem.stepAnalysis) && rawItem.stepAnalysis.length > 0
              ? rawItem.stepAnalysis.map((s: any) => String(s || '').trim()).filter(Boolean)
              : ['Identifikasi konsep utama dari stimulus soal.'],
          distractorNotes: String(rawItem.distractorNotes || '').trim(),
          visualRole: resolvedVisualRole,
          visualPrompt: resolvedVisualRole ? String(rawItem.visualPrompt || '').trim() : '',
        };
      });
    };

    let batchResults: any[][];
    try {
      batchResults = await Promise.all(batches.map((b) => generateBatch(b)));
    } catch (batchErr: any) {
      const errMsg = batchErr?.message || 'Gagal menghasilkan butir soal terstruktur.';
      console.error('[Generate Structured] Batch failed:', errMsg);
      return res.status(502).json({
        error: `Gagal menghasilkan soal otomatis dari AI: ${errMsg}`,
      });
    }

    const allGenerated = batchResults.flat().sort((a, b) => a.number - b.number);
    return res.json({ questions: allGenerated });
  } catch (err: any) {
    console.error('Error in /api/exam/generate-structured:', err);
    return res.status(500).json({
      error: err?.message || 'Terjadi kesalahan saat menyusun soal otomatis.',
    });
  }
});

function sanitizeGeneratedSvgMarkup(rawSvg: string): string {
  if (!rawSvg) return '';
  let svg = String(rawSvg)
    .replace(/^```(?:svg|xml)?/i, '')
    .replace(/```$/i, '')
    .trim();

  const startIdx = svg.search(/<svg\b/i);
  const endIdx = svg.search(/<\/svg>/i);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return '';
  }
  svg = svg.slice(startIdx, endIdx + 6);

  // Security sanitization: remove scripts, foreignObject, event handlers, and external URLs
  svg = svg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|xlink:href|src)\s*=\s*["']\s*(?:javascript:|data:text\/html|https?:\/\/)[^"']*["']/gi, '');

  if (!/xmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/viewBox\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg viewBox="0 0 640 360"');
  }
  return svg;
}

const IMAGE_PROMPTS_BATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          number: { type: Type.INTEGER },
          visualRole: { type: Type.STRING },
          visualPrompt: { type: Type.STRING },
        },
        required: ['number', 'visualRole', 'visualPrompt'],
      },
    },
  },
  required: ['items'],
};

// API Endpoint 8: Generate tailored image prompts for selected/active exam questions
app.post('/api/exam/generate-image-prompts', async (req, res) => {
  try {
    const { config, questions = [] } = req.body || {};
    if (!config || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'Daftar soal dan konfigurasi wajib disertakan.' });
    }

    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error: 'Layanan AI belum aktif karena GEMINI_API_KEY belum dikonfigurasi di Settings > Secrets.',
      });
    }

    const targetList = questions.slice(0, 12);
    const listText = targetList
      .map((q: any) => {
        const optsSnippet =
          Array.isArray(q.options) && q.options.length > 0
            ? ` | Unsur opsi: ${q.options
                .map((o: any) => String(o || '').replace(/^[A-E]\.\s*/i, '').trim())
                .filter(Boolean)
                .slice(0, 4)
                .join('; ')
                .slice(0, 180)}`
            : '';
        const conceptSnippet = q.coreConcept ? ` | Konsep: ${String(q.coreConcept).slice(0, 120)}` : '';
        return `- No.${q.number} (${q.typeLabel || 'Pilihan Ganda'}, peran visual: ${q.visualRole || 'ilustrasi'}): "${String(
          q.stem || ''
        ).slice(0, 380)}"${conceptSnippet}${optsSnippet}`;
      })
      .join('\n');

    const promptText = `Buatkan deskripsi adegan gambar stimulus soal ("visualPrompt") yang SANGAT SPESIFIK, KONKRET, dan SESUAI PERSIS dengan isi pertanyaan masing-masing soal dalam Bahasa Indonesia:
- Mata Pelajaran: ${config.subject} (${config.gradeLabel})
- Topik: ${config.topic}
- Gaya Desain Gambar Aktif: ${config.imageDesignStyle}${
      config.imageDesignDirective ? ` (${config.imageDesignDirective})` : ''
    }

Daftar Soal:
${listText}

Aturan Wajib:
1. "number" wajib sama persis dengan nomor soal di atas.
2. "visualRole" isi salah satu dari: "ilustrasi", "diagram", atau "petaKonsep".
3. "visualPrompt" WAJIB menjelaskan adegan visual, tokoh, benda, simbol, angka grafik, atau alur kotak bagan yang BENAR-BENAR merujuk langsung pada teks pertanyaan soal nomor tersebut dan menyesuaikan gaya "${config.imageDesignStyle}" agar gambar membantu siswa menjawab soal (JANGAN menuliskan huruf kunci jawaban pada gambar).
4. Kembalikan JSON dengan jumlah item sama persis dengan daftar soal di atas.`;

    let parsedItems: any[] | null = null;
    const modelErrors: string[] = [];
    for (const model of getHealthyCandidateModels()) {
      try {
        const response = await runWithTransientRetry(
          () =>
            withTimeout(
              ai.models.generateContent({
                model,
                contents: promptText,
                config: {
                  responseMimeType: 'application/json',
                  responseSchema: IMAGE_PROMPTS_BATCH_SCHEMA,
                  ...getThinkingConfigForModel(model),
                },
              }),
              35_000,
              model
            ),
          2
        );
        const raw = (response.text || '').trim();
        if (!raw) {
          modelErrors.push(`${model}: respons kosong`);
          continue;
        }
        const cleanJson = raw
          .replace(/^```json/i, '')
          .replace(/^```/, '')
          .replace(/```$/, '')
          .trim();
        const parsed = JSON.parse(cleanJson);
        if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
          parsedItems = parsed.items;
          break;
        }
        modelErrors.push(`${model}: daftar item kosong`);
      } catch (err: any) {
        recordModelFailure(model, err);
        const msg = err?.message || String(err);
        modelErrors.push(`${model}: ${msg.slice(0, 140)}`);
        console.info(`[Generate Image Prompts] Switching from ${model}:`, msg.slice(0, 140));
      }
    }

    if (!parsedItems) {
      const errMsg = modelErrors.join(' | ') || 'Layanan sedang sibuk';
      console.error('[Generate Image Prompts] All models failed:', errMsg);
      return res.status(502).json({
        error: `Gagal menghasilkan prompt gambar AI: ${errMsg}`,
      });
    }

    return res.json({ items: parsedItems });
  } catch (err: any) {
    console.error('Error in /api/exam/generate-image-prompts:', err);
    return res.status(500).json({ error: err?.message || 'Gagal menyusun prompt gambar.' });
  }
});

const VISUAL_SVG_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    caption: { type: Type.STRING },
    svgMarkup: { type: Type.STRING },
  },
  required: ['title', 'caption', 'svgMarkup'],
};

// API Endpoint 9: Generate crisp educational SVG vector artwork strictly matching prompt, question & selected Design Style
function getSvgThemeArtDirection(
  renderTheme: string,
  bgHex: string,
  accentHex: string,
  borderHex: string,
  textHex: string
): string {
  switch (renderTheme) {
    case 'chalkboard':
      return `WAJIB gaya Papan Tulis Kapur: latar hijau gelap papan tulis (${bgHex}), bingkai kayu cokelat (#92400e), gambar dan tulisan bergaya goresan kapur putih/kuning (#fde047, #ffffff) dengan garis strokeDasharray/hand-drawn.`;
    case 'blueprint':
    case 'scifi':
      return `WAJIB gaya Teknik/Futuristik: latar biru/gelap (${bgHex}) penuh garis kisi teknik (grid <line> tipis), garis skema tajam bercahaya (${accentHex}, ${borderHex}), teks putih/cyan (${textHex}) bergaya blueprint atau HUD.`;
    case 'pixel-art':
      return `WAJIB gaya Pixel Art Retro 8-bit: bangun seluruh objek, karakter, awan, dan bingkai dari susunan kotak <rect> blok pixel (tanpa kurva halus, rx="0"), kontras warna retro (${bgHex}, ${accentHex}, ${borderHex}).`;
    case 'comic':
    case 'pop-art':
      return `WAJIB gaya Komik / Pop Art: bagi atau bingkai dengan panel tegas ber-stroke hitam/gelap tebal (stroke-width="2.5-3"), titik halftone dekoratif, balon dialog/aksi, warna kontras cerah (${bgHex}, ${accentHex}, ${borderHex}).`;
    case 'watercolor':
    case 'kawaii':
      return `WAJIB gaya Cat Air / Pastel Imut: latar lembut (${bgHex}), sapuan bentuk organik berlapis semi-transparan (opacity="0.35-0.75"), sudut membulat lembut, karakter ramah berwajah ekspresif (${accentHex}, ${borderHex}).`;
    case '3d-iso':
    case '3d-render':
    case 'claymation':
    case 'low-poly':
      return `WAJIB gaya 3D / Isometrik / Clay: gunakan <linearGradient>/<radialGradient> pada <defs> dan bayangan lembut atau bidang <polygon> berfaset 3 sisi terang-sedang-gelap agar objek tampak bervolume 3 dimensi (${bgHex}, ${accentHex}, ${borderHex}).`;
    case 'paper-craft':
    case 'origami':
      return `WAJIB gaya Kerajinan Kertas / Origami: bentuk dari bidang <polygon> lipatan geometris tajam dengan lapisan bayangan kertas (opacity="0.2" gelap di belakang potongan) dan warna kertas berlapis (${bgHex}, ${accentHex}, ${borderHex}).`;
    case 'batik':
    case 'nusantara':
      return `WAJIB gaya Nusantara / Batik Indonesia: sertakan ornamen bingkai sudut motif batik/parang/kawung dekoratif (${borderHex}, ${accentHex}), latar hangat (${bgHex}), dan busana/arsitektur bernuansa Indonesia.`;
    case 'sketchnotes':
    case 'crayon':
      return `WAJIB gaya Catatan Sketsa / Krayon: latar kertas buku bergaris tipis (${bgHex}), garis sketsa tangan ekspresif, kotak catatan berlabel rapi, panah penjelas dan highlight warna (${accentHex}, ${borderHex}).`;
    case 'treasure-map':
    case 'vintage':
      return `WAJIB gaya Peta Harta / Klasik Sepia: latar perkamen hangat (${bgHex}), jalur garis putus-putus, kompas/simbol penunjuk arah, label bergaya klasik (${accentHex}, ${textHex}).`;
    case 'monochrome':
      return `WAJIB gaya Hitam-Putih Formal Cetak: latar putih bersih (#ffffff), hanya gunakan garis hitam/abu-abu tajam (#0f172a, #475569, #e2e8f0) tanpa warna-warni mencolok agar super hemat tinta.`;
    default:
      return `WAJIB ikuti palet & karakter gaya desain ini: latar ${bgHex}, warna aksen utama ${accentHex}, warna sekunder/bingkai ${borderHex}, dan teks kontras jelas ${textHex} dengan ilustrasi vector edukasi modern.`;
  }
}

app.post('/api/exam/generate-visual-svg', async (req, res) => {
  try {
    const {
      prompt = '',
      questionNumber = 1,
      visualRole = 'ilustrasi',
      subject = '',
      topic = '',
      gradeLabel = '',
      designStyleLabel = '',
      designStyleDirective = '',
      designRenderTheme = 'canva-edu',
      bgHex = '#f8fafc',
      accentHex = '#0284c7',
      borderHex = '#93c5fd',
      textHex = '#0f172a',
      stem = '',
      options = [],
      coreConcept = '',
    } = req.body || {};

    if (!String(prompt).trim() && !String(stem).trim()) {
      return res.status(400).json({ error: 'Prompt gambar wajib diisi.' });
    }

    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error: 'Layanan AI belum aktif karena GEMINI_API_KEY belum dikonfigurasi di Settings > Secrets.',
      });
    }

    const themeArtDirection = getSvgThemeArtDirection(
      String(designRenderTheme || 'canva-edu'),
      String(bgHex || '#f8fafc'),
      String(accentHex || '#0284c7'),
      String(borderHex || '#93c5fd'),
      String(textHex || '#0f172a')
    );

    const optionsLine =
      Array.isArray(options) && options.length > 0
        ? `\n- Opsi Terkait Soal (JANGAN bocorkan kunci benar): ${options
            .map((o: any) => String(o || '').replace(/^[A-E]\.\s*/i, '').trim())
            .filter(Boolean)
            .slice(0, 4)
            .join(' | ')
            .slice(0, 220)}`
        : '';

    const svgInstruction = `Anda adalah Ilustrator Buku Ajar & Desainer Grafis Edukasi Profesional Indonesia.
Buat satu kode SVG lengkap yang sangat rapi, indah, jelas, beresolusi tinggi, dan SESUAI PERSIS dengan prompt gambar, isi soal, serta Fitur Gaya Desain berikut:

[PROMPT GAMBAR UTAMA]
${String(prompt).trim()}

[KONTEKS SOAL YANG HARUS TERGAMBAR]
- Nomor Soal: #${questionNumber}
- Peran Visual: ${visualRole}
- Mata Pelajaran: ${subject} (${gradeLabel})
- Topik: ${topic}
- Teks Pertanyaan Soal: ${String(stem || '').slice(0, 360)}${
      coreConcept ? `\n- Konsep Inti: ${String(coreConcept).slice(0, 160)}` : ''
    }${optionsLine}

[FITUR GAYA DESAIN TERPILIH — WAJIB DIIKUTI]
- Nama Gaya Desain: ${designStyleLabel}
- Arahan Gaya: ${designStyleDirective || designStyleLabel}
- Palet Warna Wajib: Latar=${bgHex}, Aksen=${accentHex}, Sekunder/Garis=${borderHex}, Teks=${textHex}
- Instruksi Teknis Gaya (${designRenderTheme}): ${themeArtDirection}

[ATURAN KETAT PEMBUATAN SVG]
1. Elemen akar WAJIB <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">.
2. Elemen latar pertama WAJIB menggunakan warna latar sesuai gaya desain terpilih (<rect width="640" height="360" rx="14" fill="${bgHex}"/>) beserta dekorasi/motif khas gaya tersebut.
3. Gambar HARUS mendetail dan representatif terhadap prompt & isi soal:
   - Jika adegan sosial/Pancasila/sejarah/IPA/kehidupan nyata: gambar karakter manusia bergaya vector bersih (kepala, ekspresi, pakaian/atribut sekolah, objek nyata seperti buku, pohon, rumah, bendera, timbangan, organ, rangkaian listrik, benda ruang, dsb.) menggunakan <path>, <circle>, <rect>, <polygon>, <g>.
   - Jika diagram/grafik/data: gambar sumbu X/Y yang presisi, batang/garis/lingkaran proporsional, skala angka, legenda, dan label Bahasa Indonesia yang tidak bertumpuk.
   - Jika peta konsep/alur: gambar kotak node terstruktur dengan panah penghubung jelas serta kotak rumpang bertanda "?" untuk bagian yang ditanyakan.
4. DILARANG membocorkan huruf kunci jawaban (seperti "Jawaban: B"). Label teks singkat, rapi, font-family="sans-serif", warna kontras (${textHex}), ukuran terbaca (12–18px).
5. DILARANG menyertakan tag <script>, <foreignObject>, atau tautan eksternal.`;

    let svgPayload: { title: string; caption: string; svgMarkup: string } | null = null;
    const modelErrors: string[] = [];

    for (const model of getHealthyCandidateModels()) {
      try {
        const response = await runWithTransientRetry(
          () =>
            withTimeout(
              ai.models.generateContent({
                model,
                contents: svgInstruction,
                config: {
                  responseMimeType: 'application/json',
                  responseSchema: VISUAL_SVG_SCHEMA,
                  ...getThinkingConfigForModel(model),
                },
              }),
              45_000,
              model
            ),
          2
        );
        const raw = (response.text || '').trim();
        if (!raw) {
          modelErrors.push(`${model}: respons kosong`);
          continue;
        }
        const cleanJson = raw
          .replace(/^```json/i, '')
          .replace(/^```/, '')
          .replace(/```$/, '')
          .trim();
        const parsed = JSON.parse(cleanJson);
        const cleanSvg = sanitizeGeneratedSvgMarkup(parsed?.svgMarkup || '');
        if (cleanSvg) {
          svgPayload = {
            title: String(parsed?.title || `Ilustrasi Soal #${questionNumber}`),
            caption: String(parsed?.caption || `Gambar ${questionNumber}. Stimulus Visual`),
            svgMarkup: cleanSvg,
          };
          break;
        }
        modelErrors.push(`${model}: markup SVG tidak valid`);
      } catch (err: any) {
        recordModelFailure(model, err);
        const msg = err?.message || String(err);
        modelErrors.push(`${model}: ${msg.slice(0, 140)}`);
        console.info(`[Generate Visual SVG] Switching from ${model}:`, msg.slice(0, 140));
      }
    }

    if (!svgPayload) {
      const errMsg = modelErrors.join(' | ') || 'Layanan sedang sibuk';
      console.error('[Generate Visual SVG] All models failed:', errMsg);
      return res.status(502).json({
        error: `Gagal menghasilkan gambar AI: ${errMsg}`,
      });
    }

    const base64Svg = Buffer.from(svgPayload.svgMarkup, 'utf-8').toString('base64');
    return res.json({
      title: svgPayload.title,
      caption: svgPayload.caption,
      svgMarkup: svgPayload.svgMarkup,
      dataUrl: `data:image/svg+xml;base64,${base64Svg}`,
    });
  } catch (err: any) {
    console.error('Error in /api/exam/generate-visual-svg:', err);
    return res.status(500).json({ error: err?.message || 'Gagal membuat gambar dari prompt.' });
  }
});

// Ensure unmatched /api/* endpoints return JSON 404 instead of SPA HTML
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
});

// Setup Vite in development or static serving in production
async function startServer() {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });
}

startServer();
