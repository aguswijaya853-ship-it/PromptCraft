import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  PdfAnalysisState,
  PdfChapterSummary,
  PdfGeneratedQuestion,
} from '../components/ExamExtraTabs';

if (typeof window !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
}

const PDF_SYNTAX_NOISE_RE =
  /\b(?:endobj|endstream|startxref|xref|trailer)\b|\/(?:DeviceCMYK|DeviceRGB|DeviceGray|DeviceN|FlateDecode|DCTDecode|ASCIIHexDecode|XObject|ExtGState|ColorSpace|BitsPerComponent|BaseFont|FontDescriptor|DecodeParms|ShadingType|FunctionType|RelativeColorimetric|Identity-H|Subtype\s*\/Image|Type\s*\/XObject|AntiAlias|Filter\s*\[)\b|<<|>>|^\s*\d+\s+\d+\s+obj\b/i;

export function isPdfSyntaxOrBinaryLine(line: string): boolean {
  const trimmed = line.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  if (PDF_SYNTAX_NOISE_RE.test(trimmed)) return true;
  if (trimmed.includes('\uFFFD')) return true;

  const nonSpace = trimmed.replace(/\s/g, '');
  if (!nonSpace) return true;
  const validChars =
    nonSpace.match(/[a-zA-Z0-9\u00C0-\u024F\u0600-\u06FF.,;:?!()[\]\-–—/+='"`%°]/g)?.length || 0;
  if (nonSpace.length >= 6 && validChars / nonSpace.length < 0.55) return true;
  return false;
}

export function sanitizeExtractedPdfText(raw: string): string {
  if (!raw) return '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !isPdfSyntaxOrBinaryLine(l));

  return lines.join('\n').trim();
}

interface TextRunItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

function reconstructLinesFromPdfItems(items: any[]): string[] {
  const runs: TextRunItem[] = [];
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

  if (runs.length === 0) return [];

  // Sort top-to-bottom (higher PDF y first), then left-to-right
  runs.sort((a, b) => {
    const yDiff = b.y - a.y;
    if (Math.abs(yDiff) > Math.max(3, Math.min(a.height, b.height) * 0.45)) {
      return yDiff;
    }
    return a.x - b.x;
  });

  const groupedLines: { y: number; avgH: number; items: TextRunItem[] }[] = [];
  for (const r of runs) {
    const lastLine = groupedLines[groupedLines.length - 1];
    const tol = Math.max(3, Math.min(r.height, lastLine?.avgH || r.height) * 0.48);
    if (lastLine && Math.abs(lastLine.y - r.y) <= tol) {
      lastLine.items.push(r);
    } else {
      groupedLines.push({ y: r.y, avgH: r.height, items: [r] });
    }
  }

  const lines: string[] = [];
  for (const line of groupedLines) {
    line.items.sort((a, b) => a.x - b.x);
    let text = '';
    let prevEndX = -Infinity;
    for (const it of line.items) {
      const piece = it.str;
      if (!text) {
        text = piece;
      } else {
        const gap = it.x - prevEndX;
        const spaceThreshold = Math.max(1.2, it.height * 0.16);
        const endsWithSpace = /\s$/.test(text);
        const startsWithSpace = /^\s/.test(piece);
        if (!endsWithSpace && !startsWithSpace && gap > spaceThreshold) {
          text += ' ' + piece;
        } else {
          text += piece;
        }
      }
      prevEndX = Math.max(prevEndX, it.x + it.width);
    }
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean && !isPdfSyntaxOrBinaryLine(clean)) {
      lines.push(clean);
    }
  }

  return lines;
}

const ROMAN_MAP: Record<string, number> = {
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

const STRICT_CHAPTER_LINE_RE =
  /^(BAB|Bab|PERTEMUAN|Pertemuan|UNIT|Unit|TEMA|Tema|MODUL|Modul|CHAPTER|Chapter|BAGIAN|Bagian)\s+(I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII|XIII|XIV|XV|\d{1,2})(?:\s*[:.\-–]\s*(.+))?$/;

function parseChapterOrder(numStr: string): number {
  const upper = numStr.toUpperCase().trim();
  if (ROMAN_MAP[upper] !== undefined) return ROMAN_MAP[upper];
  const n = parseInt(upper, 10);
  return Number.isFinite(n) ? n : 999;
}

function isTocOrBoilerplateLine(line: string): boolean {
  if (/\.{3,}\s*\d{1,4}\s*$/.test(line)) return true;
  if (/^(?:daftar isi|kata pengantar|prakata|daftar pustaka|glosarium|profil penulis|hak cipta)\b/i.test(line))
    return true;
  if (/^\d{1,4}$/.test(line.trim())) return true;
  return false;
}

function buildSummaryAndKeyPoints(lines: string[], fallbackTitle: string): {
  summary: string;
  keyPoints: string[];
  content: string;
} {
  const bodyLines = lines.filter((l) => !isTocOrBoilerplateLine(l) && l.length >= 16);
  const joined = bodyLines.join(' ').replace(/\s{2,}/g, ' ').trim();
  const sentences = joined
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 24 && s.length <= 320 && !isPdfSyntaxOrBinaryLine(s));

  const summary =
    sentences.slice(0, 4).join(' ') ||
    joined.slice(0, 600) ||
    `Ringkasan materi pembelajaran untuk ${fallbackTitle}.`;
  const keyPoints = sentences.slice(0, 10).map((s) => s.slice(0, 260));
  return {
    summary,
    keyPoints,
    content: bodyLines.join('\n'),
  };
}

export async function extractReadableTextAndChaptersClient(
  buffer: ArrayBuffer
): Promise<{
  extractedText: string;
  chapters: PdfChapterSummary[];
}> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  const maxPages = pdfDoc.numPages;
  const pages: { pageNum: number; lines: string[]; text: string }[] = [];
  let totalChars = 0;

  for (let p = 1; p <= maxPages; p++) {
    const page = await pdfDoc.getPage(p);
    const tc = await page.getTextContent();
    const lines = reconstructLinesFromPdfItems(tc.items || []);
    const pageText = lines.join('\n');
    pages.push({ pageNum: p, lines, text: pageText });
    totalChars += pageText.length;
    if (totalChars >= 2_000_000) break;
  }

  const allCleanText = pages
    .map((pg) => pg.text)
    .filter(Boolean)
    .join('\n\n')
    .trim();

  const chapters: PdfChapterSummary[] = [];

  // 1. Try PDF Outline (Bookmarks) first when available
  try {
    const outline = await pdfDoc.getOutline();
    if (Array.isArray(outline) && outline.length > 0) {
      const outlineCandidates: { title: string; pageIdx: number; orderNum: number }[] = [];
      const collectOutline = (nodes: any[], depth: number) => {
        for (const node of nodes) {
          if (!node?.title) continue;
          const t = String(node.title).replace(/\s+/g, ' ').trim();
          const isSkip = /^(?:daftar isi|kata pengantar|prakata|daftar pustaka|indeks|glosarium|sampul|cover|tentang buku|petunjuk penggunaan)/i.test(
            t
          );
          if (!isSkip && (STRICT_CHAPTER_LINE_RE.test(t) || (depth === 0 && t.length >= 4))) {
            outlineCandidates.push({
              title: t,
              pageIdx: -1,
              orderNum: outlineCandidates.length + 1,
            });
            (outlineCandidates[outlineCandidates.length - 1] as any).dest = node.dest;
          }
          if (Array.isArray(node.items) && node.items.length > 0 && depth < 1) {
            collectOutline(node.items, depth + 1);
          }
        }
      };
      collectOutline(outline, 0);

      for (const cand of outlineCandidates) {
        try {
          const destObj =
            typeof (cand as any).dest === 'string'
              ? await pdfDoc.getDestination((cand as any).dest)
              : (cand as any).dest;
          if (Array.isArray(destObj) && destObj[0]) {
            cand.pageIdx = await pdfDoc.getPageIndex(destObj[0]);
          }
        } catch {
          // ignore unresolved bookmark
        }
      }

      const validBookmarks = outlineCandidates
        .filter((c) => c.pageIdx >= 0 && c.pageIdx < pages.length)
        .sort((a, b) => a.pageIdx - b.pageIdx);

      const chapterBookmarks = validBookmarks.filter((b) => STRICT_CHAPTER_LINE_RE.test(b.title));
      const chosenBookmarks =
        chapterBookmarks.length >= 2
          ? chapterBookmarks
          : validBookmarks.length >= 2 && validBookmarks.length <= 60
          ? validBookmarks
          : [];

      for (let i = 0; i < Math.min(chosenBookmarks.length, 60); i++) {
        const cur = chosenBookmarks[i];
        const nextPage =
          i + 1 < chosenBookmarks.length
            ? chosenBookmarks[i + 1].pageIdx
            : pages.length;
        const sliceLines = pages
          .slice(cur.pageIdx, Math.max(cur.pageIdx + 1, nextPage))
          .flatMap((pg) => pg.lines);
        const { summary, keyPoints, content } = buildSummaryAndKeyPoints(sliceLines, cur.title);
        const m = cur.title.match(STRICT_CHAPTER_LINE_RE);
        const chNo = m ? `${m[1]} ${m[2]}` : `Bab ${i + 1}`;
        chapters.push({
          chapterNumber: chNo,
          title: cur.title,
          summary,
          keyPoints,
          content,
        });
      }
    }
  } catch {
    // fallback to heading detection across extracted pages
  }

  // 2. Line-by-line strict heading detection if outline did not yield chapters
  if (chapters.length === 0 && pages.length > 0) {
    interface DetectedHeading {
      order: number;
      chapterNumber: string;
      title: string;
      pageIdx: number;
      lineIdx: number;
      isToc: boolean;
    }

    const headings: DetectedHeading[] = [];
    for (let pIdx = 0; pIdx < pages.length; pIdx++) {
      const pg = pages[pIdx];
      const pageLooksLikeToc = pg.lines.some((l) => /daftar isi/i.test(l) || /\.{4,}\s*\d+/.test(l));
      for (let lIdx = 0; lIdx < pg.lines.length; lIdx++) {
        const line = pg.lines[lIdx];
        if (/\.{3,}\s*\d+\s*$/.test(line)) continue;
        const m = line.match(STRICT_CHAPTER_LINE_RE);
        if (!m) continue;

        const keyword = m[1];
        const numPart = m[2];
        let subtitle = (m[3] || '').replace(/\.{2,}\s*\d*$/, '').trim();
        // Exclude trailing page numbers like "Bab 1 ... 12"
        if (/\s+\d{1,3}$/.test(subtitle) && pageLooksLikeToc) continue;

        if (!subtitle && lIdx + 1 < pg.lines.length) {
          const nextLine = pg.lines[lIdx + 1].trim();
          if (
            nextLine.length >= 4 &&
            nextLine.length <= 95 &&
            !STRICT_CHAPTER_LINE_RE.test(nextLine) &&
            !/^\d+$/.test(nextLine) &&
            !/^daftar isi/i.test(nextLine)
          ) {
            subtitle = nextLine;
          }
        }

        const order = parseChapterOrder(numPart);
        const chapterNumber = `${keyword.charAt(0).toUpperCase() + keyword.slice(1).toLowerCase()} ${numPart}`;
        const fullTitle = subtitle ? `${chapterNumber}: ${subtitle}` : chapterNumber;

        headings.push({
          order,
          chapterNumber,
          title: fullTitle,
          pageIdx: pIdx,
          lineIdx: lIdx,
          isToc: pageLooksLikeToc,
        });
      }
    }

    // Prefer non-TOC headings; deduplicate by chapterNumber keeping the richest/body entry
    const nonToc = headings.filter((h) => !h.isToc);
    const pool = nonToc.length >= 2 ? nonToc : headings;
    const byKey = new Map<string, DetectedHeading>();
    for (const h of pool) {
      const key = `${h.chapterNumber.toLowerCase()}`;
      const existing = byKey.get(key);
      if (!existing || (!h.isToc && existing.isToc) || h.title.length > existing.title.length) {
        byKey.set(key, h);
      }
    }

    const sortedHeadings = [...byKey.values()]
      .sort((a, b) => a.order - b.order || a.pageIdx - b.pageIdx)
      .slice(0, 60);

    // Also compute page-ordered positions to slice body content accurately
    const byPagePos = [...sortedHeadings].sort((a, b) => a.pageIdx - b.pageIdx || a.lineIdx - b.lineIdx);
    const contentMap = new Map<string, { summary: string; keyPoints: string[]; content: string }>();

    for (let i = 0; i < byPagePos.length; i++) {
      const cur = byPagePos[i];
      const next = i + 1 < byPagePos.length ? byPagePos[i + 1] : null;
      const startPage = cur.pageIdx;
      const endPage = next ? next.pageIdx : pages.length - 1;
      const collectedLines: string[] = [];

      for (let p = startPage; p <= endPage && p < pages.length; p++) {
        const pgLines = pages[p].lines;
        const from = p === startPage ? cur.lineIdx + 1 : 0;
        const to = next && p === endPage ? next.lineIdx : pgLines.length;
        for (let k = from; k < to; k++) {
          collectedLines.push(pgLines[k]);
        }
      }
      contentMap.set(cur.title, buildSummaryAndKeyPoints(collectedLines, cur.title));
    }

    for (const h of sortedHeadings) {
      const body = contentMap.get(h.title) || buildSummaryAndKeyPoints([], h.title);
      chapters.push({
        chapterNumber: h.chapterNumber,
        title: h.title,
        summary: body.summary,
        keyPoints: body.keyPoints,
        content: body.content,
      });
    }
  }

  // 3. Fallback when document has clean text but no explicit "Bab N" headings
  if (chapters.length === 0 && allCleanText.length > 60) {
    const cleanLines = allCleanText.split('\n').filter((l) => !isTocOrBoilerplateLine(l));
    const { summary, keyPoints, content } = buildSummaryAndKeyPoints(cleanLines, 'Materi Utama PDF');
    if (pages.length >= 6) {
      const mid = Math.ceil(cleanLines.length / 2);
      const part1 = buildSummaryAndKeyPoints(cleanLines.slice(0, mid), 'Bagian 1');
      const part2 = buildSummaryAndKeyPoints(cleanLines.slice(mid), 'Bagian 2');
      chapters.push(
        {
          chapterNumber: 'Bagian 1',
          title: 'Bagian 1: Konsep Dasar & Materi Awal',
          summary: part1.summary,
          keyPoints: part1.keyPoints,
          content: part1.content,
        },
        {
          chapterNumber: 'Bagian 2',
          title: 'Bagian 2: Pendalaman & Penerapan Materi',
          summary: part2.summary,
          keyPoints: part2.keyPoints,
          content: part2.content,
        }
      );
    } else {
      chapters.push({
        chapterNumber: 'Bab 1',
        title: 'Materi Utama Dokumen PDF',
        summary,
        keyPoints,
        content,
      });
    }
  }

  return {
    extractedText: sanitizeExtractedPdfText(allCleanText),
    chapters,
  };
}

export function buildSelectedChaptersReferenceText(
  chapters: PdfChapterSummary[],
  selectedChapters: string[],
  fallbackText: string
): string {
  const chosen =
    selectedChapters.length > 0
      ? chapters.filter((ch) => selectedChapters.includes(ch.title))
      : chapters;
  const effective = chosen.length > 0 ? chosen : chapters;

  const cleanFallback = sanitizeExtractedPdfText(fallbackText);
  if (effective.length === 0) {
    return cleanFallback;
  }

  const blocks = effective.map((ch) => {
    const body = sanitizeExtractedPdfText(ch.content || '');
    const kp = (ch.keyPoints || [])
      .map((p) => `- ${p}`)
      .join('\n');
    return `=== ${ch.title} ===\nRingkasan: ${ch.summary}${kp ? `\nPoin Penting:\n${kp}` : ''}${
      body ? `\nMateri Lengkap:\n${body}` : ''
    }`;
  });

  const combined = blocks.join('\n\n');
  if (selectedChapters.length === 0 && cleanFallback.length > combined.length * 1.15) {
    return `${combined}\n\n=== TEKS LENGKAP DOKUMEN ===\n${cleanFallback}`;
  }
  return combined;
}

export function buildLocalSummaryAndQuestionsFromPdf(params: {
  fileName: string;
  fileSizeBytes: number;
  extractedText: string;
  chapters: PdfChapterSummary[];
  selectedChapters: string[];
  subject: string;
  gradeLabel: string;
  topic: string;
  pgOptionsCount: number;
  questionCount: number;
}): PdfAnalysisState {
  const cleanFileTitle = params.fileName.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();
  const cleanExtracted = sanitizeExtractedPdfText(params.extractedText);
  const chosenChapters =
    params.selectedChapters.length > 0
      ? params.chapters.filter((ch) => params.selectedChapters.includes(ch.title))
      : params.chapters;
  const effectiveChapters = chosenChapters.length > 0 ? chosenChapters : params.chapters;
  const activeTopic =
    params.selectedChapters.length > 0
      ? params.selectedChapters.join(', ')
      : params.topic?.trim() || effectiveChapters[0]?.title || cleanFileTitle || params.subject;

  const summarySections: string[] = [];
  summarySections.push(`Materi PDF Lengkap: ${cleanFileTitle || activeTopic}`);
  if (effectiveChapters.length > 0) {
    effectiveChapters.forEach((ch) => {
      const chBody = sanitizeExtractedPdfText(ch.content || '');
      summarySections.push(`• ${ch.title}\n  ${ch.summary}`);
      if (ch.keyPoints.length > 0) {
        ch.keyPoints.forEach((kp) => {
          summarySections.push(`  - ${kp}`);
        });
      }
      if (chBody) {
        summarySections.push(`  [Isi Materi Bab]:\n  ${chBody}`);
      }
    });
  } else if (cleanExtracted.length > 30) {
    summarySections.push(cleanExtracted);
  } else {
    summarySections.push(
      `Dokumen "${params.fileName}" dimuat, namun belum ditemukan teks yang dapat disalin (kemungkinan PDF hasil pindai gambar). Anda dapat menempelkan ringkasan materi di kolom referensi di bawah.`
    );
  }

  const sentencesSource = [
    ...effectiveChapters.flatMap((ch) =>
      [ch.summary, ...(ch.keyPoints || []), ch.content || '']
        .join('. ')
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => ({ text: s.trim(), chapter: ch.title }))
    ),
    ...(effectiveChapters.length === 0
      ? cleanExtracted.split(/(?<=[.!?])\s+|\n+/).map((s) => ({
          text: s.trim(),
          chapter: activeTopic,
        }))
      : []),
  ].filter(
    (item) =>
      item.text.length > 28 &&
      item.text.length < 340 &&
      !isPdfSyntaxOrBinaryLine(item.text) &&
      !isTocOrBoilerplateLine(item.text)
  );

  const seenSent = new Set<string>();
  const uniqueSentences = sentencesSource.filter((item) => {
    const key = item.text.toLowerCase().slice(0, 48);
    if (seenSent.has(key)) return false;
    seenSent.add(key);
    return true;
  });

  const letters =
    params.pgOptionsCount === 3
      ? ['A', 'B', 'C']
      : params.pgOptionsCount === 4
      ? ['A', 'B', 'C', 'D']
      : ['A', 'B', 'C', 'D', 'E'];

  const totalQ = Math.min(Math.max(params.questionCount || 10, 5), 25);
  const questions: PdfGeneratedQuestion[] = [];

  for (let i = 0; i < totalQ; i++) {
    const factItem =
      uniqueSentences.length > 0
        ? uniqueSentences[i % uniqueSentences.length]
        : {
            text: `Konsep utama pada ${activeTopic} dalam mata pelajaran ${params.subject} (${params.gradeLabel}).`,
            chapter: effectiveChapters[0]?.title || activeTopic,
          };

    const altItem1 =
      uniqueSentences.length > 1
        ? uniqueSentences[(i + 1) % uniqueSentences.length].text
        : `Pernyataan umum yang tidak menjelaskan inti ${activeTopic}.`;
    const altItem2 =
      uniqueSentences.length > 2
        ? uniqueSentences[(i + 2) % uniqueSentences.length].text
        : `Kesimpulan parsial yang belum sesuai dengan uraian dokumen.`;

    const isIsian = i % 5 === 3;
    const isEssay = i % 5 === 4;
    const cogLevels = ['C2', 'C3', 'C4', 'C3', 'C4'];
    const diffs: ('Mudah' | 'Sedang' | 'Sulit')[] = ['Mudah', 'Sedang', 'Sulit', 'Sedang', 'Sulit'];
    const level = cogLevels[i % cogLevels.length];
    const difficultyLabel = diffs[i % diffs.length];

    const words = factItem.text.split(/\s+/).filter((w) => w.replace(/[^a-zA-Z]/g, '').length >= 5);
    const keyTerm = (words[Math.min(3, Math.max(0, words.length - 1))] || activeTopic).replace(
      /[.,;:?!()"']/g,
      ''
    );

    if (isIsian) {
      const escapedTerm = keyTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const masked = factItem.text.replace(new RegExp(`\\b${escapedTerm}\\b`, 'i'), '..................');
      questions.push({
        chapterTitle: factItem.chapter,
        typeLabel: 'Isian Singkat',
        level,
        difficultyLabel,
        indicator: `Menentukan istilah kunci pada materi "${factItem.chapter}"`,
        stem:
          masked !== factItem.text
            ? `Berdasarkan materi "${factItem.chapter}", lengkapilah pernyataan berikut: ${masked}`
            : `Berdasarkan materi "${factItem.chapter}", istilah penting yang berkaitan dengan "${factItem.text.slice(0, 120)}" disebut ..................`,
        answerKey: keyTerm,
        coreConcept: `Pemahaman konsep "${keyTerm}" pada ${factItem.chapter}.`,
        stepAnalysis: [
          `Cermati konteks kalimat dari "${factItem.chapter}".`,
          `Istilah yang tepat melengkapi kalimat tersebut adalah "${keyTerm}".`,
        ],
        distractorNotes: 'Jawaban mengacu langsung pada teks materi dokumen PDF.',
      });
    } else if (isEssay) {
      questions.push({
        chapterTitle: factItem.chapter,
        typeLabel: 'Essay / Uraian',
        level: 'C4',
        difficultyLabel: 'Sulit',
        indicator: `Menjelaskan konsep inti dan penerapan materi "${factItem.chapter}"`,
        stem: `Cermati uraian materi dari "${factItem.chapter}" berikut: "${factItem.text}". Jelaskan makna pernyataan tersebut dan berikan satu contoh penerapannya dalam kehidupan sehari-hari!`,
        answerKey: `Penjelasan runtut memuat konsep "${keyTerm}" beserta contoh relevan.`,
        coreConcept: `Elaborasi pemahaman mendalam terhadap ${factItem.chapter}.`,
        stepAnalysis: [
          `Uraikan pengertian pokok berdasarkan materi "${factItem.text.slice(0, 90)}...".`,
          `Sertakan minimal satu contoh konkret sesuai konteks ${params.gradeLabel}.`,
        ],
        distractorNotes: 'Rubrik penilaian menilai ketepatan konsep (60%) dan relevansi contoh (40%).',
      });
    } else {
      const correctPos = i % letters.length;
      const cleanCorrect = factItem.text.slice(0, 160);
      const distractors = [
        `Pernyataan yang bertentangan dengan pembahasan "${altItem1.slice(0, 100)}".`,
        `Pernyataan kurang tepat karena mengabaikan peran "${keyTerm}" dalam ${factItem.chapter}.`,
        `Kesimpulan yang tertukar dengan materi "${altItem2.slice(0, 95)}".`,
        `Asumsi umum yang tidak sesuai dengan uraian pada ${factItem.chapter}.`,
      ];
      let dIdx = 0;
      const options = letters.map((ltr, idx) => {
        if (idx === correctPos) {
          return `${ltr}. ${cleanCorrect}`;
        }
        const d = distractors[dIdx % distractors.length];
        dIdx++;
        return `${ltr}. ${d}`;
      });

      questions.push({
        chapterTitle: factItem.chapter,
        typeLabel: 'Pilihan Ganda',
        level,
        difficultyLabel,
        indicator: `Menganalisis konsep pada "${factItem.chapter}"`,
        stem: `Berdasarkan isi materi "${factItem.chapter}" (${params.subject}), pernyataan berikut yang paling tepat dan sesuai dengan pembahasan dokumen adalah ....`,
        options,
        answerKey: letters[correctPos],
        coreConcept: cleanCorrect,
        stepAnalysis: [
          `Rujuk kembali uraian materi pada "${factItem.chapter}".`,
          `Opsi ${letters[correctPos]} sesuai langsung dengan konsep pada dokumen.`,
        ],
        distractorNotes: 'Opsi pengecoh lainnya mengandung pembalikan makna atau pernyataan tidak sesuai teks.',
      });
    }
  }

  return {
    fileName: params.fileName,
    fileSizeBytes: params.fileSizeBytes,
    extractedText: cleanExtracted,
    documentTitle: cleanFileTitle || activeTopic,
    detectedTopic: effectiveChapters[0]?.title || activeTopic,
    learningObjective: `Peserta didik mampu memahami dan menganalisis konsep inti pada "${activeTopic}" berdasarkan dokumen referensi ${params.subject}.`,
    summaryMarkdown: summarySections.join('\n\n'),
    chapters: params.chapters,
    questions,
    selectedChapters: params.selectedChapters,
    aiAvailable: false,
  };
}
