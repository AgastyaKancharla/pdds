import { MOCK_DISEASES, MOCK_CROPS, SAMPLE_CROP_IMAGE } from './mockData';
import { supabase } from './supabase';
import type { UrgencyColor, DetectionFailureReason } from '../types/database';
import type { DiagnosticTier, NormalizedDiagnosis } from './ai/types';
import { validateAndNormalizeAiResponse, createFallbackDiagnosis } from './ai/validator';
import { hasOnDeviceModel, classifyWithOnDeviceModel } from './ai/onDeviceRegistry';
import { getCropKnowledge, getAllSupportedCrops } from './knowledge';

/**
 * Where the crop name on a result came from:
 *  - 'user_selected': the farmer picked it on the "Which crop is this?" screen and a per-crop
 *    on-device model was run on that assumption. The on-device models CANNOT tell what plant
 *    a photo shows (they have no "not this crop" class), so the UI must never present this
 *    as an identification.
 *  - 'ai_identified': the general cloud AI looked at the photo and named the plant itself.
 */
export type CropSource = 'user_selected' | 'ai_identified';

/** Fields shared by every detection result describing how trustworthy the crop name is. */
interface CropProvenanceFields {
  cropSource?: CropSource;
  /**
   * Optional bilingual notice the result screen shows prominently, e.g. "You picked
   * Groundnut, but this photo doesn't look like Groundnut" or "couldn't double-check the
   * plant". Absent when there's nothing to warn about.
   */
  cropNoticeEn?: string;
  cropNoticeTe?: string;
}

export interface DetectionSuccess extends CropProvenanceFields {
  detected: true;
  cropId: string;
  diseaseId: string;
  cropNameEn?: string;
  cropNameTe?: string;
  confidence?: number;
  isDemoSample?: boolean;
  diagnosticTier?: DiagnosticTier;
  normalizedDiagnosis?: NormalizedDiagnosis;
}

export interface DetectionFailure extends CropProvenanceFields {
  detected: false;
  reason: DetectionFailureReason;
  messageEn: string;
  messageTe: string;
  cropNameEn?: string;
  cropNameTe?: string;
  cropId?: string;
  isDemoSample?: boolean;
  diagnosticTier?: DiagnosticTier;
  normalizedDiagnosis?: NormalizedDiagnosis;
}

export type DetectionResult = DetectionSuccess | DetectionFailure;

/**
 * Master switch for the CLOUD photo -> AI gateway call (OpenRouter, via the `detect-crop`
 * Supabase Edge Function). Turned on 2026-10-18 once a funded OPENROUTER_API_KEY was
 * configured as an Edge Function secret -- an explicit, informed decision made knowing the
 * underlying general-purpose vision LLM's accuracy has never been measured against real AP
 * crop photos (see data/evaluation_manifest.json — 400 fixtures specified, 0 verified on
 * disk). Every result from this path is still tagged 'ai_preliminary_hypothesis' and carries
 * the existing "confirm with RBK before spraying" disclaimer -- it is never presented as
 * verified. Revisit turning this back off if real-world results look unreliable.
 *
 * This gates ONLY the cloud photo -> AI gateway call. It does not touch:
 *  - the on-device TFLite classifiers (see onDeviceRegistry.ts -- free, offline, run first
 *    and have their own confidence gate, independent of this flag),
 *  - the 🧪 demo/sample path (pure local mock data, see the isDemoSample branch above),
 *  - the bundled agricultural knowledge catalog (fully browsable offline), or
 *  - scan history / any other feature.
 */
let aiLiveDiagnosisEnabled = true;

/**
 * Test-only seam for exercising the gateway-dispatch branch below. Never call this from
 * application code — the real app always runs with the module default above.
 */
export function __setAiLiveDiagnosisEnabledForTests(enabled: boolean): void {
  aiLiveDiagnosisEnabled = enabled;
}

/**
 * Read-only check for UI code (e.g. ScanScreen) that wants to warn the farmer BEFORE they
 * take a photo, rather than after they wait through the "analyzing" spinner only to receive
 * the paused message. Intentionally has no corresponding public setter — only
 * __setAiLiveDiagnosisEnabledForTests (test-only) and the module constant above control it.
 */
export function isAiLiveDiagnosisEnabled(): boolean {
  return aiLiveDiagnosisEnabled;
}

/**
 * @deprecated Categorical urgency must be determined by validated disease catalog data, not raw AI confidence scores.
 * High confidence on a minor leaf spot should not be labeled urgent red, nor should low confidence on lethal blight be labeled green.
 * Retained for legacy backward compatibility.
 */
export function urgencyFromConfidence(confidence?: number): UrgencyColor {
  if (confidence === undefined || confidence === null) return 'yellow';
  if (confidence >= 0.75) return 'red';
  if (confidence >= 0.4) return 'yellow';
  return 'green';
}

export interface PixelEvaluation {
  isCrop: boolean;
  reason?: 'not_crop' | 'unclear';
}

/**
 * Fast client-side pixel degeneracy pre-screening.
 * Detects extreme non-photographic inputs (100% blank frames, completely transparent captures,
 * or zero-texture synthetic flat color blocks) before network dispatch.
 *
 * NOTE: Color hue (greenness) is NEVER used as a criterion for plant existence.
 * Necrotic brown foliar lesions, yellow chlorosis, purple anthocyanin, and white cotton bolls
 * must never be rejected by client-side heuristics.
 */
export function evaluatePixelBuffer(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): { isCrop: boolean; reason?: 'not_crop' | 'unclear' } {
  const totalPixels = width * height;
  if (totalPixels === 0) {
    return { isCrop: false, reason: 'unclear' };
  }

  let blankOrTransparentPixels = 0;
  let validPixelCount = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];

    // Transparent, over-saturated pure white or pitch black
    if (a < 15 || (r > 252 && g > 252 && b > 252) || (r < 4 && g < 4 && b < 4)) {
      blankOrTransparentPixels++;
    }

    if (a >= 40) {
      // Standard Rec. 601 luma
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      sumLuma += luma;
      sumLumaSq += luma * luma;
      validPixelCount++;
    }
  }

  // 1. Extreme degeneracy: >= 98% blank or transparent
  if (blankOrTransparentPixels / totalPixels >= 0.98) {
    return { isCrop: false, reason: 'unclear' };
  }

  // 2. Flat zero-texture artificial graphic test:
  // Natural field photos have luminance variance > 8. Synthetic flat color swatches have variance < 2.
  if (validPixelCount > 30) {
    const mean = sumLuma / validPixelCount;
    const variance = sumLumaSq / validPixelCount - mean * mean;
    if (variance < 4.0) {
      // Completely flat, single-color graphic block with zero texture
      return { isCrop: false, reason: 'not_crop' };
    }
  }

  // Allow all natural photographic foliage of any color (green, chlorotic yellow, necrotic brown, cotton white)
  return { isCrop: true };
}

function analyzeImageViaCanvas(imageUri: string): Promise<PixelEvaluation> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve({ isCrop: true });
  }

  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const size = 64;
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) {
            resolve({ isCrop: true });
            return;
          }

          ctx.drawImage(img, 0, 0, size, size);
          const imgData = ctx.getImageData(0, 0, size, size);
          const evaluation = evaluatePixelBuffer(imgData.data, size, size);
          resolve(evaluation);
        } catch {
          resolve({ isCrop: true });
        }
      };
      img.onerror = () => resolve({ isCrop: true });
      img.src = imageUri;
    } catch {
      resolve({ isCrop: true });
    }
  });
}

interface GatewayErrorBody {
  error?: string;
  userFacingMessageEn?: string;
  userFacingMessageTe?: string;
}

/**
 * Reads the JSON body of a failed Edge Function response. supabase-js reports a non-2xx
 * function response as an error whose `context` carries the underlying Response, so the
 * gateway's own explanation (e.g. the daily scan limit, with its reset time and RBK
 * referral) is only reachable this way. Returns null on anything unexpected — a diagnosis
 * is never derived from here, only an explanatory message, so failing to read it is
 * harmless and must never throw into the caller.
 */
async function readGatewayErrorBody(error: unknown): Promise<GatewayErrorBody | null> {
  try {
    const context = (error as { context?: unknown })?.context;
    if (!context || typeof context !== 'object') return null;
    const response = context as { json?: () => Promise<unknown> };
    if (typeof response.json !== 'function') return null;
    const body = await response.json();
    if (!body || typeof body !== 'object') return null;
    return body as GatewayErrorBody;
  } catch {
    return null;
  }
}

/**
 * Main crop disease detection function.
 * Dispatches request through secure server-side Supabase Edge Function gateway.
 * Zero direct calls to external AI APIs from the client.
 */
/**
 * A top on-device prediction below this confidence is treated as "not sure enough" and
 * falls through to the cloud gateway instead. Not a measured threshold -- these models have
 * no accuracy baseline against real AP field photos yet. Raised from 0.5 on 2026-11-29 after
 * a real non-groundnut leaf photo scanned with "Groundnut" selected came back "healthy":
 * with only 4-6 classes and softmax output, 0.5 was far too easy to clear on a photo the
 * model was never trained to see. Revisit once real usage data exists.
 */
const ON_DEVICE_CONFIDENCE_THRESHOLD = 0.7;

/**
 * The top prediction must also beat the runner-up by at least this much. Two classes close
 * together (e.g. 0.72 vs 0.25 is fine, 0.55 vs 0.40 is not) means the model is torn, which
 * is exactly what tends to happen on photos outside its training data.
 */
const ON_DEVICE_MIN_MARGIN = 0.2;

/**
 * Runs the crop's on-device TFLite classifier when one exists and the farmer told us which
 * crop this is. Returns null (meaning "fall through to the cloud gateway below") when: no
 * model is registered for this crop, the top prediction isn't confident enough, or the
 * classifier itself throws (e.g. the model/WASM assets failed to load). Never throws.
 */
async function runOnDeviceDetection(cropId: string, imageUri: string): Promise<DetectionResult | null> {
  try {
    const predictions = await classifyWithOnDeviceModel(cropId, imageUri);
    if (!predictions || predictions.length === 0) return null;

    const top = predictions[0];
    const runnerUpConfidence = predictions[1]?.confidence ?? 0;
    if (top.confidence < ON_DEVICE_CONFIDENCE_THRESHOLD) return null;
    if (top.confidence - runnerUpConfidence < ON_DEVICE_MIN_MARGIN) return null;

    const crop = getCropKnowledge(cropId);
    const cropNameEn = crop?.name_en;
    const cropNameTe = crop?.name_te;

    if (top.mapping.status === 'healthy') {
      return {
        detected: false,
        reason: 'healthy',
        messageEn:
          'Your plant looks healthy — the on-device model found no signs of disease or common pests in this photo.',
        messageTe:
          'మీ మొక్క ఆరోగ్యంగా కనిపిస్తోంది — ఈ ఫోటోలో పరికరంలోని మోడల్‌కు తెగులు లేదా సాధారణ పురుగుల సంకేతాలు కనిపించలేదు.',
        cropId,
        cropNameEn,
        cropNameTe,
        diagnosticTier: 'ai_preliminary_hypothesis',
      };
    }

    if (top.mapping.diseaseId) {
      return {
        detected: true,
        cropId,
        diseaseId: top.mapping.diseaseId,
        cropNameEn,
        cropNameTe,
        confidence: top.confidence,
        diagnosticTier: 'ai_preliminary_hypothesis',
      };
    }

    // The model recognized a real class (e.g. a pest not yet in the catalog) but there is no
    // treatment guide for it -- be honest about what was detected rather than silently
    // falling back to the cloud gateway or fabricating guidance for an unmapped class.
    const readableLabel = top.modelLabel.replace(/_/g, ' ');
    return {
      detected: false,
      reason: 'unclear',
      messageEn: `The on-device model detected "${readableLabel}", which doesn't have a treatment guide in this app yet. Please consult your Rythu Bharosa Kendra (RBK).`,
      messageTe: `పరికరంలోని మోడల్ "${readableLabel}" ను గుర్తించింది, దీనికి ఈ యాప్‌లో ఇంకా చికిత్సా మార్గదర్శకత్వం లేదు. దయచేసి మీ రైతు భరోసా కేంద్రం (RBK) ని సంప్రదించండి.`,
      cropId,
      cropNameEn,
      cropNameTe,
    };
  } catch (err) {
    console.warn('[HereForNature] On-device classification error, falling back to cloud gateway:', err);
    return null;
  }
}

type CropCheckVerdict = 'match' | 'mismatch' | 'unknown';

function normalizeCropName(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, '');
}

/** Maps a free-text crop name from the cloud AI (e.g. "Paddy", "Groundnut") to a catalog id. */
function findCatalogCropIdByName(cropNameEn?: string): string | undefined {
  if (!cropNameEn) return undefined;
  const wanted = normalizeCropName(cropNameEn);
  if (!wanted) return undefined;
  const crops = [...getAllSupportedCrops(), ...MOCK_CROPS];
  for (const crop of crops) {
    const parts = crop.name_en.split('/').map(normalizeCropName).filter(Boolean);
    if (parts.includes(wanted) || normalizeCropName(crop.name_en) === wanted) return crop.id;
  }
  return undefined;
}

/**
 * Decides whether the cloud AI's look at the photo agrees with the crop the farmer picked.
 * Only says 'mismatch' when the cloud gave a clear, different answer -- anything vague
 * (unavailable, unusable image, a crop name we can't map) is 'unknown', not a mismatch.
 */
function compareCloudCropWithSelection(cloud: DetectionResult, selectedCropId: string): CropCheckVerdict {
  if (!cloud.detected) {
    if (cloud.reason === 'provider_unavailable') return 'unknown';
    if (cloud.reason === 'not_crop') return 'mismatch';
    // 'unsupported_crop' status = the plant isn't any crop in the catalog, so it can't be the
    // selected one. (The same failure reason is also used for 'unsupported_disease', where the
    // crop WAS recognized, so the normalized status is what's checked here.)
    if (cloud.normalizedDiagnosis?.status === 'unsupported_crop') return 'mismatch';
  }

  const cloudCropId = cloud.cropId || findCatalogCropIdByName(cloud.cropNameEn);
  if (!cloudCropId) return 'unknown';
  return cloudCropId === selectedCropId ? 'match' : 'mismatch';
}

function cropNamesFor(cropId: string): { en: string; te: string } {
  const crop = getCropKnowledge(cropId) || MOCK_CROPS.find((c) => c.id === cropId);
  return { en: crop?.name_en || cropId, te: crop?.name_te || crop?.name_en || cropId };
}

/** The on-device result, shown as-is but clearly marked as resting on the farmer's crop pick. */
function markCropUnverified(onDeviceResult: DetectionResult, selectedCropId: string): DetectionResult {
  const picked = cropNamesFor(selectedCropId);
  return {
    ...onDeviceResult,
    cropSource: 'user_selected',
    cropNoticeEn: `You picked ${picked.en}. The app could not double-check that this photo really is ${picked.en} (no internet, or the online check was unavailable), so this result assumes it is. If the plant is not ${picked.en}, ignore this result and scan again with the right crop or "Not Sure".`,
    cropNoticeTe: `మీరు ${picked.te} ఎంచుకున్నారు. ఈ ఫోటో నిజంగా ${picked.te} అని యాప్ తనిఖీ చేయలేకపోయింది (ఇంటర్నెట్ లేదు, లేదా ఆన్‌లైన్ తనిఖీ అందుబాటులో లేదు), కాబట్టి ఈ ఫలితం అది ${picked.te} అని భావించి ఇవ్వబడింది. మొక్క ${picked.te} కాకపోతే, ఈ ఫలితాన్ని పట్టించుకోకండి — సరైన పంట లేదా "తెలియదు" ఎంచుకుని మళ్లీ స్కాన్ చేయండి.`,
  };
}

/**
 * Second opinion on WHICH PLANT this is, before a per-crop on-device result is shown.
 *
 * Why: each on-device model only knows its own crop's 4-6 classes and has no "not this crop"
 * class, so a photo of any other plant gets forced into one of them -- on 2026-11-29 a
 * non-groundnut leaf with visible yellowing, scanned with "Groundnut" selected, came back
 * "Groundnut — Crop Appears Healthy". The cloud AI identifies the plant independently (it
 * doesn't use cropHint), so it's asked to confirm:
 *  - cloud agrees it's the selected crop -> on-device result shown (unchanged diagnosis).
 *  - cloud clearly says it's something else / not a crop -> the cloud's result is shown
 *    instead, with a notice explaining the selected crop's model wasn't used.
 *  - cloud unavailable (offline, paused, daily limit, error) or vague -> on-device result
 *    shown, with a notice that the plant couldn't be double-checked.
 *
 * Trade-off: an online on-device scan now also uses one of the farmer's daily cloud scans.
 * When the daily limit is reached, the check is simply skipped (third case above).
 */
async function confirmCropWithCloud(
  onDeviceResult: DetectionResult,
  selectedCropId: string,
  base64: string | undefined
): Promise<DetectionResult> {
  if (!aiLiveDiagnosisEnabled || !base64 || !supabase) {
    return markCropUnverified(onDeviceResult, selectedCropId);
  }

  const cloud = await runCloudDetection(base64, selectedCropId);
  const verdict = compareCloudCropWithSelection(cloud, selectedCropId);

  if (verdict === 'match') {
    return { ...onDeviceResult, cropSource: 'user_selected' };
  }

  if (verdict === 'mismatch') {
    const picked = cropNamesFor(selectedCropId);
    const seenEn = cloud.cropNameEn && cloud.cropId !== selectedCropId ? cloud.cropNameEn : undefined;
    const seenTe = cloud.cropNameTe || seenEn;
    return {
      ...cloud,
      cropSource: 'ai_identified',
      cropNoticeEn:
        `You picked ${picked.en}, but this photo does not look like ${picked.en}` +
        (seenEn ? ` — it looks more like ${seenEn}` : '') +
        `. The ${picked.en} model was not used; this is the general AI check instead.`,
      cropNoticeTe:
        `మీరు ${picked.te} ఎంచుకున్నారు, కానీ ఈ ఫోటో ${picked.te} లాగా కనిపించడం లేదు` +
        (seenTe ? ` — ఇది ${seenTe} లాగా కనిపిస్తోంది` : '') +
        `. ${picked.te} మోడల్ ఉపయోగించలేదు; బదులుగా సాధారణ AI తనిఖీ ఫలితం చూపిస్తున్నాం.`,
    };
  }

  return markCropUnverified(onDeviceResult, selectedCropId);
}

export async function detectDisease(
  imageUri: string,
  base64?: string,
  options?: { isDemoSample?: boolean; selectedCropId?: string }
): Promise<DetectionResult> {
  // 1. Explicit Demo Sample Handling
  // Samples are transparently flagged as demo/illustrative previews and never masquerade as real live inference.
  if (
    options?.isDemoSample ||
    imageUri === SAMPLE_CROP_IMAGE ||
    (typeof imageUri === 'string' && imageUri.includes('sample-crop'))
  ) {
    const matchedCrop = MOCK_CROPS.find((c) => c.id === 'crop-rice');
    const matchedDisease = MOCK_DISEASES.find((d) => d.id === 'disease-rice-blast');

    const demoDiagnosis: NormalizedDiagnosis = {
      schemaVersion: '1.0.0',
      status: 'supported_diagnosis',
      plantIdentification: {
        identified: true,
        cropId: 'crop-rice',
        cropNameEn: 'Paddy / Rice',
        cropNameTe: 'వరి',
      },
      conditionAssessment: {
        conditionType: 'disease',
        diseaseId: 'disease-rice-blast',
        diseaseNameEn: matchedDisease?.name_en || 'Rice Blast',
        diseaseNameTe: matchedDisease?.name_te || 'అగ్గి తెగులు',
        visualSymptoms: [
          'Spindle-shaped lesions with brown borders and ash-gray centers appear on leaf blades and nodes.',
        ],
        urgencyColor: 'red',
      },
      limitations: [
        'Pre-recorded reference sample for demonstration purposes.',
        'Not a live field scan.',
      ],
      recommendedActions: [
        'Demonstration mode: explore organic, chemical, and preventive remedies.',
      ],
      evidenceReferences: ['Vyavasaya Panchangam (ANGRAU)'],
      diagnosticTier: 'demonstration_sample',
      metadata: {
        provider: 'demo',
        model: 'sample-demonstration-preset',
        isDemoSample: true,
        timestamp: new Date().toISOString(),
      },
      userFacingMessageEn: 'Demonstration sample preview: Rice Blast.',
      userFacingMessageTe: 'నమూనా ప్రదర్శన ప్రివ్యూ: అగ్గి తెగులు.',
    };

    return {
      detected: true,
      cropId: 'crop-rice',
      diseaseId: 'disease-rice-blast',
      cropNameEn: matchedCrop?.name_en || 'Paddy / Rice',
      cropNameTe: matchedCrop?.name_te || 'వరి',
      isDemoSample: true,
      normalizedDiagnosis: demoDiagnosis,
    };
  }

  // 1b. On-device classification, when the farmer told us which crop this is and a trained
  // local model exists for it. Runs before the pixel pre-filter and entirely independent of
  // aiLiveDiagnosisEnabled -- it's free, instant, and works offline regardless of the cloud
  // gateway's state. Falls through to the cloud gateway below when no model is registered for
  // this crop, the top prediction isn't confident enough, or the farmer skipped crop selection.
  //
  // A confident on-device answer is NOT trusted blindly: the per-crop models can't tell what
  // plant a photo shows, so confirmCropWithCloud asks the general AI whether this really is
  // the selected crop before the result is shown (see its doc comment).
  if (options?.selectedCropId && hasOnDeviceModel(options.selectedCropId)) {
    const onDeviceResult = await runOnDeviceDetection(options.selectedCropId, imageUri);
    if (onDeviceResult) return confirmCropWithCloud(onDeviceResult, options.selectedCropId, base64);
  }

  // 2. Client-side pixel quality pre-screening
  const pixelEval = await analyzeImageViaCanvas(imageUri);
  if (!pixelEval.isCrop) {
    const isGraphic = pixelEval.reason === 'not_crop';
    const fallbackDiag = createFallbackDiagnosis(isGraphic ? 'not_plant' : 'unusable_image', {
      provider: 'client_filter',
      model: 'canvas_prefilter',
    });

    return {
      detected: false,
      reason: isGraphic ? 'not_crop' : 'unclear',
      messageEn: fallbackDiag.userFacingMessageEn,
      messageTe: fallbackDiag.userFacingMessageTe,
      normalizedDiagnosis: fallbackDiag,
    };
  }

  // 2b. Live AI diagnosis is currently paused (see aiLiveDiagnosisEnabled doc comment above).
  // This is checked AFTER the free client-side pixel pre-filter (so obviously-bad images
  // still get an honest, immediate rejection) and BEFORE anything that would call the paid
  // upstream provider.
  if (!aiLiveDiagnosisEnabled) {
    const pausedDiag = createFallbackDiagnosis(
      'provider_unavailable',
      { provider: 'gateway', model: 'ai_scanning_paused' },
      {
        messageEn:
          "Live AI photo diagnosis is temporarily paused. Browse your crop's known conditions below, or visit your Rythu Bharosa Kendra (RBK) for an in-person check.",
        messageTe:
          'ప్రత్యక్ష AI ఫోటో నిర్ధారణ తాత్కాలికంగా నిలిపివేయబడింది. క్రింద మీ పంట తెలిసిన పరిస్థితులను చూడండి, లేదా ప్రత్యక్ష తనిఖీ కోసం మీ రైతు భరోసా కేంద్రం (RBK) ని సందర్శించండి.',
      }
    );
    return {
      detected: false,
      reason: 'provider_unavailable',
      messageEn: pausedDiag.userFacingMessageEn,
      messageTe: pausedDiag.userFacingMessageTe,
      normalizedDiagnosis: pausedDiag,
    };
  }

  return runCloudDetection(base64, options?.selectedCropId);
}

/**
 * Calls the cloud AI gateway (detect-crop Edge Function). ALWAYS returns a result: any
 * unavailability (offline, no base64, gateway error, daily quota) comes back as reason
 * 'provider_unavailable', never as a fabricated diagnosis. Callers that only want a second
 * opinion (confirmCropWithCloud) rely on that to tell "no answer" apart from a real one.
 * Does NOT check aiLiveDiagnosisEnabled -- callers do that first.
 */
async function runCloudDetection(base64: string | undefined, cropHint?: string): Promise<DetectionResult> {
  // 3. Dispatch through Supabase Edge Function Gateway
  if (base64 && supabase) {
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        const offlineDiag = createFallbackDiagnosis('provider_unavailable', {
          provider: 'gateway',
          model: 'offline_detection',
        });
        return {
          detected: false,
          reason: 'provider_unavailable',
          messageEn: offlineDiag.userFacingMessageEn,
          messageTe: offlineDiag.userFacingMessageTe,
          normalizedDiagnosis: offlineDiag,
        };
      }

      const cleanBase64 = base64.replace(/^data:image\/[a-z]+;base64,/, '');
      const mimeType = base64.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';

      const { data, error } = await supabase.functions.invoke('detect-crop', {
        body: {
          imageBase64: cleanBase64,
          mimeType,
          // Passed through for when the gateway starts using it; the farmer's own crop
          // selection (when the on-device path above didn't handle it) is a free, useful hint.
          cropHint,
        },
      });

      // A non-2xx gateway response surfaces as `error`, with the body reachable through
      // error.context. Without reading it, a farmer who has used today's scan allowance
      // would see a generic "service unavailable" and have no idea why or when it resets —
      // so the gateway's own bilingual explanation is extracted and surfaced here.
      if (error) {
        const gatewayBody = await readGatewayErrorBody(error);
        if (gatewayBody?.error === 'DailyScanLimitReached') {
          const quotaDiag = createFallbackDiagnosis('provider_unavailable', {
            provider: 'gateway',
            model: 'daily_quota',
          });
          return {
            detected: false,
            reason: 'provider_unavailable',
            messageEn: gatewayBody.userFacingMessageEn || quotaDiag.userFacingMessageEn,
            messageTe: gatewayBody.userFacingMessageTe || quotaDiag.userFacingMessageTe,
            normalizedDiagnosis: {
              ...quotaDiag,
              userFacingMessageEn: gatewayBody.userFacingMessageEn || quotaDiag.userFacingMessageEn,
              userFacingMessageTe: gatewayBody.userFacingMessageTe || quotaDiag.userFacingMessageTe,
            },
          };
        }
      }

      if (!error && data && data.success && data.rawResult) {
        const normalized = validateAndNormalizeAiResponse(data.rawResult, data.metadata || {
          provider: 'openrouter',
          model: 'server_gateway',
        });

        if (normalized.status === 'supported_diagnosis') {
          if (normalized.conditionAssessment.conditionType === 'healthy') {
            return {
              detected: false,
              reason: 'healthy',
              messageEn: normalized.userFacingMessageEn,
              messageTe: normalized.userFacingMessageTe,
              cropId: normalized.plantIdentification.cropId,
              cropNameEn: normalized.plantIdentification.cropNameEn,
              cropNameTe: normalized.plantIdentification.cropNameTe,
              normalizedDiagnosis: normalized,
            };
          }

          if (normalized.plantIdentification.cropId && normalized.conditionAssessment.diseaseId) {
            return {
              detected: true,
              cropId: normalized.plantIdentification.cropId,
              diseaseId: normalized.conditionAssessment.diseaseId,
              cropNameEn: normalized.plantIdentification.cropNameEn,
              cropNameTe: normalized.plantIdentification.cropNameTe,
              normalizedDiagnosis: normalized,
            };
          }
        }

        if (normalized.status === 'not_plant') {
          return {
            detected: false,
            reason: 'not_crop',
            messageEn: normalized.userFacingMessageEn,
            messageTe: normalized.userFacingMessageTe,
            normalizedDiagnosis: normalized,
          };
        }

        if (normalized.status === 'unusable_image' || normalized.status === 'uncertain') {
          return {
            detected: false,
            reason: 'unclear',
            messageEn: normalized.userFacingMessageEn,
            messageTe: normalized.userFacingMessageTe,
            normalizedDiagnosis: normalized,
          };
        }

        if (normalized.status === 'unsupported_crop' || normalized.status === 'unsupported_disease') {
          return {
            detected: false,
            reason: 'unsupported_crop',
            messageEn: normalized.userFacingMessageEn,
            messageTe: normalized.userFacingMessageTe,
            cropNameEn: normalized.plantIdentification.cropNameEn,
            cropNameTe: normalized.plantIdentification.cropNameTe,
            cropId: normalized.plantIdentification.cropId,
            normalizedDiagnosis: normalized,
          };
        }

        if (normalized.status === 'abiotic_stress') {
          return {
            detected: false,
            reason: 'abiotic_stress',
            messageEn: normalized.userFacingMessageEn,
            messageTe: normalized.userFacingMessageTe,
            cropNameEn: normalized.plantIdentification.cropNameEn,
            cropNameTe: normalized.plantIdentification.cropNameTe,
            cropId: normalized.plantIdentification.cropId,
            normalizedDiagnosis: normalized,
          };
        }

        if (normalized.status === 'nutrient_deficiency') {
          return {
            detected: false,
            reason: 'nutrient_deficiency',
            messageEn: normalized.userFacingMessageEn,
            messageTe: normalized.userFacingMessageTe,
            cropNameEn: normalized.plantIdentification.cropNameEn,
            cropNameTe: normalized.plantIdentification.cropNameTe,
            cropId: normalized.plantIdentification.cropId,
            normalizedDiagnosis: normalized,
          };
        }
      }
    } catch (gatewayErr) {
      console.warn('[HereForNature] Gateway invocation error:', gatewayErr);
    }
  }

  // 4. Safe offline / unavailable fallback (No fake diagnosis invented)
  const unavailableDiag = createFallbackDiagnosis('provider_unavailable', {
    provider: 'gateway',
    model: 'edge_function',
  });

  return {
    detected: false,
    reason: 'provider_unavailable',
    messageEn: unavailableDiag.userFacingMessageEn,
    messageTe: unavailableDiag.userFacingMessageTe,
    normalizedDiagnosis: unavailableDiag,
  };
}
