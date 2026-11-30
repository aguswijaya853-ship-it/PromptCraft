import React, { useRef } from 'react';
import { Download, Upload, Trash2, ImagePlus, Sparkles, Loader2 } from 'lucide-react';
import {
  getVisualDesignStyleByLabel,
  getQuestionImageDimensions,
  QuestionImageAlign,
  QuestionImageSize,
  VisualDesignStyleOption,
} from '../data/examGeneratorData';

export type ExamVisualRole = 'ilustrasi' | 'diagram' | 'petaKonsep';

interface ExamVisualRendererProps {
  visualRole: ExamVisualRole;
  designStyleLabel: string;
  questionNumber: number;
  subject: string;
  topic: string;
  gradeLabel: string;
  compact?: boolean;
  showDownload?: boolean;
  formalPrint?: boolean;
  imageAlign?: QuestionImageAlign;
  imageSize?: QuestionImageSize;
  customImageDataUrl?: string;
  onUploadCustomImage?: (file: File) => void;
  onRemoveCustomImage?: () => void;
  onGenerateAiImage?: () => void;
  isGeneratingAiImage?: boolean;
}

export function getVisualRoleTitle(role: ExamVisualRole): string {
  switch (role) {
    case 'diagram':
      return 'Diagram & Grafik Data';
    case 'petaKonsep':
      return 'Peta Konsep & Alur Visual';
    case 'ilustrasi':
    default:
      return 'Ilustrasi Edukatif AI';
  }
}

export function buildStyledImagePrompt(
  designStyleLabel: string,
  visualRole: ExamVisualRole,
  questionNumber: number,
  subject: string,
  topic: string,
  gradeLabel: string,
  questionContext?: {
    stem?: string;
    options?: string[];
    coreConcept?: string;
    visualPrompt?: string;
    chapterTitle?: string;
  }
): string {
  const styleObj = getVisualDesignStyleByLabel(designStyleLabel);
  const roleLabel = getVisualRoleTitle(visualRole);

  const roleFocus =
    visualRole === 'diagram'
      ? `Sertakan diagram batang, grafik perbandingan, atau tabel pengamatan berlabel jelas yang memuat data relevan untuk dianalisis siswa saat menjawab soal.`
      : visualRole === 'petaKonsep'
      ? `Sertakan bagan peta konsep hierarkis atau siklus alur bertahap dengan satu kotak rumpang bertanda [?] untuk dilengkapi siswa.`
      : `Sertakan adegan ilustrasi edukatif kontekstual yang menggambarkan objek, tokoh, atau peristiwa sesuai isi pertanyaan tanpa membocorkan kunci jawaban.`;

  const cleanStem = (questionContext?.stem || '')
    .replace(/^Perhatikan\s+(?:ilustrasi|diagram|peta konsep)[^!.]*[!.]\s*/i, '')
    .trim();
  const stemSummary = cleanStem ? cleanStem.slice(0, 260) : '';
  const conceptSummary = (questionContext?.coreConcept || '').trim().slice(0, 180);
  const customScene = questionContext?.visualPrompt?.trim() || '';
  const chapterNote = questionContext?.chapterTitle
    ? ` (Fokus Bab: ${questionContext.chapterTitle})`
    : '';
  const optionsHint =
    Array.isArray(questionContext?.options) && questionContext.options.length > 0
      ? `\nKonteks Unsur/Objek Terkait Soal (JANGAN tandai mana yang benar): ${questionContext.options
          .map((o) => o.replace(/^[A-E]\.\s*/i, '').trim())
          .filter(Boolean)
          .slice(0, 4)
          .join(' | ')
          .slice(0, 220)}`
      : '';

  const questionMatchLines: string[] = [];
  if (customScene) {
    questionMatchLines.push(`Adegan Visual Spesifik Soal #${questionNumber}: ${customScene}`);
  }
  if (stemSummary) {
    questionMatchLines.push(`Kesesuaian Isi Soal #${questionNumber}: "${stemSummary}"`);
  } else if (conceptSummary) {
    questionMatchLines.push(`Fokus Konsep Soal #${questionNumber}: ${conceptSummary}`);
  }

  return `Buat gambar stimulus soal nomor ${questionNumber} bertipe "${roleLabel}" untuk mata pelajaran ${subject} tingkat ${gradeLabel} tentang topik "${topic}"${chapterNote}.
Gaya Desain Gambar Wajib: ${styleObj.index}. ${styleObj.label}.
Palet & Arahan Gaya Visual: ${styleObj.promptDirective} (Latar ${styleObj.bgHex}, Aksen ${styleObj.accentHex}, Garis ${styleObj.borderHex}, Teks ${styleObj.textHex}).
Kebutuhan Peran Visual: ${roleFocus}${
    questionMatchLines.length > 0 ? `\n${questionMatchLines.join('\n')}` : ''
  }${optionsHint}
Ketentuan Cetak Workbook: komposisi rasio 16:9 / 4:3, objek proporsional, label Bahasa Indonesia jelas terbaca, bebas bocoran kunci jawaban, tanpa watermark.`;
}

export async function renderSanitizedSvgToPngDataUrl(svgDataUrlOrMarkup: string): Promise<string> {
  const src = svgDataUrlOrMarkup.trim().startsWith('<svg')
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgDataUrlOrMarkup)}`
    : svgDataUrlOrMarkup;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 960;
        canvas.height = 540;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/png'));
          return;
        }
      } catch {
        // fallback to svg dataUrl
      }
      resolve(src);
    };
    img.onerror = () => resolve(src);
    img.src = src;
  });
}

function downloadSvgAsPng(svgElement: SVGSVGElement | null, fileName: string) {
  if (!svgElement) return;
  const serializer = new XMLSerializer();
  const svgStr = serializer.serializeToString(svgElement);
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const pngUrl = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = pngUrl;
      a.download = `${fileName.replace(/[/\\?%*:|"<>]/g, '-')}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
    URL.revokeObjectURL(url);
  };
  img.src = url;
}

export const ExamVisualRenderer: React.FC<ExamVisualRendererProps> = ({
  visualRole,
  designStyleLabel,
  questionNumber,
  subject,
  topic,
  gradeLabel,
  compact = false,
  showDownload = true,
  formalPrint = false,
  imageAlign = 'center',
  imageSize = 'medium',
  customImageDataUrl,
  onUploadCustomImage,
  onRemoveCustomImage,
  onGenerateAiImage,
  isGeneratingAiImage = false,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const styleObj: VisualDesignStyleOption = getVisualDesignStyleByLabel(designStyleLabel);
  const dimSpec = getQuestionImageDimensions(imageSize);
  const alignFlexClass =
    imageAlign === 'left'
      ? 'justify-start'
      : imageAlign === 'right'
      ? 'justify-end'
      : 'justify-center';
  const alignTextClass =
    imageAlign === 'left'
      ? 'text-left'
      : imageAlign === 'right'
      ? 'text-right'
      : 'text-center';
  const roleLabel = getVisualRoleTitle(visualRole);
  const shortTopic = topic.length > 42 ? topic.slice(0, 42) + '…' : topic;
  const shortSubject = subject.length > 26 ? subject.slice(0, 26) + '…' : subject;

  const isDarkCanvas =
    styleObj.renderTheme === 'chalkboard' ||
    styleObj.renderTheme === 'pixel-art' ||
    styleObj.renderTheme === 'scifi' ||
    styleObj.renderTheme === 'blueprint' ||
    styleObj.renderTheme === 'dark-mode';

  const secondaryFill = isDarkCanvas ? 'rgba(255,255,255,0.12)' : '#ffffff';
  const mutedStroke = isDarkCanvas ? 'rgba(255,255,255,0.28)' : styleObj.borderHex;

  const renderStyleDecorations = () => {
    switch (styleObj.renderTheme) {
      case 'blueprint':
      case 'scifi':
        return (
          <g opacity="0.28">
            {[20, 40, 60, 80, 100, 120, 140, 160, 180, 200, 220].map((x) => (
              <line key={`vx-${x}`} x1={x} y1="0" x2={x} y2="135" stroke={styleObj.accentHex} strokeWidth="0.6" />
            ))}
            {[20, 40, 60, 80, 100, 120].map((y) => (
              <line key={`hz-${y}`} x1="0" y1={y} x2="240" y2={y} stroke={styleObj.accentHex} strokeWidth="0.6" />
            ))}
          </g>
        );
      case 'chalkboard':
        return (
          <g>
            <rect x="4" y="4" width="232" height="127" rx="6" fill="none" stroke="#92400e" strokeWidth="4" />
            <line x1="20" y1="122" x2="220" y2="122" stroke="rgba(255,255,255,0.25)" strokeDasharray="4 3" />
          </g>
        );
      case 'sketchnotes':
        return (
          <g opacity="0.45">
            {[24, 42, 60, 78, 96, 114].map((y) => (
              <line key={y} x1="8" y1={y} x2="232" y2={y} stroke="#93c5fd" strokeWidth="0.7" />
            ))}
            <line x1="24" y1="8" x2="24" y2="127" stroke="#fca5a5" strokeWidth="1" />
          </g>
        );
      case 'paper-craft':
      case 'origami':
        return (
          <g opacity="0.55">
            <polygon points="0,0 56,0 0,34" fill={styleObj.borderHex} />
            <polygon points="240,135 186,135 240,98" fill={styleObj.accentHex} opacity="0.35" />
          </g>
        );
      case 'batik':
      case 'nusantara':
        return (
          <g opacity="0.35">
            <circle cx="14" cy="14" r="10" fill="none" stroke={styleObj.accentHex} strokeWidth="1.5" strokeDasharray="2 2" />
            <circle cx="226" cy="121" r="10" fill="none" stroke={styleObj.accentHex} strokeWidth="1.5" strokeDasharray="2 2" />
          </g>
        );
      case 'pop-art':
      case 'anime':
        return (
          <g opacity="0.22">
            {[16, 28, 40, 52].map((x) =>
              [16, 28].map((y) => (
                <circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" fill={styleObj.accentHex} />
              ))
            )}
          </g>
        );
      case 'watercolor':
      case 'kawaii':
        return (
          <g opacity="0.35">
            <circle cx="36" cy="30" r="24" fill={styleObj.borderHex} />
            <circle cx="204" cy="104" r="28" fill={styleObj.borderHex} />
          </g>
        );
      case 'pixel-art':
        return (
          <g opacity="0.35">
            {[0, 1, 2, 3].map((i) => (
              <rect key={i} x={8 + i * 10} y="8" width="6" height="6" fill={styleObj.accentHex} />
            ))}
          </g>
        );
      default:
        return (
          <g opacity="0.35">
            <circle cx="220" cy="20" r="18" fill={styleObj.borderHex} />
            <circle cx="18" cy="118" r="14" fill={styleObj.borderHex} />
          </g>
        );
    }
  };

  const renderRoleContent = () => {
    if (visualRole === 'diagram') {
      const bars = [
        { x: 42, h: 40, val: '42', lbl: 'A' },
        { x: 78, h: 66, val: '74', lbl: 'B' },
        { x: 114, h: 50, val: '56', lbl: 'C' },
        { x: 150, h: 78, val: '88', lbl: 'D' },
      ];
      return (
        <g>
          <line x1="30" y1="24" x2="30" y2="108" stroke={styleObj.textHex} strokeWidth="1.6" />
          <line x1="30" y1="108" x2="200" y2="108" stroke={styleObj.textHex} strokeWidth="1.6" />
          <line x1="30" y1="80" x2="200" y2="80" stroke={mutedStroke} strokeDasharray="3 2" />
          <line x1="30" y1="52" x2="200" y2="52" stroke={mutedStroke} strokeDasharray="3 2" />
          {bars.map((b, idx) => (
            <g key={b.lbl}>
              <rect
                x={b.x}
                y={108 - b.h}
                width="24"
                height={b.h}
                rx={styleObj.renderTheme === 'pixel-art' ? 0 : 4}
                fill={idx % 2 === 0 ? styleObj.accentHex : styleObj.borderHex}
                stroke={styleObj.textHex}
                strokeWidth={styleObj.renderTheme === 'pop-art' ? 1.5 : 0.6}
              />
              <text
                x={b.x + 12}
                y={103 - b.h}
                textAnchor="middle"
                fontSize="8"
                fontWeight="bold"
                fill={styleObj.textHex}
              >
                {b.val}
              </text>
              <text
                x={b.x + 12}
                y="120"
                textAnchor="middle"
                fontSize="8"
                fontWeight="bold"
                fill={styleObj.textHex}
              >
                Data {b.lbl}
              </text>
            </g>
          ))}
          <polyline
            fill="none"
            stroke={isDarkCanvas ? '#fde047' : '#e11d48'}
            strokeWidth="2"
            points="54,68 90,42 126,58 162,30"
          />
          <text x="192" y="24" textAnchor="end" fontSize="7.5" fontWeight="bold" fill={styleObj.accentHex}>
            Grafik Soal #{questionNumber}
          </text>
        </g>
      );
    }

    if (visualRole === 'petaKonsep') {
      return (
        <g>
          <rect
            x="66"
            y="16"
            width="108"
            height="24"
            rx={styleObj.renderTheme === 'pixel-art' ? 0 : 6}
            fill={styleObj.accentHex}
          />
          <text x="120" y="31" textAnchor="middle" fontSize="8.5" fontWeight="bold" fill={isDarkCanvas ? '#0f172a' : '#ffffff'}>
            KONSEP: {shortSubject.slice(0, 14)}
          </text>
          <line x1="94" y1="40" x2="54" y2="66" stroke={styleObj.textHex} strokeWidth="1.6" />
          <line x1="146" y1="40" x2="186" y2="66" stroke={styleObj.textHex} strokeWidth="1.6" />
          <rect
            x="16"
            y="66"
            width="78"
            height="24"
            rx="5"
            fill={secondaryFill}
            stroke={styleObj.accentHex}
            strokeWidth="1.5"
          />
          <text x="55" y="81" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.textHex}>
            Unsur Pokok 1
          </text>
          <rect
            x="146"
            y="66"
            width="78"
            height="24"
            rx="5"
            fill={secondaryFill}
            stroke={styleObj.accentHex}
            strokeWidth="1.5"
            strokeDasharray="3 2"
          />
          <text x="185" y="81" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            [ Lengkapi ? ]
          </text>
          <line x1="55" y1="90" x2="120" y2="106" stroke={mutedStroke} strokeWidth="1.3" />
          <line x1="185" y1="90" x2="120" y2="106" stroke={mutedStroke} strokeWidth="1.3" />
          <rect x="68" y="104" width="104" height="20" rx="5" fill={secondaryFill} stroke={mutedStroke} />
          <text x="120" y="117" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>
            Aplikasi Kontekstual
          </text>
        </g>
      );
    }

    // Default: Ilustrasi Edukatif tailored to style theme
    if (styleObj.renderTheme === 'comic') {
      return (
        <g>
          <rect x="14" y="16" width="66" height="102" rx="4" fill={secondaryFill} stroke={styleObj.textHex} strokeWidth="1.5" />
          <rect x="87" y="16" width="66" height="102" rx="4" fill={secondaryFill} stroke={styleObj.textHex} strokeWidth="1.5" />
          <rect x="160" y="16" width="66" height="102" rx="4" fill={secondaryFill} stroke={styleObj.textHex} strokeWidth="1.5" />
          <circle cx="47" cy="84" r="14" fill={styleObj.borderHex} stroke={styleObj.textHex} />
          <rect x="20" y="24" width="54" height="24" rx="6" fill={styleObj.bgHex} stroke={styleObj.accentHex} />
          <text x="47" y="39" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>Panel 1</text>
          <circle cx="120" cy="84" r="14" fill={styleObj.accentHex} opacity="0.8" />
          <rect x="93" y="24" width="54" height="24" rx="6" fill={styleObj.bgHex} stroke={styleObj.accentHex} />
          <text x="120" y="39" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>Amati!</text>
          <circle cx="193" cy="84" r="14" fill={styleObj.borderHex} stroke={styleObj.textHex} />
          <rect x="166" y="24" width="54" height="24" rx="6" fill={styleObj.bgHex} stroke={styleObj.accentHex} />
          <text x="193" y="39" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>Simpulan?</text>
        </g>
      );
    }

    if (styleObj.renderTheme === '3d-iso' || styleObj.renderTheme === '3d-render' || styleObj.renderTheme === 'low-poly') {
      return (
        <g>
          <polygon points="44,44 90,26 136,44 90,62" fill={styleObj.borderHex} stroke={styleObj.textHex} strokeWidth="1.3" />
          <polygon points="44,44 90,62 90,104 44,86" fill={styleObj.accentHex} stroke={styleObj.textHex} strokeWidth="1.3" />
          <polygon points="90,62 136,44 136,86 90,104" fill={secondaryFill} stroke={styleObj.textHex} strokeWidth="1.3" />
          <rect x="148" y="24" width="76" height="84" rx="8" fill={secondaryFill} stroke={styleObj.accentHex} strokeWidth="1.3" />
          <text x="186" y="46" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            STIMULUS 3D
          </text>
          <text x="186" y="64" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>
            Soal #{questionNumber}
          </text>
          <text x="186" y="82" textAnchor="middle" fontSize="7" fill={styleObj.textHex}>
            {gradeLabel.slice(0, 14)}
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'lab' || styleObj.renderTheme === 'botanical') {
      return (
        <g>
          <path d="M52,24 L68,24 L68,46 L86,98 L34,98 L52,46 Z" fill={styleObj.borderHex} stroke={styleObj.textHex} strokeWidth="1.6" />
          <path d="M40,78 L80,78 L84,96 L36,96 Z" fill={styleObj.accentHex} opacity="0.75" />
          <circle cx="56" cy="70" r="3" fill={secondaryFill} />
          <circle cx="64" cy="60" r="2.5" fill={secondaryFill} />
          <rect x="104" y="24" width="118" height="84" rx="8" fill={secondaryFill} stroke={styleObj.accentHex} strokeWidth="1.5" />
          <text x="163" y="46" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            PENGAMATAN #{questionNumber}
          </text>
          <text x="163" y="64" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>
            {shortSubject.slice(0, 20)}
          </text>
          <rect x="118" y="76" width="90" height="18" rx="4" fill={styleObj.bgHex} stroke={mutedStroke} />
          <text x="163" y="88" textAnchor="middle" fontSize="7" fontWeight="bold" fill={styleObj.textHex}>
            Amati Hasil Uji / Spesimen
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'chalkboard') {
      return (
        <g>
          <circle cx="52" cy="58" r="20" fill="none" stroke="#fde047" strokeWidth="1.8" strokeDasharray="4 2" />
          <path d="M38,96 Q52,78 66,96" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" />
          <rect x="90" y="22" width="132" height="86" rx="4" fill="none" stroke="#ffffff" strokeWidth="1.4" strokeDasharray="6 3" />
          <text x="156" y="44" textAnchor="middle" fontSize="8.5" fontWeight="bold" fill="#fde047">
            PAPAN TULIS SOAL #{questionNumber}
          </text>
          <text x="156" y="64" textAnchor="middle" fontSize="8" fill="#ffffff">
            {shortSubject.slice(0, 22)}
          </text>
          <line x1="108" y1="76" x2="204" y2="76" stroke="rgba(255,255,255,0.45)" strokeWidth="1" />
          <text x="156" y="92" textAnchor="middle" fontSize="7" fill="#e2e8f0">
            Gaya #{styleObj.index}: Chalkboard
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'blueprint' || styleObj.renderTheme === 'scifi') {
      return (
        <g>
          <circle cx="56" cy="64" r="24" fill="none" stroke={styleObj.accentHex} strokeWidth="1.5" strokeDasharray="3 2" />
          <circle cx="56" cy="64" r="10" fill="none" stroke={styleObj.borderHex} strokeWidth="1" />
          <line x1="26" y1="64" x2="86" y2="64" stroke={styleObj.accentHex} strokeWidth="0.9" />
          <line x1="56" y1="34" x2="56" y2="94" stroke={styleObj.accentHex} strokeWidth="0.9" />
          <rect x="98" y="22" width="124" height="88" fill="rgba(15,23,42,0.4)" stroke={styleObj.accentHex} strokeWidth="1.4" />
          <text x="160" y="44" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            SCHEMATIC #{questionNumber}
          </text>
          <text x="160" y="64" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>
            {shortSubject.slice(0, 20)}
          </text>
          <text x="160" y="84" textAnchor="middle" fontSize="7" fill={styleObj.borderHex}>
            {styleObj.renderTheme === 'scifi' ? 'FUTURISTIC HUD' : 'TECHNICAL SPEC'}
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'pixel-art') {
      return (
        <g>
          <rect x="26" y="34" width="16" height="16" fill={styleObj.accentHex} />
          <rect x="42" y="34" width="16" height="16" fill={styleObj.borderHex} />
          <rect x="26" y="50" width="32" height="32" fill={styleObj.accentHex} />
          <rect x="34" y="58" width="6" height="6" fill="#0f172a" />
          <rect x="44" y="58" width="6" height="6" fill="#0f172a" />
          <rect x="86" y="22" width="136" height="88" fill={secondaryFill} stroke={styleObj.accentHex} strokeWidth="2.5" />
          <text x="154" y="48" textAnchor="middle" fontSize="8.5" fontWeight="bold" fill={styleObj.accentHex}>
            QUEST SOAL #{questionNumber}
          </text>
          <text x="154" y="68" textAnchor="middle" fontSize="7.5" fontWeight="bold" fill={styleObj.textHex}>
            {shortSubject.slice(0, 20)}
          </text>
          <rect x="108" y="82" width="92" height="14" fill={styleObj.accentHex} />
          <text x="154" y="92" textAnchor="middle" fontSize="7" fontWeight="bold" fill="#0f172a">
            PIXEL MODE 8-BIT
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'batik' || styleObj.renderTheme === 'nusantara') {
      return (
        <g>
          <path d="M56,28 L78,50 L56,72 L34,50 Z" fill={styleObj.borderHex} stroke={styleObj.accentHex} strokeWidth="2" />
          <circle cx="56" cy="50" r="8" fill={styleObj.accentHex} />
          <path d="M28,96 Q56,74 84,96" fill="none" stroke={styleObj.accentHex} strokeWidth="2.5" />
          <rect x="96" y="22" width="128" height="88" rx="8" fill={secondaryFill} stroke={styleObj.accentHex} strokeWidth="2" />
          <text x="160" y="44" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            NUSANTARA #{questionNumber}
          </text>
          <text x="160" y="64" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.textHex}>
            {shortSubject.slice(0, 20)}
          </text>
          <rect x="112" y="78" width="96" height="18" rx="9" fill={styleObj.bgHex} stroke={styleObj.borderHex} />
          <text x="160" y="90" textAnchor="middle" fontSize="7" fontWeight="bold" fill={styleObj.textHex}>
            Gaya #{styleObj.index}: {styleObj.renderTheme.toUpperCase()}
          </text>
        </g>
      );
    }

    if (styleObj.renderTheme === 'treasure-map' || styleObj.renderTheme === 'vintage') {
      return (
        <g>
          <path d="M26,90 C44,50 66,95 84,42" fill="none" stroke={styleObj.accentHex} strokeWidth="2.2" strokeDasharray="4 3" />
          <circle cx="26" cy="90" r="5" fill={styleObj.borderHex} stroke={styleObj.accentHex} />
          <text x="84" y="42" textAnchor="middle" fontSize="14" fontWeight="bold" fill="#b91c1c">✕</text>
          <rect x="102" y="22" width="122" height="88" rx="6" fill={secondaryFill} stroke={styleObj.accentHex} strokeWidth="1.6" strokeDasharray="5 2" />
          <text x="163" y="44" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.accentHex}>
            MISI SOAL #{questionNumber}
          </text>
          <text x="163" y="64" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.textHex}>
            {shortSubject.slice(0, 20)}
          </text>
          <text x="163" y="88" textAnchor="middle" fontSize="7" fontWeight="bold" fill={styleObj.textHex}>
            Gaya #{styleObj.index}: {styleObj.id.replace(/-/g, ' ').slice(0, 18)}
          </text>
        </g>
      );
    }

    return (
      <g>
        <circle cx="54" cy="48" r="22" fill={styleObj.borderHex} stroke={styleObj.accentHex} strokeWidth="2" />
        <path d="M24,104 C38,74 70,74 84,104 Z" fill={styleObj.accentHex} opacity="0.85" />
        <rect
          x="96"
          y="20"
          width="126"
          height="92"
          rx={styleObj.renderTheme === 'paper-craft' || styleObj.renderTheme === 'origami' ? 2 : 10}
          fill={secondaryFill}
          stroke={styleObj.accentHex}
          strokeWidth={styleObj.renderTheme === 'pop-art' ? 2.4 : 1.6}
        />
        <text x="159" y="42" textAnchor="middle" fontSize="8.5" fontWeight="bold" fill={styleObj.accentHex}>
          ILUSTRASI SOAL #{questionNumber}
        </text>
        <text x="159" y="60" textAnchor="middle" fontSize="8" fontWeight="bold" fill={styleObj.textHex}>
          {shortSubject.slice(0, 22)}
        </text>
        <rect x="110" y="74" width="98" height="22" rx="5" fill={styleObj.bgHex} stroke={mutedStroke} />
        <text x="159" y="88" textAnchor="middle" fontSize="7" fontWeight="bold" fill={styleObj.textHex}>
          Gaya #{styleObj.index}: {styleObj.id.replace(/-/g, ' ').slice(0, 18)}
        </text>
      </g>
    );
  };

  if (formalPrint) {
    return (
      <div className="my-2 rounded-lg border border-slate-300 bg-white p-2 space-y-1.5">
        <div className={`w-full flex ${alignFlexClass}`}>
          {customImageDataUrl ? (
            <img
              src={customImageDataUrl}
              alt={`Gambar Soal ${questionNumber}`}
              style={{
                width: imageSize === 'full' ? '100%' : `${dimSpec.widthPx}px`,
                maxWidth: '100%',
                maxHeight: `${dimSpec.maxHeightPx}px`,
              }}
              className="h-auto object-contain rounded"
            />
          ) : (
            <div
              className="aspect-16/9 rounded border overflow-hidden"
              style={{
                width: imageSize === 'full' ? '100%' : `${dimSpec.widthPx}px`,
                maxWidth: '100%',
                borderColor: '#cbd5e1',
                backgroundColor: styleObj.bgHex,
              }}
            >
              <svg ref={svgRef} viewBox="0 0 240 135" className="w-full h-full">
                <rect width="240" height="135" fill={styleObj.bgHex} />
                {renderStyleDecorations()}
                {renderRoleContent()}
              </svg>
            </div>
          )}
        </div>
        <div className={`${alignTextClass} text-[10pt] italic text-slate-700`}>
          Gambar {questionNumber}. {customImageDataUrl ? `Ilustrasi Soal #${questionNumber}` : `${roleLabel} — ${shortTopic}`}
        </div>
        {(showDownload || onUploadCustomImage || onGenerateAiImage) && (
          <div
            data-html2canvas-ignore="true"
            className="print:hidden pt-0.5 flex flex-wrap items-center justify-center gap-1.5"
          >
            {onGenerateAiImage && (
              <button
                type="button"
                disabled={isGeneratingAiImage}
                onClick={onGenerateAiImage}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 disabled:opacity-60 text-white text-[10.5px] font-extrabold shadow-2xs transition"
              >
                {isGeneratingAiImage ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3" />
                )}
                <span>{isGeneratingAiImage ? 'Membuat...' : 'Generate AI'}</span>
              </button>
            )}
            {onUploadCustomImage && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUploadCustomImage(f);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10.5px] font-extrabold transition ${
                    customImageDataUrl
                      ? 'bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900'
                      : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs'
                  }`}
                >
                  {customImageDataUrl ? (
                    <>
                      <Upload className="w-3 h-3" />
                      <span>Ganti Gambar</span>
                    </>
                  ) : (
                    <>
                      <ImagePlus className="w-3 h-3" />
                      <span>Upload Gambar</span>
                    </>
                  )}
                </button>
              </>
            )}
            {customImageDataUrl && onRemoveCustomImage && (
              <button
                type="button"
                onClick={onRemoveCustomImage}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-[10.5px] font-bold text-rose-700 transition"
              >
                <Trash2 className="w-3 h-3" />
                <span>Hapus</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="my-2 rounded-xl border p-2.5 flex flex-col gap-2"
      style={{
        backgroundColor: customImageDataUrl ? '#ffffff' : isDarkCanvas ? '#f8fafc' : styleObj.bgHex,
        borderColor: customImageDataUrl ? '#cbd5e1' : styleObj.borderHex,
      }}
    >
      <div className={`w-full flex ${alignFlexClass}`}>
        {customImageDataUrl ? (
          <div
            className="rounded-lg overflow-hidden border border-slate-200 bg-white flex items-center justify-center p-1"
            style={{
              width: imageSize === 'full' ? '100%' : `${dimSpec.widthPx}px`,
              maxWidth: '100%',
            }}
          >
            <img
              src={customImageDataUrl}
              alt={`Gambar Stimulus Soal ${questionNumber}`}
              style={{ maxHeight: `${dimSpec.maxHeightPx}px` }}
              className="w-full h-auto object-contain rounded"
            />
          </div>
        ) : (
          <div
            className="aspect-16/9 rounded-lg overflow-hidden border shadow-2xs"
            style={{
              width: imageSize === 'full' ? '100%' : `${dimSpec.widthPx}px`,
              maxWidth: '100%',
              borderColor: styleObj.borderHex,
              backgroundColor: styleObj.bgHex,
            }}
          >
            <svg ref={svgRef} viewBox="0 0 240 135" className="w-full h-full">
              <rect width="240" height="135" fill={styleObj.bgHex} />
              {renderStyleDecorations()}
              {renderRoleContent()}
            </svg>
          </div>
        )}
      </div>

      {/* Metadata & Upload/Download Controls (hidden when printed or exported) */}
      <div data-html2canvas-ignore="true" className="print:hidden min-w-0 flex-1 space-y-1.5">
        {!customImageDataUrl && (
          <div className={`flex flex-wrap items-center gap-1.5 ${alignFlexClass}`}>
            <span
              className="px-2 py-0.5 rounded-md text-white text-[10px] font-black"
              style={{
                backgroundColor: styleObj.accentHex === '#fde047' ? '#047857' : styleObj.accentHex,
              }}
            >
              {roleLabel}
            </span>
            <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-800 text-[10px] font-bold">
              Gaya #{styleObj.index}
            </span>
            {!compact && (
              <span className="text-[10.5px] font-semibold text-slate-700">
                {shortSubject} — &ldquo;{shortTopic}&rdquo;
              </span>
            )}
          </div>
        )}

        {(showDownload || onUploadCustomImage || onGenerateAiImage) && (
          <div
            className={`pt-0.5 flex flex-wrap items-center gap-1.5 ${alignFlexClass}`}
          >
            {onGenerateAiImage && (
              <button
                type="button"
                disabled={isGeneratingAiImage}
                onClick={onGenerateAiImage}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 disabled:opacity-60 text-white text-[10.5px] font-extrabold shadow-2xs transition"
              >
                {isGeneratingAiImage ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3" />
                )}
                <span>
                  {isGeneratingAiImage
                    ? 'Membuat Gambar...'
                    : customImageDataUrl
                    ? 'Generate Ulang AI'
                    : 'Generate Gambar AI'}
                </span>
              </button>
            )}

            {onUploadCustomImage && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUploadCustomImage(f);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10.5px] font-extrabold transition ${
                    customImageDataUrl
                      ? 'bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900'
                      : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs'
                  }`}
                >
                  {customImageDataUrl ? (
                    <>
                      <Upload className="w-3 h-3" />
                      <span>Ganti Gambar</span>
                    </>
                  ) : (
                    <>
                      <ImagePlus className="w-3 h-3" />
                      <span>Upload Gambar</span>
                    </>
                  )}
                </button>
              </>
            )}

            {customImageDataUrl && onRemoveCustomImage && (
              <button
                type="button"
                onClick={onRemoveCustomImage}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-[10.5px] font-bold text-rose-700 transition"
              >
                <Trash2 className="w-3 h-3" />
                <span>Hapus</span>
              </button>
            )}

            {showDownload && !customImageDataUrl && (
              <button
                type="button"
                onClick={() =>
                  downloadSvgAsPng(
                    svgRef.current,
                    `Gambar-Soal-${questionNumber}-${styleObj.id}`
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-[10.5px] font-bold text-slate-800 transition"
              >
                <Download className="w-3 h-3 text-emerald-600" />
                <span>Unduh PNG</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
